"""Job rows: create, claim, finish.

Deliberately not a generic table-name-driven CRUD layer. There is one table and
five things anyone does to it, so each of them is a named function whose SQL is
visible at the call site.
"""
import json
import logging
import uuid
from typing import Optional

from agent.db.schema import get_db

logger = logging.getLogger(__name__)

_NOW = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"


async def create(prompt: str, orientation: str = "VERTICAL", project_id: str = "",
                 image_model: str = "auto",
                 reference_urls: list[str] | None = None) -> dict:
    """Queue a generation. Returns the new row.

    reference_urls sit in the same column video jobs use: an image that
    follows a photo and a clip that follows one are the same idea.
    """
    job_id = str(uuid.uuid4())
    db = await get_db()
    await db.execute(
        "INSERT INTO job (id, prompt, orientation, project_id, image_model, reference_urls) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (job_id, prompt, orientation, project_id, image_model or "auto",
         json.dumps(list(reference_urls or []))),
    )
    await db.commit()
    return await get(job_id)


async def create_video(
    prompt: str,
    reference_urls: list[str],
    project_id: str = "",
    orientation: str = "VERTICAL",
    character_media_id: str | None = None,
    voice_media_id: str | None = None,
) -> dict:
    """Queue one clip from reference images and, optionally, a presenter and voice."""
    job_id = str(uuid.uuid4())
    db = await get_db()
    await db.execute(
        """INSERT INTO job (id, prompt, orientation, project_id, kind, reference_urls,
                            character_media_id, voice_media_id)
                VALUES (?, ?, ?, ?, 'video', ?, ?, ?)""",
        (job_id, prompt, orientation, project_id, json.dumps(reference_urls),
         character_media_id or None, voice_media_id or None),
    )
    await db.commit()
    return await get(job_id)


async def set_operation(job_id: str, operation: dict) -> None:
    """Record the Flow operation a submitted video is waiting on.

    Stored rather than held in memory so a worker that restarts mid-generation
    resumes polling the operation instead of paying for the video twice.
    """
    db = await get_db()
    await db.execute(
        f"UPDATE job SET operation_json = ?, updated_at = {_NOW} WHERE id = ?",
        (json.dumps(operation), job_id),
    )
    await db.commit()


async def get(job_id: str) -> Optional[dict]:
    db = await get_db()
    async with db.execute("SELECT * FROM job WHERE id = ?", (job_id,)) as cursor:
        row = await cursor.fetchone()
    return dict(row) if row else None


async def mark_polled(job_id: str) -> None:
    """The platform asked about this job: someone is still waiting for it."""
    db = await get_db()
    await db.execute(f"UPDATE job SET last_polled_at = {_NOW} WHERE id = ?", (job_id,))
    await db.commit()


async def unwatched_for(job_id: str, minutes: int) -> bool:
    """Whether nobody has asked about this job for `minutes` (never asked: since it was queued)."""
    if minutes <= 0:
        return False
    db = await get_db()
    async with db.execute(
        """SELECT 1 FROM job WHERE id = ?
             AND COALESCE(last_polled_at, created_at) < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)""",
        (job_id, f"-{int(minutes)} minutes"),
    ) as cursor:
        return await cursor.fetchone() is not None


async def abandon_unwatched(minutes: int) -> list[str]:
    """Fail queued jobs nobody has asked about for `minutes`, and return them.

    The platform asks about a job every few seconds while it waits for an
    image, and every minute for a reel's clip. A queued job it has stopped
    asking about is one whose article gave up (its step timed out) or whose
    automation was switched off -- making it now only spends credits and
    Google's patience on a picture nobody will use. Only PENDING jobs: one
    already in Flow is left to finish. A job never asked about counts from
    when it was queued.
    """
    if minutes <= 0:
        return []
    db = await get_db()
    async with db.execute(
        f"""UPDATE job SET status = 'FAILED', updated_at = {_NOW},
                error_message = ?
             WHERE status = 'PENDING'
               AND COALESCE(last_polled_at, created_at)
                   < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)
         RETURNING id""",
        (f"ABANDONED: nobody asked for it for {minutes} minutes (its article gave up, "
         f"or automation was switched off), so it was not made", f"-{int(minutes)} minutes"),
    ) as cursor:
        rows = await cursor.fetchall()
    await db.commit()
    return [r["id"] for r in rows]


async def claim_pending(limit: int, kinds: Optional[list[str]] = None) -> list[dict]:
    """Move up to `limit` PENDING jobs to PROCESSING and return them.

    The UPDATE ... WHERE id IN (SELECT ...) is one statement on purpose: two
    workers reading then writing separately would both see the same PENDING row
    and generate the image twice, which costs real Flow credits.

    `kinds` limits the claim to those job kinds. The worker passes the kinds the
    Google account in use is ticked for, so an images-only account never claims
    a video job: that waits for an account switch instead. None claims any kind.
    """
    db = await get_db()
    where = "status = 'PENDING'"
    params: list = []
    if kinds is not None:
        if not kinds:
            return []  # the active account is ticked for nothing — claim nothing
        where += f" AND kind IN ({','.join('?' for _ in kinds)})"
        params.extend(kinds)
    params.append(limit)
    async with db.execute(
        f"""UPDATE job SET status = 'PROCESSING', attempts = attempts + 1, updated_at = {_NOW}
             WHERE id IN (
               SELECT id FROM job WHERE {where} ORDER BY created_at LIMIT ?
             )
         RETURNING *""",
        tuple(params),
    ) as cursor:
        rows = await cursor.fetchall()
    await db.commit()
    return [dict(r) for r in rows]


async def oldest_pending_kind() -> Optional[str]:
    """The kind ('image'/'video') of the oldest waiting job, or None if none wait."""
    db = await get_db()
    async with db.execute(
        "SELECT kind FROM job WHERE status = 'PENDING' ORDER BY created_at LIMIT 1"
    ) as cursor:
        row = await cursor.fetchone()
    return dict(row)["kind"] if row else None


async def fail_pending_of_kind(kind: str, message: str) -> int:
    """Fail every waiting job of this kind, for when no account can ever make it.

    Used only when no Google account is ticked for `kind` at all -- a setup gap,
    not a transient rest -- so the jobs are stopped with a message that says what
    to tick rather than waiting on an account that will never come.
    """
    db = await get_db()
    async with db.execute(
        f"""UPDATE job SET status = 'FAILED', error_message = ?, updated_at = {_NOW}
             WHERE status = 'PENDING' AND kind = ? RETURNING id""",
        (message[:8000], kind),
    ) as cursor:
        rows = await cursor.fetchall()
    await db.commit()
    return len(rows)


async def complete(job_id: str, media_id: Optional[str], output_url: str) -> None:
    db = await get_db()
    await db.execute(
        f"""UPDATE job SET status = 'COMPLETED', media_id = ?, output_url = ?,
                           error_message = NULL, updated_at = {_NOW}
             WHERE id = ?""",
        (media_id, output_url, job_id),
    )
    await db.commit()


async def media_taken(media_id: str, job_id: str) -> bool:
    """Whether another job already completed with this Flow media id."""
    db = await get_db()
    async with db.execute(
        "SELECT 1 FROM job WHERE media_id = ? AND id != ? AND status = 'COMPLETED' LIMIT 1",
        (media_id, job_id),
    ) as cursor:
        return await cursor.fetchone() is not None


async def fail(job_id: str, error: str) -> None:
    """Record why a job died.

    8000 characters, not 1000. A Flow response this service cannot read is the
    single most expensive thing to diagnose here -- the generation is paid for
    and the reply is the only evidence of what it did -- and 1000 characters
    cut the one that mattered off mid-field. This column is the only copy that
    reaches the platform.
    """
    db = await get_db()
    await db.execute(
        f"UPDATE job SET status = 'FAILED', error_message = ?, updated_at = {_NOW} WHERE id = ?",
        (error[:8000], job_id),
    )
    await db.commit()


async def requeue(job_id: str, error: str) -> None:
    """Return a job to the queue after a retryable failure."""
    db = await get_db()
    await db.execute(
        f"UPDATE job SET status = 'PENDING', error_message = ?, updated_at = {_NOW} WHERE id = ?",
        (error[:8000], job_id),
    )
    await db.commit()


async def touch(job_id: str) -> None:
    """Say a PROCESSING job is still being worked on.

    reset_stale reads updated_at as a pulse: a PROCESSING job that has not been
    touched for the cutoff is taken for one whose process died, and put back in
    the queue. That is right for an image, which is done in ninety seconds. A
    video is polled for up to twenty minutes, and at ten it was being returned
    to the queue mid-generation, claimed again, and submitted again -- a second
    video, paid for, ten minutes after the first, every ten minutes.

    So a poll loop touches its job each round. A job whose process really has
    died stops being touched, and the reset still catches it.
    """
    db = await get_db()
    await db.execute(
        f"UPDATE job SET updated_at = {_NOW} WHERE id = ? AND status = 'PROCESSING'",
        (job_id,),
    )
    await db.commit()


async def reset_stale(cutoff_seconds: int) -> int:
    """Return jobs stuck in PROCESSING to the queue.

    A job only reaches PROCESSING inside the worker, so one that has sat there
    past the cutoff means the process died mid-flight. Without this they would
    stay PROCESSING forever and the caller would poll a job that cannot move.
    """
    db = await get_db()
    async with db.execute(
        f"""UPDATE job SET status = 'PENDING', updated_at = {_NOW}
             WHERE status = 'PROCESSING'
               AND updated_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)
         RETURNING id""",
        (f"-{cutoff_seconds} seconds",),
    ) as cursor:
        rows = await cursor.fetchall()
    await db.commit()

    if rows:
        logger.warning("Requeued %d job(s) stuck in PROCESSING", len(rows))
    return len(rows)


async def next_project_id() -> str:
    """The project of the job the worker will claim next, or '' if none waits.

    Read by the extension when Chrome starts, so the first page it loads is
    the one the work needs.
    """
    db = await get_db()
    async with db.execute(
        "SELECT project_id FROM job WHERE status = 'PENDING' ORDER BY created_at LIMIT 1"
    ) as cursor:
        row = await cursor.fetchone()
    return (row[0] if row and row[0] else "") or ""


async def count_by_status() -> dict[str, int]:
    db = await get_db()
    async with db.execute("SELECT status, COUNT(*) AS n FROM job GROUP BY status") as cursor:
        rows = await cursor.fetchall()
    return {r["status"]: r["n"] for r in rows}


async def recent_finished(limit: int = 10, within_seconds: int = 0) -> list[dict]:
    """Most recently finished jobs, newest first.

    The watchdog reads these to spot a Google sign-in wall: a run of failures
    whose messages name an auth problem means Chrome is sitting on a login
    page, and restarting it would only loop.

    `within_seconds` bounds how far back that reaches, and the watchdog's
    circuit breaker needs it. This table outlives the container, so without a
    bound a run of failures is permanent evidence: five failed jobs would trip
    the breaker thirty seconds after every start, for ever, long after whatever
    caused them was fixed. 0 keeps the old behaviour for callers that want the
    whole history.
    """
    db = await get_db()
    # Not output_url: a clip read off its tile is stored there as data, megabytes
    # each, and every finished one was read on every look.
    sql = """SELECT id, prompt, kind, status, media_id, error_message, attempts, created_at, updated_at
             FROM job INDEXED BY idx_job_updated WHERE status IN ('COMPLETED', 'FAILED')"""
    params: list = []
    if within_seconds > 0:
        sql += " AND updated_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)"
        params.append(f"-{int(within_seconds)} seconds")
    sql += " ORDER BY updated_at DESC LIMIT ?"
    params.append(limit)

    async with db.execute(sql, tuple(params)) as cursor:
        rows = await cursor.fetchall()
    return [dict(r) for r in rows]


#: How long a clip stays in its job as data after it was made. The platform
#: takes it into its own media within minutes of COMPLETED; past this it only
#: weighs on the table.
CLIP_DATA_KEEP_HOURS = 6
#: Finished jobs older than this are deleted: nothing asks about them any more.
FINISHED_KEEP_DAYS = 14


async def prune(clip_hours: float = CLIP_DATA_KEEP_HOURS, keep_days: float = FINISHED_KEEP_DAYS) -> tuple[int, int]:
    """Drop clips kept as data past `clip_hours`, and finished jobs past `keep_days`.

    The table was never pruned: every clip read off its tile stayed in it as a
    few megabytes of base64, for ever. Returns (clips dropped, jobs deleted).
    """
    db = await get_db()
    cur = await db.execute(
        """UPDATE job SET output_url = NULL
           WHERE status = 'COMPLETED' AND output_url LIKE 'data:%'
             AND updated_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)""",
        (f"-{int(clip_hours * 3600)} seconds",))
    dropped = cur.rowcount
    cur = await db.execute(
        """DELETE FROM job WHERE status IN ('COMPLETED', 'FAILED')
             AND updated_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)""",
        (f"-{int(keep_days * 86400)} seconds",))
    deleted = cur.rowcount
    await db.commit()
    return dropped, deleted
