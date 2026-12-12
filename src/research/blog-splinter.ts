import { all, get, run, transaction } from '../db/index.js';
import { addBlogQuestions, normaliseQuestion } from '../blog/repo.js';
import { articleCounts, chooseLinks } from '../blog/engine.js';
import { HALAL_RULE, halalOnly, haramWord } from '../core/halal.js';
import { QuestionIndex } from '../core/similar-title.js';
import type { SiteContentItem } from '../integrations/site-api.js';
import { tryParseJson } from '../pipeline/json.js';
import type { SiteRow } from '../db/repos.js';

/**
 * Blog Splinter: the blog's questions come by themselves too.
 *
 * The seeds that feed Keywords ("brownies") are split, a second time, into the
 * questions people ask Google about them ("Can you freeze fudgy brownies?",
 * "Why are my brownies cakey?"), each tied to a recipe of that family already
 * published on the site, since a blog article links to one. They wait in a
 * reserve and move to Blog whenever fewer than `blog_refill_below` are queued.
 */

/** Questions asked of the AI in one go. */
export const BLOG_BATCH = 15;
const DRY_NEW = 3;
const DRY_LIMIT = 3;
const RESERVE_CAP = 500;

export interface BlogReserveRow {
  id: number;
  site_id: number;
  seed_id: number | null;
  question: string;
  recipe: string;
  notes: string;
  seen: number | null;
  status: 'waiting' | 'moved' | 'dropped';
  blog_question_id: number | null;
  created_at: string;
  moved_at: string | null;
}

export interface BlogSplinterDeps {
  /** The AI's raw answer to the blog-splinter prompt. */
  blogSplinter(variables: Record<string, unknown>): Promise<string>;
  /** Everything published on the site: recipes and posts. */
  siteContent(site: SiteRow): Promise<SiteContentItem[]>;
  /** "Limit articles per dish": the number allowed, or null when off. */
  clusterCap(): number | null;
  /** Google knows this search: true / false / null (not asked). */
  googleKnows(text: string): Promise<boolean | null>;
}

export interface BlogRoundResult {
  queued: number;
  moved: number;
  grown: number;
  seed?: string;
}

export const blogQueued = (siteId: number): number =>
  get<{ n: number }>("SELECT COUNT(*) AS n FROM blog_questions WHERE site_id = ? AND status = 'queued'", siteId)?.n ?? 0;

export const blogReserveCounts = (siteId: number): { waiting: number; moved: number; dropped: number } => {
  const rows = all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM blog_reserve WHERE site_id = ? GROUP BY status', siteId);
  const n = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
  return { waiting: n('waiting'), moved: n('moved'), dropped: n('dropped') };
};

export const blogReserveOfSeed = (seedId: number, limit = 400): BlogReserveRow[] =>
  all<BlogReserveRow>('SELECT * FROM blog_reserve WHERE seed_id = ? ORDER BY id LIMIT ?', seedId, limit);

const READY = `FROM blog_reserve r LEFT JOIN splinter_seeds s ON s.id = r.seed_id
  WHERE r.site_id = ? AND r.status = 'waiting' AND (r.seed_id IS NULL OR s.status IN ('open', 'done'))`;

/** Move up to `n` questions from the reserve to Blog, queued; a repeat is dropped. */
export function moveBlogQuestions(siteId: number, n: number): { moved: number; dropped: number } {
  const rows = all<BlogReserveRow>(
    `SELECT r.* ${READY} ORDER BY CASE r.seen WHEN 1 THEN 0 WHEN 0 THEN 2 ELSE 1 END, r.id LIMIT ?`, siteId, Math.max(0, n));
  let moved = 0;
  let dropped = 0;
  transaction(() => {
    for (const r of rows) {
      const added = addBlogQuestions(siteId, [r.question], 'ai', 'queued').added;
      const q = added
        ? get<{ id: number }>('SELECT id FROM blog_questions WHERE site_id = ? AND question = ?', siteId, normaliseQuestion(r.question))
        : undefined;
      if (q) {
        run("UPDATE blog_reserve SET status = 'moved', blog_question_id = ?, moved_at = datetime('now') WHERE id = ?", q.id, r.id);
        moved++;
      } else {
        run("UPDATE blog_reserve SET status = 'dropped', moved_at = datetime('now') WHERE id = ?", r.id);
        dropped++;
      }
    }
  });
  return { moved, dropped };
}

/** Does a recipe belong to the seed's dish family: every word of the seed (singular or plural) in its title. */
export function ofSeed(title: string, seed: string): boolean {
  // cookie/cookies, peach/peaches, brownie/brownies: one stem each.
  const stem = (w: string) => w.replace(/s$/, '').replace(/e$/, '');
  const own = title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);
  return seed.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).every((w) => own.includes(stem(w)));
}

/** The AI's answer, read defensively: real questions, each about a listed recipe, none a repeat. */
export function readBlogSplinterAnswer(
  answer: string,
  known: QuestionIndex,
  recipes: SiteContentItem[],
): { question: string; recipe: string; notes: string }[] {
  const parsed = tryParseJson<{ questions?: unknown }>(answer);
  if (!parsed) throw new Error('the AI did not answer with JSON');
  const raw = Array.isArray(parsed.value?.questions) ? (parsed.value.questions as Record<string, unknown>[]) : [];
  const byTitle = new Map(recipes.map((r) => [r.title.toLowerCase(), r]));
  const out: { question: string; recipe: string; notes: string }[] = [];
  for (const item of raw) {
    const question = normaliseQuestion(String((typeof item === 'string' ? item : item?.question) ?? ''));
    const n = question.split(' ').length;
    if (n < 4 || n > 18) continue;
    if (halalOnly() && haramWord(question)) continue;
    if (known.find(question)) continue;
    const named = byTitle.get(String(item?.recipe ?? '').trim().toLowerCase());
    // The recipe the article will link to: the one named, or the closest one.
    const recipe = named ?? chooseLinks(question, recipes).recipe;
    if (!recipe) continue;
    known.add(question);
    const angle = String(item?.angle ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    out.push({ question, recipe: recipe.title, notes: angle ? `Angle: ${angle}` : '' });
  }
  return out;
}

interface SeedLike { id: number; seed: string; q_made: number; q_dry: number }

/** One batch of questions for the first seed that has published recipes. */
async function growBlog(site: SiteRow, deps: BlogSplinterDeps, target: number, notes: string[]): Promise<{ grown: number; seed?: string }> {
  const seeds = all<SeedLike>(
    `SELECT id, seed, q_made, q_dry FROM splinter_seeds
      WHERE site_id = ? AND status IN ('open', 'done') AND q_made < ? AND q_dry < ?
      ORDER BY made DESC, id`,
    site.id, target, DRY_LIMIT,
  );
  if (seeds.length === 0) return { grown: 0 };
  const content = await deps.siteContent(site);
  const counts = articleCounts(content);
  const cap = deps.clusterCap();
  const known = new QuestionIndex([
    ...all<{ q: string }>('SELECT question AS q FROM blog_questions WHERE site_id = ?', site.id).map((r) => r.q),
    ...all<{ q: string }>('SELECT question AS q FROM blog_reserve WHERE site_id = ?', site.id).map((r) => r.q),
  ]);
  // Questions already waiting per recipe, so no dish gets more than its share.
  const waitingFor = new Map<string, number>();
  for (const r of all<{ recipe: string }>("SELECT recipe FROM blog_reserve WHERE site_id = ? AND status = 'waiting'", site.id)) {
    waitingFor.set(r.recipe.toLowerCase(), (waitingFor.get(r.recipe.toLowerCase()) ?? 0) + 1);
  }
  const used = (title: string, slug: string) => (counts.get(slug) ?? 0) + (waitingFor.get(title.toLowerCase()) ?? 0);

  for (const seed of seeds) {
    const recipes = content
      .filter((c) => c.type === 'recipe' && ofSeed(c.title, seed.seed))
      .filter((c) => cap === null || used(c.title, c.slug) < cap)
      .sort((a, b) => used(a.title, a.slug) - used(b.title, b.slug))
      .slice(0, 60);
    if (recipes.length === 0) continue; // nothing of it published yet, or every dish has its share
    const existing = all<{ q: string }>(
      `SELECT question AS q FROM blog_reserve WHERE seed_id = ?
       UNION SELECT question FROM blog_questions WHERE site_id = ? ORDER BY 1 LIMIT 200`, seed.id, site.id).map((r) => r.q);
    const answer = await deps.blogSplinter({
      site: { name: site.name, domain: site.domain },
      seed: seed.seed,
      recipes: recipes.map((r) => `- ${r.title} (${counts.get(r.slug) ?? 0} article(s) so far)`).join('\n'),
      existing: existing.map((q) => `- ${q}`).join('\n') || '- (none yet)',
      count: Math.min(BLOG_BATCH, target - seed.q_made),
      contentRule: halalOnly() ? HALAL_RULE : '',
    });
    let grown = 0;
    for (const q of readBlogSplinterAnswer(answer, known, recipes)) {
      const recipe = recipes.find((r) => r.title === q.recipe)!;
      if (cap !== null && used(recipe.title, recipe.slug) >= cap) continue;
      const seen = await deps.googleKnows(q.question);
      const r = run(
        'INSERT OR IGNORE INTO blog_reserve (site_id, seed_id, question, recipe, notes, seen) VALUES (?, ?, ?, ?, ?, ?)',
        site.id, seed.id, q.question, q.recipe, q.notes, seen === null ? null : seen ? 1 : 0,
      );
      if (r.changes) {
        grown++;
        waitingFor.set(q.recipe.toLowerCase(), (waitingFor.get(q.recipe.toLowerCase()) ?? 0) + 1);
      }
    }
    run('UPDATE splinter_seeds SET q_made = q_made + ?, q_dry = ? WHERE id = ?', grown, grown < DRY_NEW ? seed.q_dry + 1 : 0, seed.id);
    return { grown, seed: seed.seed };
  }
  notes.push('Blog Splinter: no seed has a published recipe with room for another article yet');
  return { grown: 0 };
}

/** Blog side of a round: refill Blog from its reserve, grow the reserve when it runs low. */
export async function blogSplinterRound(
  site: SiteRow,
  deps: BlogSplinterDeps,
  notes: string[],
  pace: { force?: boolean; paused?: string } = {},
): Promise<BlogRoundResult> {
  const s = get<{ below: number; batch: number; target: number }>(
    'SELECT blog_refill_below AS below, blog_refill_batch AS batch, blog_splinter_target AS target FROM sites WHERE id = ?', site.id)!;
  const below = Math.max(1, s.below);
  const batch = Math.max(1, s.batch);
  const result: BlogRoundResult = { queued: blogQueued(site.id), moved: 0, grown: 0 };
  if (result.queued < below) {
    const r = moveBlogQuestions(site.id, Math.max(batch, below - result.queued));
    result.moved = r.moved;
    result.queued += r.moved;
    if (r.dropped) notes.push(`${r.dropped} blog question(s) dropped: already planned`);
  }
  const ready = get<{ n: number }>(`SELECT COUNT(*) AS n ${READY}`, site.id)?.n ?? 0;
  // Not grown while the last failure is under an hour old, nor while Blog already has plenty.
  if (pace.paused) {
    notes.push(`blog growing paused until an hour after the last failure (${pace.paused.slice(0, 16).replace('T', ' ')} UTC)`);
  } else if (!pace.force && result.queued >= below * 3) {
    notes.push(`blog not grown: ${result.queued} question(s) already queued`);
  } else if (ready < batch * 2 && blogReserveCounts(site.id).waiting < RESERVE_CAP) {
    const g = await growBlog(site, deps, Math.max(5, s.target), notes);
    result.grown = g.grown;
    result.seed = g.seed;
  }
  return result;
}
