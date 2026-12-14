import { all, get, run, transaction } from '../db/index.js';
import {
  addPastedKeywords,
  bufferChannelNames,
  getSite,
  listBufferAccounts,
  listProfiles,
  listSites,
  parseBoardMap,
  researchRepeats,
  type SiteRow,
} from '../db/repos.js';
import { BufferClient } from '../integrations/buffer.js';
import { pinterestSuggestions } from '../integrations/pinterest-page.js';
import { HALAL_RULE, halalOnly, haramWord } from '../core/halal.js';
import { DishIndex } from '../core/similar-title.js';
import { tryParseJson } from '../pipeline/json.js';
import { modelFor, PROMPT_MODELS } from '../pipeline/prompts.js';
import { askPrompt } from '../llm/ask.js';
import { TelegramClient } from '../integrations/telegram.js';
import { createLogger, errorMessage } from '../lib/logger.js';
import type { Settings } from '../settings.js';
import { serperStateIn } from './auto.js';
import { planSeedBoards, seedDueForPlan } from './board-plan.js';
import { blogSplinterRound, type BlogRoundResult, type BlogSplinterDeps } from './blog-splinter.js';
import { clusterCap } from '../blog/engine.js';
import { siteApiFor } from '../integrations/site-api-for.js';
import { siteSecrets } from '../db/repos.js';
import {
  autocomplete,
  filterWithModel,
  parseTopicIdeas,
  researchKeywords,
  titleCase,
  topicCandidates,
  verifyTopics,
} from './keywords.js';

const log = createLogger('auto-keywords');

/**
 * Content -> Auto keywords.
 *
 * Keywords never run dry, and nobody has to type them:
 *
 *   - A site's KEYWORDS (what the scheduler writes from) are refilled from its
 *     RESERVE whenever fewer than `refill_below` are waiting.
 *   - The reserve is grown from SEEDS, one batch at a time. With Splinter on, a
 *     seed ("brownies") is split into up to `splinter_target` (300) recipes that
 *     each have their own reader and angle ("air fryer brownies", "gluten free
 *     brownies for a crowd"); off, a seed is researched plainly on Google.
 *   - Seeds are taken in this order, the owner's own first and always kept:
 *     the board map's groups, the owner's keyword groups, the niche's dish
 *     families (brownies, cookies, cheesecake...), then the Pinterest boards.
 *   - A NEW site (no keywords, no seeds) gets its first seeds as a proposal:
 *     the owner accepts or rejects them on the page; untouched, they are
 *     accepted after 48 hours.
 *
 * This replaces the daily auto research: one way keywords arrive, not two.
 */

export const NEW_SITE_APPROVAL_HOURS = 48;
/** Recipes asked of the AI in one go: 300 in one answer would be cut short. */
export const SPLINTER_BATCH = 30;
/** Batches in a row bringing fewer than this many new recipes: the seed is used up. */
const DRY_BATCH_NEW = 5;
const DRY_BATCHES_LIMIT = 3;
/** The reserve stops growing past this many waiting, whatever the seeds. */
const RESERVE_CAP = 1500;
/** How many of the seed's and site's titles the AI is shown not to repeat. */
const EXISTING_SHOWN = 250;
/** Seeds proposed to a new site. */
const FIRST_SEEDS = 6;

export type SeedSource = 'board_map' | 'manual' | 'niche' | 'board' | 'owner';
export type SeedStatus = 'pending' | 'open' | 'done' | 'rejected';

export interface SeedRow {
  id: number;
  site_id: number;
  seed: string;
  source: SeedSource;
  topic: string;
  status: SeedStatus;
  made: number;
  target: number;
  dry_batches: number;
  approve_by: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReserveRow {
  id: number;
  site_id: number;
  seed_id: number | null;
  title: string;
  notes: string;
  seen: number | null;
  status: 'waiting' | 'moved' | 'dropped';
  keyword_id: number | null;
  created_at: string;
  moved_at: string | null;
}

/** What one round did on a site, kept on it for the page. */
export interface AutoKeywordsReport {
  at: string;
  waiting: number;
  moved: number;
  grown: number;
  seed?: string;
  proposed?: string[];
  approved?: number;
  notes: string[];
  error?: string;
  /** Blog Splinter's part, when the site's blog and Blog Splinter are on. */
  blog?: BlogRoundResult;
  blogError?: string;
  /** Audience boards proposed this round, and for which seed. */
  boards?: { seed: string; proposed: number };
  /** When growing last failed (the model could not answer): growing waits an hour after it. */
  failedAt?: string;
  blogFailedAt?: string;
}

/**
 * After a failed grow, the next waits this long. A round runs every 10 minutes on every site,
 * and each grow is a long prompt: retried that often while the model cannot answer, they kept
 * Gemini busy and the articles waiting behind them.
 */
export const FAILED_PAUSE_MS = 60 * 60_000;

/** No growing while this many times the refill threshold already waits: nothing needs it yet. */
export const ENOUGH_WAITING = 3;

const pausedSince = (at: string | undefined, now: Date): string | undefined =>
  at && now.getTime() - Date.parse(at) < FAILED_PAUSE_MS ? at : undefined;

/* -- Seeds ------------------------------------------------------------------ */

export const seedKey = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);

export const listSeeds = (siteId: number): SeedRow[] =>
  all<SeedRow>(
    `SELECT * FROM splinter_seeds WHERE site_id = ?
      ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'pending' THEN 1 WHEN 'done' THEN 2 ELSE 3 END, id`,
    siteId,
  );

export const getSeed = (id: number): SeedRow | undefined => get<SeedRow>('SELECT * FROM splinter_seeds WHERE id = ?', id);

/** Add a seed unless the site has it already. Answers its id, or null when it was there. */
export function addSeed(
  siteId: number,
  seedText: string,
  source: SeedSource,
  options: { topic?: string; status?: SeedStatus; target?: number; approveBy?: string | null } = {},
): number | null {
  const seed = seedKey(seedText);
  if (seed.length < 3) return null;
  if (get('SELECT 1 FROM splinter_seeds WHERE site_id = ? AND seed = ?', siteId, seed)) return null;
  const r = run(
    `INSERT INTO splinter_seeds (site_id, seed, source, topic, status, target, approve_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    siteId, seed, source, seedKey(options.topic || seed), options.status ?? 'open',
    Math.max(10, options.target ?? 300), options.approveBy ?? null,
  );
  return Number(r.lastInsertRowid);
}

export function setSeedStatus(id: number, status: SeedStatus): void {
  run("UPDATE splinter_seeds SET status = ?, approve_by = NULL, updated_at = datetime('now') WHERE id = ?", status, id);
}

/** Pending seeds whose 48 hours are over are accepted. Answers how many. */
export function approveDueSeeds(siteId: number, now = new Date()): number {
  return run(
    `UPDATE splinter_seeds SET status = 'open', approve_by = NULL, updated_at = datetime('now')
      WHERE site_id = ? AND status = 'pending' AND approve_by IS NOT NULL AND approve_by <= ?`,
    siteId, now.toISOString(),
  ).changes;
}

/* -- Reserve and queue ------------------------------------------------------ */

/** Keywords the scheduler can still write for the site. */
export function waitingKeywords(siteId: number): number {
  return get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM keyword_sites ks JOIN keywords k ON k.id = ks.keyword_id
      WHERE ks.site_id = ? AND ks.status = 'go' AND ks.blocked_at IS NULL AND k.status = 'go'`,
    siteId,
  )?.n ?? 0;
}

/** Reserve keywords ready to move: from accepted seeds (or none). */
export function reserveReady(siteId: number): number {
  return get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM keyword_reserve r LEFT JOIN splinter_seeds s ON s.id = r.seed_id
      WHERE r.site_id = ? AND r.status = 'waiting' AND (r.seed_id IS NULL OR s.status IN ('open', 'done'))`,
    siteId,
  )?.n ?? 0;
}

export const reserveCounts = (siteId: number): { waiting: number; moved: number; dropped: number } => {
  const rows = all<{ status: string; n: number }>(
    'SELECT status, COUNT(*) AS n FROM keyword_reserve WHERE site_id = ? GROUP BY status', siteId);
  const n = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
  return { waiting: n('waiting'), moved: n('moved'), dropped: n('dropped') };
};

export const reserveOfSeed = (seedId: number, limit = 400): ReserveRow[] =>
  all<ReserveRow>('SELECT * FROM keyword_reserve WHERE seed_id = ? ORDER BY id LIMIT ?', seedId, limit);

const isNewSite = (siteId: number): boolean =>
  !get('SELECT 1 FROM keyword_sites WHERE site_id = ? LIMIT 1', siteId)
  && !get('SELECT 1 FROM splinter_seeds WHERE site_id = ? LIMIT 1', siteId);

/**
 * Move up to `n` keywords from the reserve to Keywords, the ones Google knows
 * first. A repeat of what the site has is dropped, never added twice.
 */
export function moveFromReserve(siteId: number, n: number): { moved: number; dropped: number } {
  // An accepted audience board's group wins over the seed's, so the pin goes to that board.
  const rows = all<ReserveRow & { topic: string | null }>(
    `SELECT r.*, COALESCE(p.grp, s.topic) AS topic FROM keyword_reserve r LEFT JOIN splinter_seeds s ON s.id = r.seed_id
       LEFT JOIN board_plans p ON p.id = r.plan_id AND p.status = 'accepted'
      WHERE r.site_id = ? AND r.status = 'waiting' AND (r.seed_id IS NULL OR s.status IN ('open', 'done'))
      ORDER BY CASE r.seen WHEN 1 THEN 0 WHEN 0 THEN 2 ELSE 1 END, r.id
      LIMIT ?`,
    siteId, Math.max(0, n),
  );
  let moved = 0;
  let dropped = 0;
  // One topic group per seed: its pins then go to the seed's board.
  const byTopic = new Map<string, typeof rows>();
  for (const r of rows) {
    const topic = r.topic || 'auto';
    byTopic.set(topic, [...(byTopic.get(topic) ?? []), r]);
  }
  // What the site has already: a reserve title landing on one of these was a repeat.
  const linkedBefore = new Set(
    all<{ id: number }>('SELECT keyword_id AS id FROM keyword_sites WHERE site_id = ?', siteId).map((r) => r.id),
  );
  for (const [topic, group] of byTopic) {
    addPastedKeywords(group.map((r) => r.title), topic, [siteId], {
      annotations: new Map(group.filter((r) => r.notes).map((r) => [r.title.toLowerCase(), r.notes])),
    });
    transaction(() => {
      for (const r of group) {
        const k = get<{ id: number }>(
          `SELECT k.id FROM keywords k JOIN keyword_sites ks ON ks.keyword_id = k.id AND ks.site_id = ?
            WHERE lower(k.spy_title) = lower(?) AND ks.status = 'go' AND k.status = 'go'`,
          siteId, r.title,
        );
        if (k && !linkedBefore.has(k.id)) {
          linkedBefore.add(k.id);
          run("UPDATE keyword_reserve SET status = 'moved', keyword_id = ?, moved_at = datetime('now') WHERE id = ?", k.id, r.id);
          moved++;
        } else {
          run("UPDATE keyword_reserve SET status = 'dropped', moved_at = datetime('now') WHERE id = ?", r.id);
          dropped++;
        }
      }
    });
  }
  return { moved, dropped };
}

/* -- Splinter --------------------------------------------------------------- */

export interface SplinterIdea {
  title: string;
  notes: string;
}

/**
 * The AI's answer, read defensively: real searches of 2-8 words, no repeat of
 * the reserve, the site or each other (same dish, other words), nothing the
 * Halal rule refuses.
 */
export function readSplinterAnswer(answer: string, known: DishIndex, seed: string): { ideas: SplinterIdea[]; notes: string[] } {
  const parsed = tryParseJson<{ keywords?: unknown }>(answer);
  if (!parsed) throw new Error('the AI did not answer with JSON');
  const raw = Array.isArray(parsed.value?.keywords) ? (parsed.value.keywords as Record<string, unknown>[]) : [];
  const ideas: SplinterIdea[] = [];
  const notes: string[] = [];
  const clean = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  for (const k of raw) {
    const keyword = clean(typeof k === 'string' ? k : k?.keyword, 120).toLowerCase().replace(/^["'“”]+|["'“”.?!]+$/g, '');
    const words = keyword.split(' ').filter(Boolean).length;
    if (words < 2 || words > 8 || keyword.length < 6) continue;
    // A round-up, not one recipe: "25 ...", "top 10 ...", "les meilleures recettes de ...".
    if (/^\d+\s|(?<![\p{L}])(best|top)\s+\d+(?![\p{L}])|(?<![\p{L}])(meilleure?s?|top)\s+(\d+|recettes|idées|idees)(?![\p{L}])/iu.test(keyword)) continue;
    const haram = halalOnly() ? haramWord(`${keyword} ${seed}`) : null;
    if (haram) {
      notes.push(`“${keyword}” left out: ${haram} (Halal only)`);
      continue;
    }
    const title = titleCase(keyword);
    if (known.find(title)) continue;
    known.add(title);
    // Who it is for, kept with the keyword: the article is written for that reader.
    const reader = clean(k?.audience ?? k?.reader, 120);
    const problem = clean(k?.problem, 240);
    const situation = clean(k?.situation, 240);
    const angle = clean(k?.angle, 240);
    const from = clean(k?.from, 120);
    ideas.push({
      title,
      notes: [
        reader && `Reader: ${reader}`,
        problem && `Problem: ${problem}`,
        situation && `Situation: ${situation}`,
        angle && `Angle: ${angle}`,
        from && `Pinterest search: ${from}`,
      ].filter(Boolean).join('\n'),
    });
  }
  return { ideas, notes };
}

/** Does Google's search bar know the keyword (whole, or its first 4 or 3 words)? null when it cannot be asked. */
export async function googleKnowsTitle(title: string, ask: (q: string) => Promise<string[]> = autocomplete, minWords = 2): Promise<boolean | null> {
  const words = title.toLowerCase().split(' ').filter(Boolean);
  const tries = [...new Set([words.join(' '), words.slice(0, 4).join(' '), words.slice(0, 3).join(' ')])].filter((t) => t.split(' ').length >= minWords);
  try {
    for (const start of tries) {
      const said = await ask(start);
      const want = start.split(' ');
      if (said.some((s) => want.every((w) => s.toLowerCase().includes(w.replace(/s$/, ''))))) return true;
    }
    return false;
  } catch {
    return null;
  }
}

/** Pinterest refuses an address that asks in bursts: a pause between two questions. */
const PINTEREST_PAUSE_MS = 1200;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Does Pinterest's search bar know the keyword? One question, its first three
 * words; known when a suggestion covers the whole keyword or its first four
 * words. null when Pinterest does not answer (an empty list is Pinterest
 * limiting the address, not "nobody searches this").
 */
export async function pinterestKnowsTitle(title: string, ask: (q: string) => Promise<string[]>): Promise<boolean | null> {
  const words = title.toLowerCase().split(' ').filter(Boolean);
  if (words.length < 2) return null;
  let said: string[];
  try {
    said = await ask(words.slice(0, 3).join(' '));
  } catch {
    return null;
  }
  if (said.length === 0) return null;
  const stem = (w: string) => w.replace(/s$/, '');
  const covers = (suggestion: string, want: string[]) => {
    const have = suggestion.toLowerCase().split(/\s+/).map(stem);
    return want.every((w) => have.includes(stem(w)));
  };
  const starts = [words, words.slice(0, 4)].filter((w) => w.length >= 3);
  return said.some((s) => starts.some((w) => covers(s, w)));
}

/** What the round needs from the outside: the AI, Google, Buffer. Replaced in tests. */
export interface AutoKeywordsDeps {
  /** The AI's raw answer to the splinter prompt. */
  splinter(variables: Record<string, unknown>): Promise<string>;
  /** Plain Google research for a seed (Splinter off): recipe titles, best first. */
  research(seed: string, siteId: number): Promise<string[]>;
  /** The niche's dish families, most searched first. */
  nicheTopics(niche: string): Promise<string[]>;
  /** The site's real Pinterest board names; [] when they cannot be read. */
  boards(site: SiteRow): Promise<string[]>;
  /** Google knows this search: true / false / null (not asked). */
  googleKnows(title: string): Promise<boolean | null>;
  /** Pinterest's search bar knows it: true / false / null (Pinterest did not answer). Asked before Google. */
  pinterestKnows?(title: string): Promise<boolean | null>;
  /** What Pinterest's search bar suggests around a seed: what its users really type. */
  pinterestOffer?(seed: string): Promise<string[]>;
  notify(text: string): Promise<void>;
  /** Blog Splinter's needs; without them the blog part is left out. */
  blog?: BlogSplinterDeps;
  /** The AI's answer to the board-audiences prompt; without it no audience board is proposed. */
  boardAudiences?(variables: Record<string, unknown>): Promise<string>;
}

/** The owner's board map groups and boards, over every Pinterest account of the site. */
function boardMapOf(siteId: number): { groups: Map<string, string>; defaults: string[] } {
  const groups = new Map<string, string>();
  const defaults: string[] = [];
  for (const p of listProfiles(siteId, 'pinterest')) {
    for (const [g, b] of parseBoardMap(p.board_map ?? '')) if (!groups.has(g)) groups.set(g, b);
    if ((p.default_board ?? '').trim()) defaults.push(p.default_board.trim());
  }
  return { groups, defaults };
}

/** A board's name as a seed: "Easy Brownie Recipes" -> "brownie". '' for a general board. */
export function boardSeed(name: string): string {
  return seedKey(name)
    .replace(/[&+|/]/g, ' ')
    .split(' ')
    .filter((w) => w && !['easy', 'best', 'recipe', 'recipes', 'ideas', 'idea', 'simple', 'quick', 'homemade', 'delicious',
      'favorite', 'yummy', 'tasty', 'our', 'my', 'the', 'and', 'for', 'of', 'food', 'all', 'good'].includes(w))
    .join(' ');
}

/**
 * The next seed to grow, made from the first source that has one the site has
 * not used: the board map, the owner's keyword groups, the niche, the boards.
 */
async function nextSeed(site: SiteRow, deps: AutoKeywordsDeps, status: SeedStatus, approveBy: string | null, notes: string[]): Promise<number | null> {
  const target = site.splinter_target ?? 300;
  const opts = (topic?: string) => ({ topic, status, target, approveBy });
  const { groups } = boardMapOf(site.id);
  for (const group of groups.keys()) {
    const id = addSeed(site.id, group, 'board_map', opts(group));
    if (id) return id;
  }
  const manual = all<{ seed: string }>(
    `SELECT k.seed_keyword AS seed, COUNT(*) AS n FROM keywords k JOIN keyword_sites ks ON ks.keyword_id = k.id
      WHERE ks.site_id = ? AND k.auto_added_at IS NULL AND trim(k.seed_keyword) <> ''
        AND NOT EXISTS (SELECT 1 FROM keyword_reserve r WHERE r.keyword_id = k.id)
      GROUP BY k.seed_keyword ORDER BY n DESC`,
    site.id,
  );
  for (const m of manual) {
    const id = addSeed(site.id, m.seed, 'manual', opts(m.seed));
    if (id) return id;
  }
  const niche = (site.auto_research_niche ?? '').trim();
  if (niche) {
    try {
      for (const topic of await deps.nicheTopics(niche)) {
        const id = addSeed(site.id, topic, 'niche', opts());
        if (id) return id;
      }
    } catch (err) {
      notes.push(`the niche's topics could not be read: ${errorMessage(err)}`);
    }
  } else {
    notes.push('no niche set: seeds come from the board map, your keywords and the boards only');
  }
  let boards: string[] = [];
  try {
    boards = await deps.boards(site);
  } catch (err) {
    notes.push(`the Pinterest boards could not be read: ${errorMessage(err)}`);
  }
  for (const b of [...boards, ...groups.values(), ...boardMapOf(site.id).defaults]) {
    const seed = boardSeed(b);
    if (seed.length < 3) continue;
    const id = addSeed(site.id, seed, 'board', opts());
    if (id) return id;
  }
  return null;
}

/** The seed being grown: the oldest open one still short of its target. */
const currentSeed = (siteId: number): SeedRow | undefined =>
  get<SeedRow>(
    `SELECT * FROM splinter_seeds WHERE site_id = ? AND status = 'open' AND made < target
      ORDER BY CASE source WHEN 'owner' THEN 0 WHEN 'board_map' THEN 1 WHEN 'manual' THEN 2 WHEN 'niche' THEN 3 ELSE 4 END, id LIMIT 1`,
    siteId,
  );

/**
 * Pinterest's searches around the seed, asked once per seed and kept on it:
 * the ones about the seed (a word of it), not refused by the Halal rule.
 */
async function pinterestOfferFor(seed: SeedRow & { pinterest?: string | null }, deps: AutoKeywordsDeps, notes: string[]): Promise<string[]> {
  if (seed.pinterest) {
    try {
      return JSON.parse(seed.pinterest) as string[];
    } catch {
      /* asked again below */
    }
  }
  if (!deps.pinterestOffer) return [];
  try {
    const stem = (w: string) => w.replace(/s$/, '').replace(/e$/, '');
    const seedWords = seed.seed.split(' ').map(stem);
    const found = [...new Set((await deps.pinterestOffer(seed.seed)).map((q) => q.toLowerCase().replace(/\s+/g, ' ').trim()))]
      .filter((q) => q !== seed.seed && q.split(' ').length >= 2)
      .filter((q) => q.split(' ').map(stem).some((w) => seedWords.includes(w)))
      .filter((q) => !(halalOnly() && haramWord(q)))
      .slice(0, 40);
    run('UPDATE splinter_seeds SET pinterest = ? WHERE id = ?', JSON.stringify(found), seed.id);
    if (!found.length) notes.push(`Pinterest suggested nothing around “${seed.seed}”: the keywords are the AI's own`);
    return found;
  } catch (err) {
    notes.push(`Pinterest's search bar was not asked (${errorMessage(err)}): the keywords are the AI's own`);
    return [];
  }
}

/** One batch for a seed into the reserve. Answers how many new keywords it brought. */
export async function growSeed(site: SiteRow, seed: SeedRow, deps: AutoKeywordsDeps, notes: string[]): Promise<number> {
  const known = new DishIndex();
  const shown: string[] = [];
  for (const r of all<{ title: string }>('SELECT title FROM keyword_reserve WHERE site_id = ? ORDER BY seed_id = ? DESC, id DESC', site.id, seed.id)) {
    known.add(r.title);
    if (shown.length < EXISTING_SHOWN) shown.push(r.title);
  }
  for (const t of researchRepeats([site.id]).here) known.add(t);
  const want = Math.min(SPLINTER_BATCH, seed.target - seed.made);
  let ideas: SplinterIdea[] = [];
  try {
    if (site.splinter_on ?? 1) {
      const offered = (await pinterestOfferFor(seed, deps, notes)).filter((q) => !known.find(titleCase(q)));
      const answer = await deps.splinter({
        site: { name: site.name, domain: site.domain },
        niche: (site.auto_research_niche ?? '').trim() || seed.seed,
        language: 'French',
        seed: seed.seed,
        pinterest: offered.length ? offered.map((q) => `- ${q}`).join('\n') : '(none)',
        count: want,
        existing: shown.map((t) => `- ${t}`).join('\n') || '- (none yet)',
        contentRule: halalOnly() ? HALAL_RULE : '',
      });
      const read = readSplinterAnswer(answer, known, seed.seed);
      ideas = read.ideas.slice(0, want);
      notes.push(...read.notes.slice(0, 5));
    } else {
      for (const t of await deps.research(seed.seed, site.id)) {
        const title = titleCase(t);
        if (known.find(title)) continue;
        known.add(title);
        ideas.push({ title, notes: '' });
        if (ideas.length >= want) break;
      }
    }
  } catch (err) {
    run("UPDATE splinter_seeds SET last_error = ?, updated_at = datetime('now') WHERE id = ?", errorMessage(err).slice(0, 300), seed.id);
    throw err;
  }
  let added = 0;
  for (const idea of ideas) {
    // Pinterest's search bar first, Google's when Pinterest does not know it or does not answer.
    const onPinterest = deps.pinterestKnows ? await deps.pinterestKnows(idea.title) : null;
    const onGoogle = onPinterest ? null : await deps.googleKnows(idea.title);
    const seen = onPinterest || onGoogle ? 1 : onPinterest === null && onGoogle === null ? null : 0;
    const by = onPinterest ? 'Pinterest' : onGoogle ? 'Google' : null;
    const r = run(
      'INSERT OR IGNORE INTO keyword_reserve (site_id, seed_id, title, notes, seen, seen_by) VALUES (?, ?, ?, ?, ?, ?)',
      site.id, seed.id, idea.title, idea.notes, seen, by,
    );
    added += r.changes;
  }
  const dry = added < DRY_BATCH_NEW ? seed.dry_batches + 1 : 0;
  const made = seed.made + added;
  const done = made >= seed.target || dry >= DRY_BATCHES_LIMIT;
  run(
    `UPDATE splinter_seeds SET made = ?, dry_batches = ?, last_error = NULL,
       status = CASE WHEN ? AND status = 'open' THEN 'done' ELSE status END, updated_at = datetime('now') WHERE id = ?`,
    made, dry, done ? 1 : 0, seed.id,
  );
  return added;
}

/* -- The round -------------------------------------------------------------- */

const saveReport = (siteId: number, report: AutoKeywordsReport): void => {
  run('UPDATE sites SET auto_keywords_report = ? WHERE id = ?', JSON.stringify(report), siteId);
};

export function lastReport(site: Pick<SiteRow, 'auto_keywords_report'>): AutoKeywordsReport | null {
  try {
    return site.auto_keywords_report ? (JSON.parse(site.auto_keywords_report) as AutoKeywordsReport) : null;
  } catch {
    return null;
  }
}

/**
 * One round on one site: accept the seeds whose 48 hours are over, propose
 * seeds to a new site, refill Keywords from the reserve when they run low, and
 * grow the reserve by one batch when it needs it.
 */
export async function autoKeywordsRound(site: SiteRow, deps: AutoKeywordsDeps, now = new Date(), force = false): Promise<AutoKeywordsReport> {
  const report: AutoKeywordsReport = { at: now.toISOString(), waiting: 0, moved: 0, grown: 0, notes: [] };
  const prev = lastReport(site);
  const paused = force ? undefined : pausedSince(prev?.failedAt, now);
  const blogPaused = force ? undefined : pausedSince(prev?.blogFailedAt, now);
  try {
    report.approved = approveDueSeeds(site.id, now);

    if (isNewSite(site.id)) {
      // A new site: its first seeds wait for the owner, 48 hours at most.
      const approveBy = new Date(now.getTime() + NEW_SITE_APPROVAL_HOURS * 3_600_000).toISOString();
      const proposed: string[] = [];
      for (let i = 0; i < FIRST_SEEDS; i++) {
        const id = await nextSeed(site, deps, 'pending', approveBy, report.notes);
        if (!id) break;
        proposed.push(getSeed(id)!.seed);
      }
      report.proposed = proposed;
      if (proposed.length) {
        await deps.notify(`<b>Auto keywords</b> — ${site.domain}\nProposed seeds: ${proposed.join(', ')}.\n`
          + `Accept or reject them on Content → Auto keywords; untouched, they are accepted in ${NEW_SITE_APPROVAL_HOURS} hours.`).catch(() => undefined);
      } else {
        report.notes.push('no seed could be proposed: set the niche, a board map or a few keywords');
      }
    }

    const below = Math.max(1, site.refill_below ?? 10);
    const batch = Math.max(1, site.refill_batch ?? 20);
    report.waiting = waitingKeywords(site.id);
    if (report.waiting < below) {
      const r = moveFromReserve(site.id, Math.max(batch, below - report.waiting));
      report.moved = r.moved;
      if (r.dropped) report.notes.push(`${r.dropped} reserve keyword(s) dropped: already on the site`);
      report.waiting += r.moved;
    }

    // Grow: the seed being splintered goes on to its target; a new seed is
    // started only when the reserve runs low.
    const waitingReserve = reserveCounts(site.id).waiting;
    const enough = !force && report.waiting >= below * ENOUGH_WAITING;
    if (paused) {
      report.failedAt = paused;
      report.notes.push(`growing paused until an hour after the last failure (${paused.slice(0, 16).replace('T', ' ')} UTC)`);
    } else if (enough) {
      report.notes.push(`not grown: ${report.waiting} keyword(s) already waiting`);
    } else if (waitingReserve < RESERVE_CAP) {
      let seed = currentSeed(site.id);
      if (!seed && (force || reserveReady(site.id) < batch * 2) && !get("SELECT 1 FROM splinter_seeds WHERE site_id = ? AND status = 'pending'", site.id)) {
        const id = await nextSeed(site, deps, 'open', null, report.notes);
        seed = id ? getSeed(id) : undefined;
      }
      // A pending seed of a new site gets one batch, so the owner sees what it would bring.
      seed ??= get<SeedRow>("SELECT * FROM splinter_seeds WHERE site_id = ? AND status = 'pending' AND made = 0 ORDER BY id LIMIT 1", site.id);
      if (seed) {
        report.seed = seed.seed;
        report.grown = await growSeed(site, seed, deps, report.notes);
      }
    }
  } catch (err) {
    report.error = errorMessage(err);
    report.failedAt = report.at;
  }
  // Audience boards: a seed with enough keywords without a board gets a proposal.
  if (deps.boardAudiences && !report.error) {
    const due = seedDueForPlan(site.id);
    if (due) {
      try {
        report.boards = { seed: due.seed, proposed: await planSeedBoards(site, due, { boardAudiences: deps.boardAudiences, boards: deps.boards }, report.notes) };
        if (report.boards.proposed) {
          await deps.notify(`<b>Auto keywords</b> — ${site.domain}\nNew Pinterest boards proposed for “${due.seed}”. `
            + 'Create them on Pinterest, then accept them on Content → Auto keywords.').catch(() => undefined);
        }
      } catch (err) {
        report.notes.push(`audience boards: ${errorMessage(err)}`);
      }
    }
  }
  // The blog's questions, apart: a recipe failure does not stop them, nor the reverse.
  const blogOn = get<{ yes: number }>('SELECT blog_enabled * blog_splinter_on AS yes FROM sites WHERE id = ?', site.id)?.yes;
  if (blogOn && deps.blog) {
    try {
      report.blog = await blogSplinterRound(site, deps.blog, report.notes, { force, paused: blogPaused });
    } catch (err) {
      report.blogError = errorMessage(err);
      report.blogFailedAt = report.at;
    }
    if (blogPaused && !report.blogFailedAt) report.blogFailedAt = blogPaused;
  }
  saveReport(site.id, report);
  if (report.moved || report.grown || report.error || report.blog?.moved || report.blog?.grown || report.blogError) {
    log.info(`auto keywords ${site.domain}: ${JSON.stringify({ ...report, notes: report.notes.slice(0, 3) })}`);
  }
  return report;
}

/* -- Live wiring ------------------------------------------------------------ */

export function liveAutoKeywordsDeps(settings: Settings, key: Buffer): AutoKeywordsDeps {
  const serperKey = settings.get('serper_api_key');
  const serperState = serperStateIn(settings);
  const freshNicheTopics = async (niche: string): Promise<string[]> => {
    const { candidates, notes } = await topicCandidates(niche, { serperKey, serperState });
    const today = new Date().toLocaleDateString('fr-FR', { year: 'numeric', month: 'long', day: 'numeric', timeZone: settings.get('timezone') });
    const answer = await askPrompt(settings, key, 'research-topics', {
      niche, today, candidates: candidates.map((c) => `- ${c}`).join('\n') || '(none)', siteMix: '(not available)',
    });
    const ideas = await verifyTopics(parseTopicIdeas(niche, answer.content, notes));
    // The niche's dish families first (brownies, cookies...), the season's after.
    return [...ideas.topics, ...ideas.seasonal].map((t) => t.topic);
  };
  // Splinter follows the model chosen for research unless it has one of its own.
  const splinterModel = () => (modelFor('splinter') === PROMPT_MODELS.splinter?.model ? modelFor('research-topics') : modelFor('splinter'));
  return {
    async splinter(variables) {
      return (await askPrompt(settings, key, 'splinter', variables, { model: splinterModel() })).content;
    },
    async research(seed, siteId) {
      const repeats = researchRepeats([siteId]);
      const result = await filterWithModel(
        await researchKeywords(seed, { serperKey, serperState, existingTitles: repeats.here, elsewhere: repeats.elsewhere }),
        async (vars) => (await askPrompt(settings, key, 'research-filter', vars)).content,
      );
      return result.recipes.filter((r) => !r.existing && !r.broad).map((r) => r.text);
    },
    async nicheTopics(niche) {
      // Asked once a day per niche: a new site's six proposals, and each later seed, read the same list.
      const cached = topicCache.get(niche);
      if (cached && Date.now() - cached.at < 24 * 3_600_000) return cached.topics;
      const topics = await freshNicheTopics(niche);
      if (topics.length) topicCache.set(niche, { at: Date.now(), topics });
      return topics;
    },
    async boards(site) {
      const names: string[] = [];
      for (const profile of listProfiles(site.id, 'pinterest').filter((p) => p.enabled)) {
        const token = listBufferAccounts(site.id, key).find((a) => a.profileId === profile.id && a.enabled && a.token);
        if (!token) continue;
        const client = new BufferClient(token.token);
        const channels = (await client.getChannels(await client.getOrganizationId())).filter((c) => c.service === '' || c.service === 'pinterest');
        const wanted = bufferChannelNames(profile).map((n) => n.toLowerCase());
        const channel = wanted.length ? channels.find((c) => wanted.includes(c.name.toLowerCase())) : channels[0];
        for (const b of channel?.boards ?? []) if (!names.includes(b.name)) names.push(b.name);
      }
      return names;
    },
    googleKnows: (title) => googleKnowsTitle(title),
    async boardAudiences(variables) {
      const model = modelFor('board-audiences') === PROMPT_MODELS['board-audiences']?.model ? modelFor('research-topics') : modelFor('board-audiences');
      return (await askPrompt(settings, key, 'board-audiences', variables, { model })).content;
    },
    async pinterestKnows(title) {
      await pause(PINTEREST_PAUSE_MS);
      return pinterestKnowsTitle(title, (q) => pinterestSuggestions(q, 'fr'));
    },
    async pinterestOffer(seed) {
      // The seed, then the starts people add to it: what follows "brownies for", "easy brownies"...
      const out: string[] = [];
      for (const start of [seed, `${seed} for`, `${seed} with`, `easy ${seed}`, `healthy ${seed}`, `${seed} recipe`]) {
        await pause(PINTEREST_PAUSE_MS);
        try {
          out.push(...(await pinterestSuggestions(start, 'fr')));
        } catch (err) {
          if (out.length === 0) throw err; // Pinterest refuses this server: say so once
          break;
        }
      }
      return out;
    },
    blog: {
      async blogSplinter(variables) {
        const model = modelFor('blog-splinter') === PROMPT_MODELS['blog-splinter']?.model ? modelFor('blog-questions') : modelFor('blog-splinter');
        return (await askPrompt(settings, key, 'blog-splinter', variables, { model })).content;
      },
      siteContent: async (site) => siteApiFor(site, siteSecrets(site, key).apiToken).getContent(),
      clusterCap: () => clusterCap(settings),
      // A question's first words alone ("can you freeze") would always be known: four at least.
      googleKnows: (q) => googleKnowsTitle(q.replace(/\?$/, ''), autocomplete, 4),
    },
    async notify(text) {
      if (!settings.getBool('telegram_enabled')) return;
      await new TelegramClient(settings.get('telegram_bot_token'), settings.get('telegram_chat_id')).sendMessage(text);
    },
  };
}

const topicCache = new Map<string, { at: number; topics: string[] }>();

let busy = false;

/** Every few minutes: one round on each site with auto keywords on. */
export async function autoKeywordsTick(settings: Settings, key: Buffer, now = new Date(), deps = liveAutoKeywordsDeps(settings, key)): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (const listed of listSites()) {
      const site = getSite(listed.id);
      if (!site?.auto_keywords_on) continue;
      await autoKeywordsRound(site, deps, now);
    }
  } catch (err) {
    log.warn(`auto keywords tick failed: ${errorMessage(err)}`);
  } finally {
    busy = false;
  }
}
