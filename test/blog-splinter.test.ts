import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, closeDatabase, get, openDatabase, run } from '../src/db/index.js';
import { getSite, upsertSite } from '../src/db/repos.js';
import { addBlogQuestions } from '../src/blog/repo.js';
import { addSeed, autoKeywordsRound, type AutoKeywordsDeps } from '../src/research/auto-keywords.js';
import { ofSeed, readBlogSplinterAnswer, type BlogSplinterDeps } from '../src/research/blog-splinter.js';
import { QuestionIndex } from '../src/core/similar-title.js';
import type { SiteContentItem } from '../src/integrations/site-api.js';
import { setLogLevel } from '../src/lib/logger.js';

const KEY = randomBytes(32);
let site: number;

const recipe = (title: string): SiteContentItem => ({
  type: 'recipe', title, slug: title.toLowerCase().replace(/ /g, '-'), summary: '', url: `https://s.com/${title}`,
});
const CONTENT = [recipe('Fudgy Brownies'), recipe('Air Fryer Brownies'), recipe('Chewy Oatmeal Cookies')];

const QUESTIONS = [
  'Can you freeze fudgy brownies?', 'Why are my brownies cakey instead of fudgy?', 'How long do brownies last on the counter?',
  'Can you make brownies without eggs?', 'What pan size is best for brownies?', 'How do you know when brownies are done?',
];

let asked: Record<string, unknown>[] = [];
const blogDeps = (over: Partial<BlogSplinterDeps> = {}): BlogSplinterDeps => ({
  blogSplinter: async (v) => {
    asked.push(v);
    return JSON.stringify({ questions: QUESTIONS.map((q, i) => ({ question: q, recipe: i % 2 ? 'Air Fryer Brownies' : 'Fudgy Brownies', angle: 'storage' })) });
  },
  siteContent: async () => CONTENT,
  clusterCap: () => null,
  googleKnows: async () => true,
  ...over,
});
const deps = (blog = blogDeps()): AutoKeywordsDeps => ({
  splinter: async () => '{"keywords":[]}',
  research: async () => [],
  nicheTopics: async () => [],
  boards: async () => [],
  googleKnows: async () => true,
  notify: async () => undefined,
  blog,
});

beforeEach(() => {
  setLogLevel('error');
  asked = [];
  openDatabase(':memory:');
  site = upsertSite({ name: 's', domain: 's.com', status: 'active', daily_target: 3, interval_minutes: 60 }, KEY);
  run('UPDATE sites SET auto_keywords_on = 1, blog_enabled = 1, blog_refill_below = 3, blog_refill_batch = 4 WHERE id = ?', site);
  addSeed(site, 'cookies', 'owner');
  addSeed(site, 'brownies', 'owner');
});
afterEach(() => closeDatabase());

const round = () => autoKeywordsRound(getSite(site)!, deps());
const queued = () => all<{ question: string }>("SELECT question FROM blog_questions WHERE status = 'queued' ORDER BY id").map((r) => r.question);

describe('Blog Splinter', () => {
  it('splits a seed into questions about its published recipes, then moves them to Blog when it runs low', async () => {
    const r = await round();
    // Cookies come first but the AI is shown only that seed's recipes.
    expect(asked[0]!.seed).toBe('cookies');
    expect(asked[0]!.recipes).toBe('- Chewy Oatmeal Cookies (0 article(s) so far)');
    expect(r.blog).toMatchObject({ moved: 0 });
    expect(get<{ n: number }>("SELECT COUNT(*) AS n FROM blog_reserve WHERE status = 'waiting'")!.n).toBeGreaterThan(0);
    await round();
    expect(queued()).toHaveLength(4);
  });

  it('leaves Blog alone while enough questions are queued, and when the blog or Blog Splinter is off', async () => {
    addBlogQuestions(site, ['Q one about pie?', 'Q two about cake?', 'Q three about tart?']);
    await round();
    expect(queued()).toHaveLength(3);

    run('UPDATE sites SET blog_splinter_on = 0 WHERE id = ?', site);
    asked = [];
    run("DELETE FROM blog_questions");
    expect((await round()).blog).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('gives no recipe more questions than the blog allows per dish', async () => {
    await autoKeywordsRound(getSite(site)!, deps(blogDeps({ clusterCap: () => 1 })));
    const perRecipe = all<{ recipe: string; n: number }>('SELECT recipe, COUNT(*) AS n FROM blog_reserve GROUP BY recipe');
    expect(perRecipe.every((r) => r.n <= 1)).toBe(true);
  });

  it('keeps going with the blog when the recipes side fails', async () => {
    const d = deps();
    d.splinter = async () => { throw new Error('model down'); };
    const r = await autoKeywordsRound(getSite(site)!, d);
    expect(r.error).toBe('model down');
    expect(r.blog?.grown).toBeGreaterThan(0);
  });

  it('reads the answer: real questions, a listed recipe, no repeats', () => {
    const known = new QuestionIndex(['Can you freeze fudgy brownies?']);
    const out = readBlogSplinterAnswer(JSON.stringify({ questions: [
      { question: 'can you freeze fudgy brownies', recipe: 'Fudgy Brownies' },
      { question: 'Can you freeze brownies that are fudgy?', recipe: 'Fudgy Brownies' },
      { question: 'brownies', recipe: 'Fudgy Brownies' },
      { question: 'Why do air fryer brownies sink in the middle', recipe: 'Air Fryer Brownies', angle: 'troubleshooting' },
    ] }), known, CONTENT);
    expect(out).toEqual([{ question: 'Why do air fryer brownies sink in the middle?', recipe: 'Air Fryer Brownies', notes: 'Angle: troubleshooting' }]);
    expect(ofSeed('Chewy Oatmeal Cookies', 'cookie')).toBe(true);
    expect(ofSeed('Fudgy Brownies', 'cookies')).toBe(false);
  });
});
