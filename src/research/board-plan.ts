import { all, get, run, transaction } from '../db/index.js';
import { listProfiles, parseBoardMap, updateProfile, type SiteRow } from '../db/repos.js';
import { tryParseJson } from '../pipeline/json.js';

/**
 * Audience boards: a seed's keywords grouped by the people they are for, one
 * Pinterest board each ("Easy Desserts for Diabetics", "Kid Friendly Party
 * Treats"), so Pinterest reads each board as one clear audience.
 *
 * The boards are only PROPOSED: the owner creates the board on Pinterest
 * (Buffer cannot) and accepts it here. Accepting writes "group = Board" into
 * the board map of the site's Pinterest accounts, and the keywords of that
 * board, in the reserve or waiting in Keywords, move to that group, so their
 * pins go to it.
 */

/** Keywords of a seed with no board yet, before the AI is asked to group them. */
export const PLAN_MIN = 60;
const MIN_PER_BOARD = 5;

export interface BoardPlanRow {
  id: number;
  site_id: number;
  seed_id: number | null;
  name: string;
  audience: string;
  grp: string;
  status: 'suggested' | 'accepted' | 'rejected';
  created_at: string;
  decided_at: string | null;
}

export interface BoardPlanDeps {
  /** The AI's raw answer to the board-audiences prompt. */
  boardAudiences(variables: Record<string, unknown>): Promise<string>;
  /** The site's real Pinterest board names; [] when they cannot be read. */
  boards(site: SiteRow): Promise<string[]>;
}

export const groupOf = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);

export const listBoardPlans = (siteId: number): (BoardPlanRow & { keywords: number; seed: string | null })[] =>
  all(
    `SELECT p.*, s.seed AS seed, (SELECT COUNT(*) FROM keyword_reserve r WHERE r.plan_id = p.id AND r.status <> 'dropped') AS keywords
       FROM board_plans p LEFT JOIN splinter_seeds s ON s.id = p.seed_id
      WHERE p.site_id = ? ORDER BY CASE p.status WHEN 'suggested' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END, p.id`,
    siteId,
  );

export const planKeywords = (planId: number): string[] =>
  all<{ title: string }>("SELECT title FROM keyword_reserve WHERE plan_id = ? AND status <> 'dropped' ORDER BY id", planId).map((r) => r.title);

/** A seed's keywords with no board: in the reserve, or moved and not written yet. */
const unplanned = (seedId: number): { id: number; title: string; notes: string }[] =>
  all(
    `SELECT r.id, r.title, r.notes FROM keyword_reserve r
      LEFT JOIN keywords k ON k.id = r.keyword_id
      WHERE r.seed_id = ? AND r.plan_id IS NULL
        AND (r.status = 'waiting' OR (r.status = 'moved' AND k.status = 'go'))
      ORDER BY r.id LIMIT 300`,
    seedId,
  );

/** The seed whose keywords are due a board plan: enough without one, and no proposal waiting for the owner. */
export function seedDueForPlan(siteId: number): { id: number; seed: string } | undefined {
  for (const s of all<{ id: number; seed: string }>(
    "SELECT id, seed FROM splinter_seeds WHERE site_id = ? AND status IN ('open', 'done') ORDER BY id",
    siteId,
  )) {
    if (get("SELECT 1 FROM board_plans WHERE seed_id = ? AND status = 'suggested'", s.id)) continue;
    if (unplanned(s.id).length >= PLAN_MIN) return s;
  }
  return undefined;
}

/** Ask the AI to group a seed's keywords into audience boards. Answers how many boards it proposed or reused. */
export async function planSeedBoards(site: SiteRow, seed: { id: number; seed: string }, deps: BoardPlanDeps, notes: string[]): Promise<number> {
  const items = unplanned(seed.id);
  if (items.length < MIN_PER_BOARD) return 0;
  const accepted = all<{ id: number; name: string }>("SELECT id, name FROM board_plans WHERE site_id = ? AND status <> 'rejected'", site.id);
  let live: string[] = [];
  try {
    live = await deps.boards(site);
  } catch {
    /* the board map and the plans are enough to go on */
  }
  const mapped = listProfiles(site.id, 'pinterest').flatMap((p) => [...parseBoardMap(p.board_map ?? '').values()]);
  const existing = [...new Set([...accepted.map((a) => a.name), ...live, ...mapped])];
  const boards = Math.max(2, Math.min(8, Math.round(items.length / 30)));
  const answer = await deps.boardAudiences({
    site: { name: site.name, domain: site.domain },
    seed: seed.seed,
    keywords: items.map((i) => `- ${i.title}${/^Reader: (.+)$/m.exec(i.notes)?.[1] ? ` (Reader: ${/^Reader: (.+)$/m.exec(i.notes)![1]})` : ''}`).join('\n'),
    existing: existing.length ? existing.map((b) => `- ${b}`).join('\n') : '(none yet)',
    count: `${Math.max(2, boards - 1)} to ${boards + 1}`,
  });
  const parsed = tryParseJson<{ boards?: unknown }>(answer);
  if (!parsed) throw new Error('the AI did not answer the board plan with JSON');
  const raw = Array.isArray(parsed.value?.boards) ? (parsed.value.boards as Record<string, unknown>[]) : [];
  const byTitle = new Map(items.map((i) => [i.title.toLowerCase(), i.id]));
  let made = 0;
  transaction(() => {
    for (const b of raw) {
      const name = String(b?.name ?? '').replace(/[^\p{L}\p{N}' &-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (name.split(' ').length < 2) continue;
      const ids = (Array.isArray(b?.keywords) ? b.keywords : [])
        .map((k: unknown) => byTitle.get(String(k).trim().toLowerCase()))
        .filter((id: number | undefined): id is number => id !== undefined);
      const fresh = [...new Set(ids)].filter((id) => get('SELECT 1 FROM keyword_reserve WHERE id = ? AND plan_id IS NULL', id));
      if (fresh.length < MIN_PER_BOARD) continue;
      // A board that is already planned or accepted takes the keywords; a rejected one does not come back.
      const same = get<{ id: number; status: string }>('SELECT id, status FROM board_plans WHERE site_id = ? AND lower(name) = lower(?)', site.id, name);
      if (same?.status === 'rejected') continue;
      const planId = same?.id ?? Number(run(
        'INSERT INTO board_plans (site_id, seed_id, name, audience, grp) VALUES (?, ?, ?, ?, ?)',
        site.id, seed.id, name, String(b?.audience ?? '').replace(/\s+/g, ' ').trim().slice(0, 120), groupOf(name),
      ).lastInsertRowid);
      for (const id of fresh) run('UPDATE keyword_reserve SET plan_id = ? WHERE id = ?', planId, id);
      if (same?.status === 'accepted') regroupMoved(planId);
      made++;
    }
  });
  if (made === 0) notes.push(`no audience board could be made for “${seed.seed}”`);
  return made;
}

/** Keywords of an accepted board already in Keywords and not written yet: into the board's group. */
function regroupMoved(planId: number): void {
  const plan = get<{ grp: string }>('SELECT grp FROM board_plans WHERE id = ?', planId);
  if (!plan) return;
  run(
    `UPDATE keywords SET seed_keyword = ? WHERE status = 'go' AND id IN (
       SELECT keyword_id FROM keyword_reserve WHERE plan_id = ? AND status = 'moved' AND keyword_id IS NOT NULL)`,
    plan.grp, planId,
  );
}

/** The owner made the board on Pinterest: its group goes into each Pinterest account's board map. */
export function acceptBoardPlan(planId: number): BoardPlanRow | undefined {
  const plan = get<BoardPlanRow>('SELECT * FROM board_plans WHERE id = ?', planId);
  if (!plan) return undefined;
  transaction(() => {
    run("UPDATE board_plans SET status = 'accepted', decided_at = datetime('now') WHERE id = ?", planId);
    for (const profile of listProfiles(plan.site_id, 'pinterest')) {
      const map = profile.board_map ?? '';
      if (parseBoardMap(map).has(plan.grp)) continue;
      updateProfile(profile.id, { board_map: `${map.trim()}${map.trim() ? '\n' : ''}${plan.grp} = ${plan.name}` });
    }
    regroupMoved(planId);
  });
  return plan;
}

export function rejectBoardPlan(planId: number): void {
  // Its keywords stay in their seed's group, and are not offered to another board.
  run("UPDATE board_plans SET status = 'rejected', decided_at = datetime('now') WHERE id = ?", planId);
}
