import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, closeDatabase, get, openDatabase, run } from '../src/db/index.js';
import { addPastedKeywords, getSite, upsertSite } from '../src/db/repos.js';
import {
  addSeed,
  autoKeywordsRound,
  boardSeed,
  googleKnowsTitle,
  listSeeds,
  pinterestKnowsTitle,
  readSplinterAnswer,
  waitingKeywords,
  type AutoKeywordsDeps,
} from '../src/research/auto-keywords.js';
import { DishIndex } from '../src/core/similar-title.js';
import { acceptBoardPlan, listBoardPlans, rejectBoardPlan } from '../src/research/board-plan.js';
import { setLogLevel } from '../src/lib/logger.js';

const KEY = randomBytes(32);
let site: number;

beforeEach(() => {
  setLogLevel('error');
  openDatabase(':memory:');
  site = upsertSite({ name: 's', domain: 's.com', status: 'active', daily_target: 3, interval_minutes: 60 }, KEY);
  run("UPDATE sites SET auto_keywords_on = 1, auto_research_niche = 'dessert', refill_below = 3, refill_batch = 4 WHERE id = ?", site);
});
afterEach(() => closeDatabase());

/** An AI that answers each batch with `n` new keywords for the seed, numbered on from the last. */
let counter = 0;
/** A different word for each keyword: the same dish in other words would be a repeat. */
const WORDS = 'almond apple apricot banana basil berry butter caramel carrot cashew cherry chili cinnamon citrus clove cocoa coconut coffee cranberry date espresso fig ginger grape hazelnut honey lavender lemon lime mango maple matcha melon mint mocha nutmeg oat orange papaya peach peanut pear pecan pepper pineapple pistachio plum pumpkin raisin raspberry rhubarb rose saffron sesame strawberry tahini toffee vanilla walnut yogurt zucchini'.split(' ');
const word = (i: number) => `${WORDS[i % WORDS.length]}${i >= WORDS.length ? ` ${WORDS[Math.floor(i / WORDS.length) % WORDS.length]}` : ''}`;
const answer = (seed: string, n: number) =>
  JSON.stringify({ keywords: Array.from({ length: n }, () => {
    const w = word(counter++);
    return { keyword: `${w} ${seed}`, reader: `reader ${w}`, angle: `angle ${w}` };
  }) });

const deps = (over: Partial<AutoKeywordsDeps> = {}): AutoKeywordsDeps & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    splinter: async (v) => {
      asked.push(String(v.seed));
      return answer(String(v.seed), Number(v.count));
    },
    research: async (seed) => [`${seed} plain one`, `${seed} plain two`],
    nicheTopics: async () => ['brownies', 'cookies', 'cheesecake'],
    boards: async () => ['Easy Brownie Recipes', 'Pie Recipes'],
    googleKnows: async () => true,
    notify: async () => undefined,
    ...over,
  };
};

const round = (d: AutoKeywordsDeps, now = new Date('2026-12-12T10:00:00Z'), force = false) => autoKeywordsRound(getSite(site)!, d, now, force);

describe('auto keywords: a new site', () => {
  it('proposes its first seeds for 48 hours and moves nothing until they are accepted', async () => {
    const d = deps();
    const r = await round(d);
    expect(r.proposed).toEqual(['brownies', 'cookies', 'cheesecake', 'brownie', 'pie']);
    const seeds = listSeeds(site);
    expect(seeds.every((s) => s.status === 'pending')).toBe(true);
    expect(seeds[0]!.approve_by).toBe('2026-12-14T10:00:00.000Z');
    // One batch for the first proposal, so the owner sees what it brings.
    expect(d.asked).toEqual(['brownies']);
    expect(waitingKeywords(site)).toBe(0);

    // 47 hours later: still waiting.
    await round(d, new Date('2026-12-14T09:00:00Z'));
    expect(waitingKeywords(site)).toBe(0);
    // Past 48 hours: accepted, and Keywords are refilled from the reserve.
    const later = await round(d, new Date('2026-12-14T11:00:00Z'));
    expect(later.approved).toBe(5);
    expect(waitingKeywords(site)).toBe(4);
  });
});

describe('auto keywords: refill', () => {
  beforeEach(() => {
    addPastedKeywords(['Lemon Bars'], 'lemon', [site]); // a site with keywords is not new
  });

  it('takes the board map first, then your keyword groups, then the niche', async () => {
    run(`INSERT INTO channel_profiles (site_id, platform, position, board_map) VALUES (?, 'pinterest', 1, 'cookie bars = Cookie Bars')`, site);
    const d = deps();
    await round(d);
    expect(d.asked).toEqual(['cookie bars']);
    // The board map's seed grows to its target before the next is started.
    run('UPDATE splinter_seeds SET made = target');
    // A full reserve starts no new seed...
    await round(d);
    expect(listSeeds(site)).toHaveLength(1);
    // ...one running low does.
    run("UPDATE keyword_reserve SET status = 'moved'");
    await round(d);
    expect(listSeeds(site).map((s) => [s.seed, s.source])).toContainEqual(['lemon', 'manual']);
  });

  it('moves keywords with who they are for, in the seed group, when fewer than the limit wait', async () => {
    run(`INSERT INTO channel_profiles (site_id, platform, position, board_map) VALUES (?, 'pinterest', 1, 'brownies = Brownie Board')`, site);
    const d = deps();
    await round(d); // grows "brownies"; 1 waiting < 3 so it refills
    await round(d);
    const moved = all<{ spy_title: string; seed_keyword: string; annotation: string }>(
      "SELECT spy_title, seed_keyword, annotation FROM keywords WHERE seed_keyword = 'brownies'");
    expect(moved.length).toBeGreaterThanOrEqual(4);
    expect(moved[0]!.annotation).toMatch(/^Reader: reader .+\nAngle: angle .+$/);
  });

  it('drops a reserve keyword the site already has instead of adding it twice', async () => {
    const seed = addSeed(site, 'brownies', 'owner')!;
    run("INSERT INTO keyword_reserve (site_id, seed_id, title, seen) VALUES (?, ?, 'Lemon Bars', 1)", site, seed);
    run("UPDATE keyword_sites SET status = 'done'"); // nothing waiting: refill
    await round(deps({ splinter: async () => '{"keywords":[]}' }));
    expect(get<{ status: string }>("SELECT status FROM keyword_reserve WHERE title = 'Lemon Bars'")!.status).toBe('dropped');
  });

  it('closes a seed at its target or after three batches bringing almost nothing', async () => {
    run('UPDATE sites SET splinter_target = 40 WHERE id = ?', site);
    const id = addSeed(site, 'brownies', 'owner', { target: 40 })!;
    const d = deps();
    await round(d);
    await round(d);
    expect(get<{ status: string; made: number }>('SELECT status, made FROM splinter_seeds WHERE id = ?', id)).toEqual({ status: 'done', made: 40 });

    const dry = addSeed(site, 'pudding', 'owner')!;
    const nothing = deps({ splinter: async () => '{"keywords":[]}' });
    for (let i = 0; i < 3; i++) await round(nothing);
    expect(get<{ status: string }>('SELECT status FROM splinter_seeds WHERE id = ?', dry)!.status).toBe('done');
  });

  it('researches a seed plainly when Splinter is off', async () => {
    run('UPDATE sites SET splinter_on = 0 WHERE id = ?', site);
    addSeed(site, 'brownies', 'owner');
    const d = deps();
    await round(d);
    expect(d.asked).toEqual([]);
    expect(all<{ title: string }>('SELECT title FROM keyword_reserve ORDER BY id').map((r) => r.title))
      .toEqual(['Brownies Plain One', 'Brownies Plain Two']);
  });
});

describe('auto keywords: reading the AI', () => {
  it('keeps one dish once, and leaves out round-ups, sentences and pork', () => {
    const known = new DishIndex(['Fudgy Brownies']);
    const { ideas } = readSplinterAnswer(JSON.stringify({ keywords: [
      { keyword: 'fudgy brownies' },
      { keyword: 'air fryer brownies', reader: 'small kitchens', angle: 'no oven' },
      { keyword: 'brownies air fryer' },
      { keyword: '25 best brownie recipes' },
      { keyword: 'bacon brownies' },
      { keyword: 'the very best brownies you will ever make in your life' },
    ] }), known, 'brownies');
    expect(ideas.map((i) => i.title)).toEqual(['Air Fryer Brownies']);
    expect(ideas[0]!.notes).toBe('Reader: small kitchens\nAngle: no oven');
  });

  it('reads a board name as a seed', () => {
    expect(boardSeed('Easy Brownie Recipes')).toBe('brownie');
    expect(boardSeed('Our Favorite Recipes')).toBe('');
  });

  it('asks Google for the keyword, then its start', async () => {
    const said: string[] = [];
    const known = await googleKnowsTitle('Gluten Free Brownies For A Crowd', async (q) => {
      said.push(q);
      return q === 'gluten free brownies for' ? ['gluten free brownies for kids'] : [];
    });
    expect(known).toBe(true);
    expect(said).toEqual(['gluten free brownies for a crowd', 'gluten free brownies for']);
    expect(await googleKnowsTitle('A B C', async () => { throw new Error('down'); })).toBeNull();
  });
});

describe('auto keywords: the page', () => {
  it('shows a new site its proposed seeds with Accept and Reject', async () => {
    const { autoKeywordsPage } = await import('../src/web/views/auto-keywords.js');
    await round(deps());
    const s = getSite(site)!;
    const out = autoKeywordsPage([{
      id: s.id, domain: s.domain, on: true, splinterOn: true, niche: 'dessert', below: 3, batch: 4, target: 300,
      waiting: 0, reserve: { waiting: 30, moved: 0, dropped: 0 }, seeds: listSeeds(site), report: null, boards: [],
      blog: { enabled: true, on: true, below: 5, batch: 10, target: 100, queued: 0, reserve: { waiting: 0, moved: 0, dropped: 0 } },
    }]).value;
    expect(out).toContain('Proposed seeds for this new site:</strong> brownies, cookies');
    expect(out).toContain(`action="/auto-keywords/seed/${listSeeds(site)[0]!.id}/accept"`);
    expect(out).toContain('Accept all');
  });
});

describe('auto keywords: Pinterest', () => {
  beforeEach(() => {
    addPastedKeywords(['Lemon Bars'], 'lemon', [site]);
  });

  it("builds on Pinterest's searches around the seed, asked once, and checks keywords on Pinterest first", async () => {
    addSeed(site, 'brownies', 'owner');
    const offers: string[] = [];
    const vars: Record<string, unknown>[] = [];
    const d = deps({
      pinterestOffer: async (seed) => { offers.push(seed); return ['Brownies For A Crowd', 'bacon brownies', 'cake pops', 'brownies']; },
      pinterestKnows: async (t) => (t.startsWith('A') ? true : t.startsWith('B') ? null : false),
      googleKnows: async (t) => t.startsWith('B'),
      splinter: async (v) => { vars.push(v); return answer(String(v.seed), Number(v.count)); },
    });
    await round(d);
    await round(d);
    expect(offers).toEqual(['brownies']);
    expect(vars[0]!.pinterest).toBe('- brownies for a crowd');
    expect(vars[0]!.language).toBe('English');
    const rows = all<{ title: string; seen: number | null; seen_by: string | null }>('SELECT title, seen, seen_by FROM keyword_reserve');
    expect(rows.find((r) => r.title.startsWith('A'))).toMatchObject({ seen: 1, seen_by: 'Pinterest' });
    expect(rows.find((r) => r.title.startsWith('B'))).toMatchObject({ seen: 1, seen_by: 'Google' });
    expect(rows.find((r) => r.title.startsWith('C'))).toMatchObject({ seen: 0, seen_by: null });
  });

  it('keeps who, what problem and which Pinterest search with each keyword', () => {
    const { ideas } = readSplinterAnswer(JSON.stringify({ keywords: [{
      keyword: 'peach cobbler for diabetics', audience: 'diabetics', problem: 'Sugar spikes.', situation: 'Family dinner.', from: 'sugar free peach cobbler',
    }] }), new DishIndex(), 'peach cobbler');
    expect(ideas[0]!.notes).toBe('Reader: diabetics\nProblem: Sugar spikes.\nSituation: Family dinner.\nPinterest search: sugar free peach cobbler');
  });

  it("reads Pinterest's search bar: one question, null when it says nothing", async () => {
    const asked: string[] = [];
    const ask = async (q: string) => { asked.push(q); return ['peach cobbler for two', 'peach cobbler for diabetics']; };
    expect(await pinterestKnowsTitle('Peach Cobbler For Diabetics', ask)).toBe(true);
    expect(await pinterestKnowsTitle('Peach Cobbler With Granola', ask)).toBe(false);
    expect(asked).toEqual(['peach cobbler for', 'peach cobbler with']);
    expect(await pinterestKnowsTitle('Peach Cobbler Bars', async () => [])).toBeNull();
  });
});

describe('auto keywords: audience boards', () => {
  const seedWith = (n: number) => {
    const id = addSeed(site, 'peach cobbler', 'board_map')!;
    for (let i = 0; i < n; i++) run('INSERT INTO keyword_reserve (site_id, seed_id, title, notes) VALUES (?, ?, ?, ?)', site, id, `Cobbler ${word(i)}`, `Reader: reader ${i}`);
    return id;
  };
  const plan = (titles: string[]) => JSON.stringify({ boards: [
    { name: 'Peach Desserts for Diabetics', audience: 'diabetics', keywords: titles.slice(0, 30) },
    { name: 'Tiny', audience: 'x', keywords: titles.slice(30, 32) },
  ] });

  it('proposes boards once a seed has enough keywords, and an accepted board takes their pins', async () => {
    addPastedKeywords(['Lemon Bars'], 'lemon', [site]);
    run(`INSERT INTO channel_profiles (site_id, platform, position, board_map) VALUES (?, 'pinterest', 1, 'peach cobbler = Cobbler Board')`, site);
    seedWith(60);
    const titles = all<{ title: string }>('SELECT title FROM keyword_reserve ORDER BY id').map((r) => r.title);
    const asked: Record<string, unknown>[] = [];
    const d = deps({ boardAudiences: async (v) => { asked.push(v); return plan(titles); }, splinter: async () => '{"keywords":[]}' });
    const r = await round(d);
    expect(r.boards).toEqual({ seed: 'peach cobbler', proposed: 1 }); // the 2-recipe board is too small
    expect(String(asked[0]!.existing)).toContain('- Cobbler Board');
    const plans = listBoardPlans(site);
    expect(plans.map((p) => [p.name, p.status, p.keywords])).toEqual([['Peach Desserts for Diabetics', 'suggested', 30]]);
    // Not asked again while the proposal waits for the owner.
    await round(d);
    expect(asked).toHaveLength(1);

    // Some keywords moved before the board was accepted: they follow it too.
    run("UPDATE keyword_sites SET status = 'done'");
    await round(d);
    acceptBoardPlan(plans[0]!.id);
    expect(get<{ board_map: string }>('SELECT board_map FROM channel_profiles')!.board_map)
      .toBe('peach cobbler = Cobbler Board\npeach desserts for diabetics = Peach Desserts for Diabetics');
    const groups = all<{ g: string }>(
      `SELECT DISTINCT k.seed_keyword AS g FROM keywords k JOIN keyword_reserve r ON r.keyword_id = k.id WHERE r.plan_id = ?`, plans[0]!.id).map((x) => x.g);
    expect(groups).toEqual(['peach desserts for diabetics']);
  });

  it('leaves a rejected board out, and its recipes in their seed group', async () => {
    addPastedKeywords(['Lemon Bars'], 'lemon', [site]);
    seedWith(60);
    const titles = all<{ title: string }>('SELECT title FROM keyword_reserve ORDER BY id').map((r) => r.title);
    await round(deps({ boardAudiences: async () => plan(titles), splinter: async () => '{"keywords":[]}' }));
    const [p] = listBoardPlans(site);
    rejectBoardPlan(p!.id);
    run("UPDATE keyword_sites SET status = 'done'");
    await round(deps({ boardAudiences: async () => plan(titles), splinter: async () => '{"keywords":[]}' }));
    expect(all<{ g: string }>("SELECT DISTINCT seed_keyword AS g FROM keywords WHERE seed_keyword <> 'lemon'").map((x) => x.g)).toEqual(['peach cobbler']);
  });
});

describe('auto keywords: pace', () => {
  beforeEach(() => {
    addPastedKeywords(['Lemon Bars'], 'lemon', [site]);
  });

  it('waits an hour after a failed grow before asking the model again', async () => {
    const failing = deps({ splinter: async () => { throw new Error('Gemini could not answer'); } });
    const first = await round(failing, new Date('2026-12-12T10:00:00Z'));
    expect(first.error).toMatch(/Gemini/);
    let calls = 0;
    const counting = deps({ splinter: async (v) => { calls++; return answer(String(v.seed), Number(v.count)); } });
    const soon = await round(counting, new Date('2026-12-12T10:30:00Z'));
    expect(calls).toBe(0);
    expect(soon.failedAt).toBe('2026-12-12T10:00:00.000Z');
    await round(counting, new Date('2026-12-12T11:01:00Z'));
    expect(calls).toBe(1);
  });

  it('grows nothing while plenty of keywords already wait, unless asked to', async () => {
    addPastedKeywords(Array.from({ length: 12 }, (_, i) => `${word(i)} cake`), 'cake', [site]); // 13 waiting >= 3 x 3
    const d = deps();
    const r = await round(d);
    expect(d.asked).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/already waiting/);
    await round(d, new Date('2026-12-12T10:10:00Z'), true);
    expect(d.asked.length).toBe(1);
  });
});
