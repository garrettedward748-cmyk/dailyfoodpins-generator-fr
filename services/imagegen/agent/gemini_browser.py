"""Gemini's own browser: a second Chrome beside Flow's, for the platform's writing.

Gemini used to run in Flow's browser, as whichever Google account Flow was on.
That browser restarts on every Flow account switch, cutting off the prompt in
hand, and an account's Gemini allowance went with whatever account Flow
needed. With this on (Setup -> Gemini on the platform), prompts go to a Chrome
of its own instead -- the `gemini-chrome` program in supervisord, on
/data/gemini-profile -- signed in to the Google accounts listed here and
nothing else. The Gemini Chat extension there moves to the next account when
one's limit is reached (?authuser=1, 2, ...).

The two browsers tell themselves apart by their language (--lang=en-GB here):
Flow Kit stays out of this one, and Gemini Chat takes prompts only here.

Signing an account in works as for Flow's accounts (agent/google_login.py):
Google's sign-in page in this browser, the address and password typed as real
keystrokes on the display, a phone prompt or a code waited for. The password is
never stored.
"""
from __future__ import annotations

import asyncio
import itertools
import json
import logging
import os
import shutil
import subprocess
import time
from collections import deque
from typing import Optional

from agent.config import BASE_DIR

logger = logging.getLogger(__name__)

PROGRAM = "gemini-chrome"
STATE_PATH = BASE_DIR / "gemini-browser.json"
PROFILE_DIR = BASE_DIR / "gemini-profile"
#: Stopped after this long with no prompt and no sign-in: an idle Chrome still costs CPU.
IDLE_STOP_S = int(os.environ.get("GEMINI_BROWSER_IDLE_STOP_S", "900"))
#: Its own X display (Xvfb :100 in supervisord), apart from Flow's :99.
DISPLAY = os.environ.get("GEMINI_DISPLAY", ":100")
_SUPERVISORCTL = ["supervisorctl", "-c", "/etc/supervisor/supervisord.conf"]

TOTAL_TIMEOUT_S = 300
STUCK_TIMEOUT_S = 60

_last_used = 0.0


# -- settings ---------------------------------------------------------------

def _load() -> dict:
    try:
        data = json.loads(STATE_PATH.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(data: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    tmp.replace(STATE_PATH)


def enabled() -> bool:
    return bool(_load().get("enabled"))


def set_enabled(on: bool) -> None:
    data = _load()
    data["enabled"] = bool(on)
    _save(data)
    logger.info("gemini browser: %s", "on" if on else "off")


def accounts() -> list[dict]:
    return [a for a in _load().get("accounts", []) if isinstance(a, dict) and a.get("email")]


def _put_account(email: str, **fields) -> None:
    data = _load()
    rows = [a for a in data.get("accounts", []) if isinstance(a, dict)]
    for row in rows:
        if row.get("email", "").lower() == email.lower():
            row.update(fields)
            break
    else:
        rows.append({"email": email, "added_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **fields})
    data["accounts"] = rows
    if fields.get("state") == "signed_in":  # signed in again: written with again
        data["removed"] = [e for e in data.get("removed", []) if e.lower() != email.lower()]
    _save(data)


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def account_status(a: dict) -> str:
    """What an account is now: ready, limit, signed_out, failed, or unknown (never checked)."""
    if a.get("state") in ("signed_out", "failed"):
        return a["state"]
    if float(a.get("limit_until") or 0) > time.time():
        return "limit"
    return "ready" if a.get("checked_at") else "unknown"


def preferred() -> str:
    return str(_load().get("preferred") or "")


def write_order() -> list[str]:
    """The accounts in the order prompts try them: the chosen one first, limited ones after the
    rest (Gemini can go on answering under its limit banner), signed-out ones last."""
    first = preferred().lower()
    rank = {"ready": 0, "unknown": 0, "limit": 1}
    rows = sorted(accounts(), key=lambda a: (rank.get(account_status(a), 2), a["email"].lower() != first))
    return [a["email"].lower() for a in rows]


def limited() -> dict[str, int]:
    """Accounts whose limit stopped a prompt, and until when (ms): not tried before then."""
    return {a["email"].lower(): int(float(a["limit_until"]) * 1000)
            for a in accounts() if a.get("limit_hard") and account_status(a) == "limit"}


def use_now(email: str) -> None:
    """Write with this account from the next prompt on, its limit tried again once."""
    if not any(a["email"].lower() == email.lower() for a in accounts()):
        return
    _put_account(email, limit_until=0, limit_hard=False)
    data = _load()
    data["preferred"] = email.lower()
    _save(data)


def report(events: list[dict]) -> None:
    """What the extension found accounts to be, from a prompt or a check."""
    gone = {e.lower() for e in removed()}
    today = time.strftime("%Y-%m-%d", time.gmtime())
    for event in events:
        email = str(event.get("email") or "").strip().lower()
        state = event.get("state")
        if "@" not in email or email in gone or state not in ("ready", "limit", "signed_out"):
            continue
        fields: dict = {"state": "signed_out" if state == "signed_out" else "signed_in", "checked_at": _now_iso(),
                        "limit_until": 0, "limit_hard": False}
        if state == "limit":
            fields["limit_until"] = float(event.get("until") or 0) / 1000
            fields["limit_hard"] = bool(event.get("hard"))
        if event.get("answered"):
            row = next((a for a in accounts() if a["email"].lower() == email), {})
            fields["answers"] = (int(row.get("answers") or 0) if row.get("answers_day") == today else 0) + 1
            fields["answers_day"] = today
        _put_account(email, **fields)


def seen_in_browser(found: list[dict]) -> None:
    """Google's own list of this browser's accounts. One missing from it is signed out."""
    signed = {str(a.get("email") or "").lower(): bool(a.get("signed_in")) for a in found}
    signed.pop("", None)
    if not signed:
        return
    gone = {e.lower() for e in removed()}
    for email in [*[a["email"].lower() for a in accounts()], *signed]:
        if email not in gone:
            _put_account(email, state="signed_in" if signed.get(email) else "signed_out", checked_at=_now_iso())
    data = _load()
    data["list_read_at"] = time.time()
    _save(data)


def accounts_view() -> list[dict]:
    """The accounts as Setup -> Gemini shows them."""
    today = time.strftime("%Y-%m-%d", time.gmtime())
    order = write_order()
    out = []
    for a in accounts():
        status = account_status(a)
        until = float(a.get("limit_until") or 0)
        out.append({
            **a,
            "status": status,
            "in_use": bool(order) and order[0] == a["email"].lower() and status in ("ready", "limit"),
            "limit_until": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(until)) if status == "limit" else None,
            "answers_today": int(a.get("answers") or 0) if a.get("answers_day") == today else 0,
        })
    return out


def remove_account(email: str) -> None:
    """Forgotten here, and passed over from now on.

    The Google session stays in the browser until signed out there, so the
    address is kept on a list of accounts Gemini must not write with.
    """
    data = _load()
    data["accounts"] = [a for a in data.get("accounts", []) if a.get("email", "").lower() != email.lower()]
    removed = [e for e in data.get("removed", []) if e.lower() != email.lower()]
    data["removed"] = [*removed, email.lower()]
    if str(data.get("preferred") or "").lower() == email.lower():
        data["preferred"] = ""
    _save(data)


def restore_account(email: str) -> None:
    """Written with again: off the removed list, and back on the list of accounts.

    For an account removed in Setup that is still signed in to Gemini's
    browser, so no new sign-in (and no password) is needed to use it again.
    """
    data = _load()
    data["removed"] = [e for e in data.get("removed", []) if e.lower() != email.lower()]
    _save(data)
    if not any(a["email"].lower() == email.lower() for a in accounts()):
        _put_account(email.lower(), state="used again")


def removed() -> list[str]:
    """Accounts removed in Setup: still signed in to the browser perhaps, but not written with."""
    return [e for e in _load().get("removed", []) if isinstance(e, str)]


def state() -> dict:
    return {
        "enabled": enabled(),
        "running": _running_cached,
        "accounts": accounts_view(),
        "removed": removed(),
        "check": dict(_check),
        "login": dict(_login),
        "login_running": login_running(),
        "idle_stop_s": IDLE_STOP_S,
    }


# -- the browser ------------------------------------------------------------

_running_cached = False


def _ctl(verb: str) -> subprocess.CompletedProcess:
    return subprocess.run([*_SUPERVISORCTL, verb, PROGRAM], capture_output=True, text=True, timeout=90)


async def running() -> bool:
    global _running_cached
    try:
        out = await asyncio.to_thread(_ctl, "status")
    except (OSError, subprocess.SubprocessError):
        return False
    _running_cached = "RUNNING" in out.stdout
    return _running_cached


async def pid() -> int:
    try:
        out = await asyncio.to_thread(_ctl, "pid")
        return int(out.stdout.strip() or 0)
    except (OSError, subprocess.SubprocessError, ValueError):
        return 0


def touch() -> None:
    global _last_used
    _last_used = time.monotonic()


async def ensure_running(reason: str) -> None:
    touch()
    if await running():
        return
    logger.info("gemini browser: starting (%s)", reason)
    try:
        out = await asyncio.to_thread(_ctl, "start")
    except (OSError, subprocess.SubprocessError) as e:
        logger.error("gemini browser: could not start: %s", e)
        return
    if out.returncode != 0 and "already started" not in (out.stdout + out.stderr).lower():
        logger.error("gemini browser: start failed: %s", (out.stderr or out.stdout).strip()[:200])
    await running()


async def stop(reason: str) -> None:
    if not await running():
        return
    logger.info("gemini browser: stopping (%s)", reason)
    await asyncio.to_thread(_ctl, "stop")
    await running()


async def run_idle_stop(busy) -> None:
    """Stop the browser after IDLE_STOP_S with nothing for it; `busy()` says whether prompts wait."""
    while True:
        await asyncio.sleep(60)
        try:
            if not await running():
                continue
            if list_is_old():
                start_check([])
            if not enabled():
                await stop("Gemini's own browser was switched off")
            elif busy() or login_running() or _check["running"]:
                touch()
            elif time.monotonic() - _last_used > IDLE_STOP_S:
                await stop(f"no prompt for {IDLE_STOP_S // 60} minutes")
        except Exception as e:  # noqa: BLE001 -- the loop must not die
            logger.warning("gemini browser: idle check failed: %s", e)


# -- commands to the extension ------------------------------------------------
# The Gemini Chat extension polls the agent (agent/api/gemini.py). A command
# rides the same poll: the sign-in's page steps, answered on /ext/gemini/command.

_ids = itertools.count(1)
_commands: deque[dict] = deque()
_waiting: dict[str, asyncio.Future] = {}
_wake: Optional[asyncio.Event] = None


def set_wakeup(event: asyncio.Event) -> None:
    global _wake
    _wake = event


def next_command() -> Optional[dict]:
    return _commands.popleft() if _commands else None


def command_result(command_id: str, result: dict) -> bool:
    future = _waiting.pop(command_id, None)
    if future and not future.done():
        future.set_result(result if isinstance(result, dict) else {})
        return True
    return False


async def command(action: str, timeout: float = 30, **params) -> dict:
    command_id = f"c{next(_ids)}"
    future = asyncio.get_running_loop().create_future()
    _waiting[command_id] = future
    _commands.append({"id": command_id, "action": action, **params})
    if _wake:
        _wake.set()
    try:
        return await asyncio.wait_for(future, timeout)
    except asyncio.TimeoutError:
        _waiting.pop(command_id, None)
        for waiting in [c for c in _commands if c["id"] == command_id]:
            _commands.remove(waiting)
        return {"error": "the Gemini browser did not answer"}


# -- checking the accounts -----------------------------------------------------
# Google's list of the browser's accounts says who is signed in; each account is then opened in
# Gemini to see whether its limit is reached. No prompt is sent. Both wait for the prompt being
# answered, hence the long timeouts.

CHECK_TIMEOUT_S = 900
LIST_OLD_S = 6 * 3600
_check: dict = {"running": False, "emails": [], "message": "", "failed": False}
_check_task: Optional[asyncio.Task] = None
_list_tried = 0.0


def list_is_old() -> bool:
    """Nobody looked at who is signed in for hours (and the last try was not just now)."""
    return (enabled() and not login_running() and not _check["running"]
            and time.time() - float(_load().get("list_read_at") or 0) > LIST_OLD_S
            and (not _list_tried or time.monotonic() - _list_tried > 3600))


def start_check(emails: Optional[list[str]] = None) -> bool:
    """Check these accounts; None means every one, [] only who is signed in."""
    global _check_task, _list_tried
    if _check["running"] or login_running():
        return False
    _list_tried = time.monotonic()
    _check.update(running=True, emails=[e.lower() for e in emails or []], message="", failed=False)
    _check_task = asyncio.create_task(_run_check(emails))
    return True


async def _run_check(emails: Optional[list[str]]) -> None:
    problems: list[str] = []
    try:
        await ensure_running("checking its accounts")
        listed = await command("accounts", timeout=CHECK_TIMEOUT_S)
        found = listed.get("accounts") or []
        if not found:
            raise RuntimeError(listed.get("error") or "Google showed no signed-in account. Open Browser to see what it shows.")
        seen_in_browser(found)
        wanted = [a["email"] for a in accounts()] if emails is None else emails
        signed = {str(a.get("email") or "").lower() for a in found if a.get("signed_in")}
        for email in wanted:
            if email.lower() not in signed:
                continue
            seen = await command("look", email=email, timeout=CHECK_TIMEOUT_S)
            if seen.get("state"):
                report([{**seen, "email": email}])
            else:
                problems.append(f"{email}: {seen.get('error') or 'no answer'}")
    except Exception as e:  # noqa: BLE001 -- said on the page
        problems.append(str(e))
    if problems:
        logger.warning("gemini browser: account check: %s", "; ".join(problems))
    _check.update(running=False, message="; ".join(problems)[:400], failed=bool(problems))


# -- signing an account in ----------------------------------------------------

MESSAGES = {
    "starting": "Opening Google's sign-in page in Gemini's browser…",
    "email": "Typing the Gmail address…",
    "password": "Typing the password…",
    "phone": "Google sent a prompt to your phone: open it and tap Yes.",
    "need_code": "Google asks for a verification code. Type it below.",
    "done": "Signed in. Gemini can write with this account now.",
}
_login: dict = {"state": "idle", "message": "", "email": ""}
_code: Optional[str] = None
_task: Optional[asyncio.Task] = None


def _set(state: str, message: str = "", email: str = "") -> None:
    _login.update(state=state, message=message or MESSAGES.get(state, ""), at=time.time())
    if email:
        _login["email"] = email


def login_running() -> bool:
    return _task is not None and not _task.done()


def give_code(code: str) -> None:
    global _code
    _code = code.strip().replace(" ", "")


def start_login(email: str, password: str) -> None:
    global _task, _code
    if login_running():
        return
    _code = None
    _set("starting", email=email.strip())
    _task = asyncio.create_task(_run_login(email.strip(), password))


async def _xdo(*args: str) -> str:
    proc = await asyncio.create_subprocess_exec(
        "xdotool", *args, env={**os.environ, "DISPLAY": DISPLAY},
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    out, err = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"xdotool {args[0]} failed: {err.decode(errors='replace').strip()[:200]}")
    return out.decode(errors="replace")


async def _focus_window() -> None:
    """Keyboard focus to Gemini's browser window on its display."""
    browser = await pid()
    if browser:
        try:
            found = (await _xdo("search", "--onlyvisible", "--pid", str(browser))).split()
        except RuntimeError:
            found = []
        if found:
            await _xdo("windowraise", found[-1])
            await _xdo("windowfocus", "--sync", found[-1])
            return
    raise RuntimeError("Could not find the window of Gemini's browser on the display.")


async def _type_into(selector: str, text: str) -> None:
    focused = await command("focus", selector=selector)
    if not focused.get("ok"):
        raise RuntimeError("Could not find the field on Google's page.")
    await _focus_window()
    await asyncio.sleep(0.4)
    await _xdo("key", "--clearmodifiers", "ctrl+a")
    await _xdo("type", "--delay", "85", "--", text)
    await asyncio.sleep(0.5)
    await _xdo("key", "Return")


async def _run_login(email: str, password: str) -> None:
    global _code
    try:
        if shutil.which("xdotool") is None:
            raise RuntimeError("xdotool is not installed in the image service; redeploy it.")
        if not enabled():
            raise RuntimeError("Switch Gemini's own browser on first.")
        await ensure_running("signing in to Google")
        opened = {}
        for _ in range(20):  # the extension comes up a few seconds after Chrome
            opened = await command("open", timeout=15)
            if opened.get("ok"):
                break
            await asyncio.sleep(3)
        if not opened.get("ok"):
            raise RuntimeError(f"Could not open Google's sign-in page: {opened.get('error') or 'no answer from the Gemini browser'}")
        await asyncio.sleep(4)

        deadline = time.time() + TOTAL_TIMEOUT_S
        typed: dict[str, float] = {}
        last_step, last_change = "", time.time()

        def fresh(field: str) -> bool:
            return time.time() - typed.get(field, 0) < 20

        while time.time() < deadline:
            touch()
            page = await command("state", email=email)
            step = page.get("step", "unknown")
            if step != last_step:
                last_step, last_change = step, time.time()

            if step == "done":
                _put_account(email, state="signed_in", signed_in_at=_now_iso(), checked_at=_now_iso(), limit_until=0, limit_hard=False)
                _set("done")
                logger.info("gemini browser: %s signed in", email)
                return
            if step == "email":
                if "email" in typed and page.get("error"):
                    raise RuntimeError(f"Google did not accept the address: {page['error']}")
                if not fresh("email"):
                    _set("email")
                    await _type_into('input[type="email"], #identifierId, input[name="identifier"]', email)
                    typed["email"] = time.time()
            elif step == "password":
                if "password" in typed and page.get("error"):
                    raise RuntimeError(f"Google did not accept the password: {page['error']}")
                if not fresh("password"):
                    _set("password")
                    await _type_into('input[type="password"]:not([name="hiddenPassword"]), input[name="Passwd"]', password)
                    typed["password"] = time.time()
            elif step == "chooser":
                await command("choose", email=email)
            elif step == "phone":
                _set("phone")
            elif step == "code":
                if _code:
                    code, _code = _code, None
                    await _type_into('input[name="totpPin"], #totpPin, input[name="idvPin"], #idvPin, '
                                     'input[name="Pin"], input[type="tel"]', code)
                else:
                    _set("need_code")
            elif step in ("blocked", "captcha"):
                raise RuntimeError(
                    "Google will not let an automatic sign-in through for this account right now"
                    f" ({'it says the browser is not secure' if step == 'blocked' else 'it shows a captcha'})."
                    " Sign in once on the Browser page, in the Gemini window.")
            elif step == "verify":
                _set("phone", "Google wants to check it is you. Follow the prompt on your phone,"
                              " or finish on the Browser page.")
            if step in ("unknown", "verify") and time.time() - last_change > STUCK_TIMEOUT_S:
                raise RuntimeError("Google showed a page this cannot handle"
                                   f"{': ' + page.get('text', '')[:120] if page.get('text') else ''}."
                                   " Finish on the Browser page, in the Gemini window.")
            await asyncio.sleep(3)
        raise RuntimeError("Timed out waiting for Google. Finish on the Browser page, in the Gemini window.")
    except Exception as e:  # noqa: BLE001 -- every failure is reported
        logger.warning("gemini browser: sign-in of %s failed: %s", email, e)
        _put_account(email, state="failed")
        _set("failed", str(e))
    finally:
        _code = None
