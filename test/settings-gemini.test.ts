import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import formbody from '@fastify/formbody';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, closeDatabase, openDatabase } from '../src/db/index.js';
import { setModelOverride } from '../src/db/repos.js';
import { GEMINI_LAST_ERROR, GEMINI_LAST_OK, GEMINI_MODEL } from '../src/llm/gemini.js';
import { invalidatePromptCache, modelFor, PROMPT_MODELS } from '../src/pipeline/prompts.js';
import {
  accountsNotice,
  GEMINI_STAGES,
  geminiAccount,
  geminiStages,
  geminiState,
  registerGeminiRoutes,
  setGeminiStages,
} from '../src/web/gemini.js';
import { geminiPage } from '../src/web/views/gemini.js';
import { Settings } from '../src/settings.js';
import { setLogLevel } from '../src/lib/logger.js';

const KEY = randomBytes(32);
const BASE = 'http://imagegen.test:8100';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Setup -> Gemini', () => {
  let settings: Settings;
  let calls: { path: string; body?: Record<string, unknown> }[];
  let job: Record<string, unknown>;
  let serviceUp: boolean;
  let browser: { enabled: boolean; running: boolean; accounts: ({ email: string } & Record<string, unknown>)[]; login: { state: string; message: string }; login_running: boolean };

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace(BASE, '');
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (!serviceUp) throw new Error('fetch failed');
    if (path === '/v1/gemini/jobs') return json({ id: 'job-9', status: 'queued', result: null, error: null }, 202);
    if (path === '/v1/gemini/jobs/job-9') return json(job);
    if (path === '/v1/gemini/status') return json({ extension_connected: false, queued: 0, running: 0, last_success_at: null, last_error: null });
    if (path.startsWith('/v1/gemini/browser') || path.startsWith('/v1/gemini/accounts')) {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (path === '/v1/gemini/browser' && 'enabled' in body) browser.enabled = Boolean(body.enabled);
      if (path === '/v1/gemini/accounts/login') browser.accounts.push({ email: String(body.email), state: 'signed_in' });
      return json(browser);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const app = async (): Promise<FastifyInstance> => {
    const a = Fastify();
    await a.register(formbody);
    registerGeminiRoutes(a, {
      settings,
      fetchImpl,
      render: (reply, body) => reply.type('text/html').send(body.value),
      readFlash: () => null,
    });
    return a;
  };

  beforeEach(() => {
    setLogLevel('error');
    openDatabase(':memory:');
    invalidatePromptCache();
    settings = new Settings(KEY);
    settings.set('image_base_url', BASE);
    process.env.IMAGE_API_KEY = 'test-key';
    calls = [];
    serviceUp = true;
    browser = { enabled: false, running: false, accounts: [], login: { state: 'idle', message: '' }, login_running: false };
    job = { id: 'job-9', status: 'running', result: null, error: null };
  });

  afterEach(() => {
    delete process.env.IMAGE_API_KEY;
    invalidatePromptCache();
    closeDatabase();
  });

  it('places every prompt in exactly one step', () => {
    const placed = GEMINI_STAGES.flatMap((s) => s.prompts);
    expect(new Set(placed).size).toBe(placed.length);
    expect([...placed].sort()).toEqual(Object.keys(PROMPT_MODELS).sort());
  });

  it('is off for every step until one is ticked, so nothing changes on its own', () => {
    expect(geminiStages()).toEqual([]);
    expect(modelFor('facebook-post')).toBe(PROMPT_MODELS['facebook-post']!.model);
  });

  it('switches whole steps to Gemini and back, leaving other model choices alone', () => {
    setModelOverride('blog-article', 'gemma4:31b');
    invalidatePromptCache();
    setGeminiStages(['Social posts', 'Reels and collages']);
    expect(geminiStages()).toEqual(['Social posts', 'Reels and collages']);
    expect(modelFor('pin-description')).toBe(GEMINI_MODEL);
    expect(modelFor('reel-plan')).toBe(GEMINI_MODEL);
    expect(modelFor('blog-article')).toBe('gemma4:31b');

    setGeminiStages(['Reels and collages']);
    expect(geminiStages()).toEqual(['Reels and collages']);
    expect(modelFor('pin-description')).toBe(PROMPT_MODELS['pin-description']!.model);
    expect(modelFor('blog-article')).toBe('gemma4:31b');
  });

  it('saves the ticked steps from the form and ignores made-up ones', async () => {
    const res = await (await app()).inject({ method: 'POST', url: '/settings/gemini/steps', payload: 'stage=Social+posts&stage=Nonsense', headers: FORM });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toMatch(/^\/settings\/gemini\?ok=/);
    expect(geminiStages()).toEqual(['Social posts']);
    const off = await (await app()).inject({ method: 'POST', url: '/settings/gemini/steps', payload: '', headers: FORM });
    expect(decodeURIComponent(off.headers.location as string)).toMatch(/AI keys write every step/);
    expect(geminiStages()).toEqual([]);
  });

  it("asks as whichever account the browser is on (one Google account per Chrome profile here)", () => {
    expect(geminiAccount()).toBe('');
  });

  it('says plainly how Gemini is doing', async () => {
    expect((await geminiState(settings, fetchImpl)).label).toBe('Not tried yet');

    settings.set(GEMINI_LAST_OK, '2026-11-02T08:00:00.000Z');
    expect(await geminiState(settings, fetchImpl)).toMatchObject({ kind: 'ok', label: 'Working' });

    settings.set(GEMINI_LAST_ERROR, '2026-11-02T09:00:00.000Z NOT_SIGNED_IN: no account');
    const out = await geminiState(settings, fetchImpl);
    expect(out).toMatchObject({ kind: 'bad', label: 'Sign-in needed' });
    expect(out.detail).toMatch(/Browser page/);

    serviceUp = false;
    expect(await geminiState(settings, fetchImpl)).toMatchObject({ kind: 'bad', label: 'Not answering' });
  });

  it('draws the steps as ticks and a box to try it', async () => {
    const out = geminiPage({ kind: 'idle', label: 'Not tried yet', detail: 'Send a test message below.' }, GEMINI_STAGES, ['Social posts']).value;
    expect(out).toMatch(/name="stage" value="Social posts" checked/);
    expect(out).toMatch(/name="stage" value="Reels and collages" >/);
    expect(out).toContain('action="/settings/gemini/steps"');
    expect(out).toContain('id="gm-form"');

    const page = await (await app()).inject({ url: '/settings/gemini' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Choose which steps Gemini writes');
  });

  it('sends a test message and hands back the reply, pictures as data only', async () => {
    const a = await app();
    const sent = await a.inject({ method: 'POST', url: '/settings/gemini/ask', payload: { prompt: 'Hi', files: [{ name: 'a.png', mime: 'image/png', base64: 'AAAA' }, { bad: 1 }] } });
    expect(sent.json()).toEqual({ id: 'job-9' });
    expect(calls.find((c) => c.path === '/v1/gemini/jobs')!.body).toMatchObject({
      prompt: 'Hi', temporary: true, images: true, files: [{ name: 'a.png', mime: 'image/png', base64: 'AAAA' }],
    });

    expect((await a.inject({ url: '/settings/gemini/ask/job-9' })).json()).toEqual({ status: 'running' });

    job = {
      id: 'job-9', status: 'done', error: null,
      result: { conversation_id: null, text: 'Hello', markdown: 'Hello', code_blocks: [{ language: 'python', code: 'print(1)' }], links: [], images: [{ url: 'blob:x', alt: 'cake', mime: 'image/png', data_base64: 'iVBO' }, { url: 'blob:y', alt: 'no data' }] },
    };
    const done = (await a.inject({ url: '/settings/gemini/ask/job-9' })).json();
    expect(done).toEqual({ status: 'done', reply: { text: 'Hello', markdown: 'Hello', code_blocks: [{ language: 'python', code: 'print(1)' }], images: [{ alt: 'cake', mime: 'image/png', data_base64: 'iVBO' }] } });
    expect(settings.get(GEMINI_LAST_OK)).not.toBe('');
  });

  it('explains a failure in plain words and remembers it', async () => {
    job = { id: 'job-9', status: 'failed', result: null, error: 'NOT_SIGNED_IN: Gemini is open but no Google account is signed in.' };
    const out = (await (await app()).inject({ url: '/settings/gemini/ask/job-9' })).json();
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/Open the Browser page/);
    expect(settings.get(GEMINI_LAST_ERROR)).toMatch(/NOT_SIGNED_IN/);
  });

  it("switches Gemini's own browser on and signs an account in, without keeping the password", async () => {
    const a = await app();
    const off = await a.inject({ url: '/settings/gemini' });
    expect(off.body).toContain("Gemini's own browser");
    expect(off.body).toContain('Switch on');

    const on = await a.inject({ method: 'POST', url: '/settings/gemini/browser', payload: 'enabled=1', headers: FORM });
    expect(on.statusCode).toBe(303);
    expect(browser.enabled).toBe(true);

    const signed = await a.inject({ method: 'POST', url: '/settings/gemini/accounts/login', payload: 'email=w%40gmail.com&password=Pw-7f3k2Zq', headers: FORM });
    expect(signed.statusCode).toBe(303);
    expect(calls.find((c) => c.path === '/v1/gemini/accounts/login')!.body).toEqual({ email: 'w@gmail.com', password: 'Pw-7f3k2Zq' });
    expect(JSON.stringify(all('SELECT * FROM settings'))).not.toContain('Pw-7f3k2Zq');

    const page = await a.inject({ url: '/settings/gemini' });
    expect(page.body).toContain('w@gmail.com');
    expect(page.body).toContain('Sign in to Google from here');
  });

  it('shows what each account is, and checks or switches to one', async () => {
    const a = await app();
    browser.enabled = true;
    browser.accounts = [
      { email: 'one@gmail.com', status: 'limit', in_use: false, limit_until: '2026-12-18T11:43:00Z', checked_at: '2026-12-18T10:00:00Z', answers_today: 9 },
      { email: 'two@gmail.com', status: 'ready', in_use: true, checked_at: '2026-12-18T10:00:00Z', answers_today: 4 },
      { email: 'three@gmail.com', status: 'signed_out', checked_at: '2026-12-18T10:00:00Z' },
      { email: 'old@gmail.com', state: 'used again' },
    ];
    const body = (await a.inject({ url: '/settings/gemini' })).body;
    expect(body).toContain('limit reached');
    expect(body).toMatch(/back Fri,? \d\d:43/);
    expect(body).toContain('signed out');
    expect(body).toContain('not checked yet');
    expect(body.match(/>in use</g)).toHaveLength(1);
    expect(body).toContain('data-gm-signin="three@gmail.com"');
    expect(body.match(/>Use now</g)).toHaveLength(2); // not the one in use, not the signed-out one

    await a.inject({ method: 'POST', url: '/settings/gemini/accounts/use', payload: 'email=one%40gmail.com', headers: FORM });
    await a.inject({ method: 'POST', url: '/settings/gemini/accounts/check', payload: '', headers: FORM });
    expect(calls.find((c) => c.path === '/v1/gemini/accounts/use')!.body).toEqual({ email: 'one@gmail.com' });
    expect(calls.find((c) => c.path === '/v1/gemini/accounts/check')!.body).toEqual({ email: '' });
  });

  it('tells Home when an account is signed out or none can write', () => {
    const at = (...statuses: string[]) => accountsNotice({
      ...browser, enabled: true, accounts: statuses.map((status, i) => ({ email: `${i}@gmail.com`, status })),
    } as never);
    expect(at('ready', 'limit')).toBeNull();
    expect(at('ready', 'unknown')).toBeNull();
    expect(at('ready', 'signed_out')).toContain('1@gmail.com is signed out');
    expect(at('limit', 'limit')).toContain('every signed-in account has reached its limit');
    expect(at('signed_out')).toContain('no signed-in account');
    expect(accountsNotice(null)).toBeNull();
  });

  it('refuses an empty message and says when the image service is down', async () => {
    const a = await app();
    expect((await a.inject({ method: 'POST', url: '/settings/gemini/ask', payload: { prompt: ' ' } })).statusCode).toBe(400);
    serviceUp = false;
    const down = await a.inject({ method: 'POST', url: '/settings/gemini/ask', payload: { prompt: 'Hi' } });
    expect(down.statusCode).toBe(502);
    expect(down.json().error).toMatch(/image service/);
  });
});
