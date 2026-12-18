// Gemini Chat service worker.
//
// Long-polls the agent beside it for a prompt, runs it in a Gemini window of its own through the
// content script, and posts the reply back. One prompt at a time; a heartbeat every few seconds
// tells the agent the prompt is still being worked on, so a hand-off lost in transit is put back
// in the queue instead of waiting out its whole timeout.
//
// The window is a popup created straight at the Gemini address, never a blank tab: Flow Kit
// takes over blank tabs on startup and opens its own tabs in the first *normal* window, so a
// popup keeps the two extensions out of each other's way. Chrome here runs with background
// throttling off, so the window works whether or not it is in front.
const AGENT = 'http://127.0.0.1:8100/ext/gemini';
// Which Chrome this is: Gemini's own (started with --lang=en-GB) or Flow's.
// The agent hands prompts to one of them; see agent/gemini_browser.py.
const BROWSER = /^en-GB$/i.test(self.navigator?.language || '') ? 'gemini' : 'flow';
const APP = 'https://gemini.google.com/app';

const ports = new Map(); // tabId -> content-script port
let polling = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'gemini-chat' || !port.sender?.tab) return;
  const tabId = port.sender.tab.id;
  ports.set(tabId, port);
  port.onDisconnect.addListener(() => {
    if (ports.get(tabId) === port) ports.delete(tabId);
  });
});

// ── the Gemini window ────────────────────────────────────────────────────────
async function geminiTab() {
  const { tabId } = await chrome.storage.session.get('tabId');
  if (tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) return tab;
  }
  // Gemini's own browser has nothing else in it: its one window is used, so a
  // sign-in typed on the display lands where the page is.
  if (BROWSER === 'gemini') {
    const [first] = await chrome.tabs.query({ windowType: 'normal' });
    if (first) {
      await chrome.tabs.update(first.id, { url: APP });
      await chrome.storage.session.set({ tabId: first.id });
      return chrome.tabs.get(first.id);
    }
  }
  const win = await chrome.windows.create({ url: APP, type: 'popup', focused: false, left: 0, top: 0, width: 1280, height: 720 });
  const tab = win.tabs[0];
  await chrome.storage.session.set({ tabId: tab.id });
  return tab;
}

// The page is ready when its content script connects: Gemini can go on loading for minutes behind a
// chat that is already there to use (khalil, 2026-12-18). `complete` is for pages without the script,
// such as Google's sign-in.
function loaded(tabId, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const connected = setInterval(() => { if (ports.get(tabId)) finish(); }, 250);
    const timer = setTimeout(() => {
      clearInterval(connected);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      reject(new Error('NO_PROMPT_BOX: the Gemini page did not finish loading'));
    }, timeoutMs);
    function onUpdate(id, info) {
      if (id === tabId && info.status === 'complete') finish();
    }
    function finish() {
      clearInterval(connected);
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(onUpdate);
  });
}

// Every prompt reloads the page: at the chat it is to carry on (its earlier messages give the
// answer its context), or at a new chat, so it never lands in whatever chat was open last.
async function openFresh(account, conversationId) {
  const base = /^[A-Za-z0-9_-]+$/.test(conversationId || '') ? `${APP}/${conversationId}` : APP;
  // hl=en: Gemini follows the account's language otherwise, and the page's buttons are found by
  // their English names (a French account showed "Envoyer le message" and nothing was sent).
  const params = new URLSearchParams({ hl: 'en' });
  if (account) params.set('authuser', account);
  const url = `${base}?${params}`;
  const tab = await geminiTab();
  // Minimized (from the Browser page, say), the page is hidden and may not
  // draw the reply as it streams in: every prompt then failed with HIDDEN.
  // Put the window back without taking the focus from Flow's.
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (win && win.state !== 'normal') {
    await chrome.windows.update(tab.windowId, { state: 'normal' }).catch(() => {});
  }
  ports.delete(tab.id);
  const done = loaded(tab.id);
  await chrome.tabs.update(tab.id, { url });
  await done;
  const now = await chrome.tabs.get(tab.id);
  // An account that is not signed in is sent to Google's sign-in page instead.
  if (!(now.url || '').startsWith('https://gemini.google.com/')) {
    throw new Error(`NOT_SIGNED_IN: Google asked to sign in${account ? ` ${account}` : ''}. Sign in on the Browser page.`);
  }
  for (let i = 0; i < 80 && !ports.get(tab.id); i++) await sleep(250);
  const port = ports.get(tab.id);
  if (!port) throw new Error('NO_PROMPT_BOX: the Gemini page did not load the extension');
  return port;
}

// ── several Google accounts, one after another ───────────────────────────────
// Each signed-in Google account has its own free Gemini allowance. When the one
// in use shows "Limit reached · Resets at 10:44", the prompt goes to the next
// account signed in to this browser (?authuser=1, 2, ...), and the spent one is
// left alone until its reset. Which comes first is chosen in Setup -> Gemini.
const MAX_ACCOUNTS = 6;

/** When a limit lifts, from "Resets at 10:44" (this browser's clock); three hours when unsaid. */
function resetsAt(message) {
  const m = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(message || '');
  if (!m) return Date.now() + 3 * 3600_000;
  let h = Number(m[1]);
  const half = (m[3] || '').toLowerCase();
  if (half === 'pm' && h < 12) h += 12;
  if (half === 'am' && h === 12) h = 0;
  const at = new Date();
  at.setHours(h, Number(m[2]), 0, 0);
  if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
  return at.getTime() + 60_000;
}

// Which Google accounts this browser holds, and the ?authuser= number of each. Read off Google's own
// account list: the numbers move when an account is signed out, the addresses do not.
const CHOOSER_URL = 'https://accounts.google.com/AccountChooser?hl=en&continue=' + encodeURIComponent(`${APP}?hl=en`);

async function savedAccounts() {
  const { geminiAccountList = [] } = await chrome.storage.local.get('geminiAccountList');
  return Array.isArray(geminiAccountList) ? geminiAccountList : [];
}

async function readAccounts() {
  const tab = await geminiTab();
  ports.delete(tab.id);
  const done = loaded(tab.id, 30_000).catch(() => {});
  await chrome.tabs.update(tab.id, { url: CHOOSER_URL });
  await done;
  let rows = [];
  for (let i = 0; i < 20 && !rows.length; i++) {
    const [found] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        if (location.hostname !== 'accounts.google.com') return [];
        return [...document.querySelectorAll('[data-identifier]')].map((r) => {
          const box = r.closest('li') || r;
          const numbered = r.closest('[data-authuser]') || r.querySelector('[data-authuser]') || box.querySelector('[data-authuser]');
          const user = numbered ? numbered.getAttribute('data-authuser') : '';
          return {
            email: (r.getAttribute('data-identifier') || '').trim().toLowerCase(),
            user,
            // Said in words only: the number is -1 on signed-in accounts too (khalil, 2026-12-18).
            out: /signed out|d[ée]connect/i.test(box.innerText || ''),
          };
        }).filter((r) => r.email.includes('@'));
      },
    }).catch(() => []);
    rows = found?.result || [];
    if (!rows.length) await sleep(500);
  }
  let next = 0;
  let list = [];
  for (const r of rows) {
    if (list.some((a) => a.email === r.email)) continue;
    const user = r.out ? null : /^\d+$/.test(r.user) ? Number(r.user) : next;
    if (user !== null) next = user + 1;
    list.push({ email: r.email, user, signed_in: !r.out });
  }
  if (!list.length) list = await accountsByPage();
  await chrome.storage.local.set({ geminiAccountList: list });
  return list;
}

// Google showed no list (a single account can skip it): each number is opened in Gemini instead,
// until one asks for a sign-in or an address comes round again.
async function accountsByPage() {
  const list = [];
  for (let user = 0; user < MAX_ACCOUNTS; user++) {
    let seen;
    try {
      seen = await lookAt(user);
    } catch {
      break;
    }
    if (!seen.email || list.some((a) => a.email === seen.email)) break;
    list.push({ email: seen.email, user, signed_in: true });
  }
  return list;
}

async function lookAt(user) {
  const port = await openFresh(String(user), '');
  const id = `look-${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('NO_PROMPT_BOX: the Gemini page did not answer')), 45_000);
    const onGone = () => finish(new Error('NO_PROMPT_BOX: the Gemini page closed or reloaded'));
    const onMessage = (msg) => {
      if (msg.id === id) finish(msg.ok ? null : new Error(msg.error), msg.result);
    };
    function finish(err, result) {
      clearTimeout(timer);
      port.onMessage.removeListener(onMessage);
      port.onDisconnect.removeListener(onGone);
      if (err) reject(err);
      else resolve(result);
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onGone);
    port.postMessage({ cmd: 'look', id });
  });
}

/** Setup -> Gemini's Check: the account is opened, nothing is asked. */
async function checkAccount(email) {
  const slot = (await savedAccounts()).find((a) => a.email === email && a.signed_in);
  if (!slot) return { email, state: 'signed_out' };
  try {
    const seen = await lookAt(slot.user);
    if (seen.email && seen.email !== email) return { email, error: `Google opened ${seen.email} instead` };
    return seen.limit ? { email, state: 'limit', until: resetsAt(seen.limit), hard: false } : { email, state: 'ready' };
  } catch (e) {
    const msg = e.message || String(e);
    return msg.startsWith('NOT_SIGNED_IN') ? { email, state: 'signed_out' } : { email, error: msg };
  }
}

// The accounts in the order the platform gives them (the one chosen in Setup first), each by its
// address. `trail` collects what each turned out to be, for the table in Setup -> Gemini.
async function run(job, trail) {
  // A prompt for a named account goes to it alone.
  if (job.payload.account) return runAs(job, job.payload.account);
  if (BROWSER !== 'gemini') return runByNumber(job);
  let list = await savedAccounts();
  let fresh = false;
  const reread = async () => {
    fresh = true;
    list = await readAccounts();
    for (const a of list) if (!a.signed_in) trail.push({ email: a.email, state: 'signed_out' });
  };
  if (!list.some((a) => a.signed_in)) await reread();
  if (!list.some((a) => a.signed_in)) return runByNumber(job);

  const excluded = (job.payload.excluded || []).map((e) => e.toLowerCase());
  const limited = { ...(job.payload.limited || {}) };
  const wanted = (job.payload.accounts || []).map((e) => e.toLowerCase());
  const queue = [...new Set([...wanted, ...list.filter((a) => a.signed_in).map((a) => a.email)])];
  let last = null;
  for (const email of queue) {
    if (excluded.includes(email) || (limited[email] || 0) > Date.now()) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      let slot = list.find((a) => a.email === email && a.signed_in);
      if (!slot && !fresh) {
        await reread();
        slot = list.find((a) => a.email === email && a.signed_in);
      }
      if (!slot) {
        trail.push({ email, state: 'signed_out' });
        break;
      }
      try {
        const result = await runAs({ ...job, payload: { ...job.payload, account: email } }, String(slot.user));
        trail.push(result.limit
          ? { email, state: 'limit', until: resetsAt(result.limit), hard: false, answered: true }
          : { email, state: 'ready', answered: true });
        return { ...result, account: result.account || email };
      } catch (e) {
        const msg = e.message || String(e);
        if (msg.startsWith('LIMIT')) {
          limited[email] = resetsAt(msg);
          trail.push({ email, state: 'limit', until: limited[email], hard: true });
          last = e;
          break;
        }
        if (!/^(NOT_SIGNED_IN|WRONG_ACCOUNT)/.test(msg)) throw e;
        last = e;
        if (fresh) {
          if (msg.startsWith('NOT_SIGNED_IN')) trail.push({ email, state: 'signed_out' });
          break;
        }
        await reread(); // the numbers moved: looked up again, and this account tried once more
      }
    }
  }
  const next = Object.values(limited).filter((t) => t > Date.now()).sort((a, b) => a - b)[0];
  if (next) {
    throw new Error(`LIMIT: every Google account's Gemini limit is reached; the first comes back at ${new Date(next).toTimeString().slice(0, 5)}. Sign another account in on Setup -> Gemini for more.`);
  }
  throw last || new Error('NOT_SIGNED_IN: no Google account in Setup -> Gemini is signed in. Sign one in there.');
}

// Without a list of accounts (Flow's browser, or a Google page that cannot be read): by number.
async function runByNumber(job) {
  const { geminiLimits: limits = {} } = await chrome.storage.local.get('geminiLimits');
  for (const [k, until] of Object.entries(limits)) if (until <= Date.now()) delete limits[k];
  const seen = new Set();
  let last = null;
  for (let user = 0; user < MAX_ACCOUNTS; user++) {
    if (limits[user]) continue;
    try {
      return await runAs(job, String(user));
    } catch (e) {
      const msg = e.message || String(e);
      // Past the last signed-in account Google asks for a sign-in, or quietly
      // opens the first account again: either way the list ends here. Never
      // remembered: an account signed in later must be found.
      const email = (/ as (\S+@\S+)$/.exec(msg) || [])[1] || '';
      if ((user > 0 && msg.startsWith('NOT_SIGNED_IN')) || (email && seen.has(email))) break;
      if (email) seen.add(email);
      if (msg.startsWith('NOT_ALLOWED')) continue;
      if (!msg.startsWith('LIMIT')) throw e;
      limits[user] = resetsAt(msg);
      await chrome.storage.local.set({ geminiLimits: limits });
      last = e;
    }
  }
  const next = Object.values(limits).sort((a, b) => a - b)[0];
  if (!Object.keys(limits).length && !last) {
    throw new Error("NOT_SIGNED_IN: every Google account signed in to Gemini's browser was removed in Setup -> Gemini. Sign another one in there.");
  }
  throw new Error(`LIMIT: every Google account's Gemini limit is reached${next ? `; the first comes back at ${new Date(next).toTimeString().slice(0, 5)}` : ''}. Add another account in the Gemini window on the Browser page for more.${last ? ` (${last.message})` : ''}`);
}

async function runAs(job, account) {
  const first = await runOnce(job, account, job.payload.conversationId || '');
  if (!first.reopen) return first.result;
  // The reply hung on the page: the chat is opened again and the prompt run
  // there once more, where an answer Gemini made meanwhile is taken as it is.
  const again = { ...job, payload: { ...job.payload, conversationId: first.reopen, reopened: true, timeoutMs: first.timeoutMs } };
  const second = await runOnce(again, account, first.reopen);
  if (second.reopen) throw new Error('TIMEOUT: Gemini hung on its reply twice');
  return second.result;
}

async function runOnce(job, account, conversationId) {
  const port = await openFresh(account, conversationId);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('TIMEOUT: the Gemini page stopped answering')), (job.payload.timeoutMs || 240_000) + 30_000);
    function finish(err, result) {
      clearTimeout(timer);
      port.onMessage.removeListener(onMessage);
      port.onDisconnect.removeListener(onGone);
      if (err) reject(err);
      else resolve(result);
    }
    function onMessage(msg) {
      if (msg.id !== job.id) return;
      if (msg.reopen) finish(null, { reopen: msg.reopen, timeoutMs: msg.timeoutMs });
      else if (msg.ok) finish(null, { result: msg.result });
      else finish(new Error(msg.error));
    }
    function onGone() {
      finish(new Error('NO_PROMPT_BOX: the Gemini page closed or reloaded during the prompt'));
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onGone);
    port.postMessage({ cmd: 'run', job });
  });
}

// ── signing a Google account in (Gemini's own browser) ───────────────────────
// The agent drives it (agent/gemini_browser.py): this opens Google's page in the
// Gemini window, says which step it shows and puts the cursor in a field. The
// typing is real keystrokes on the display, done by the agent: Google's page
// tells a script filling a field from a person typing. AddSession signs one
// more account in beside those already there, so each gets its own ?authuser=.
const ADD_ACCOUNT_URL = 'https://accounts.google.com/AddSession?hl=en&continue=' + encodeURIComponent(`${APP}?hl=en`);

async function signInStep({ action, selector = '', email = '' } = {}) {
  const tab = await geminiTab();
  if (action === 'accounts') return { accounts: await readAccounts() };
  if (action === 'look') return checkAccount(email.toLowerCase());
  if (action === 'open') {
    ports.delete(tab.id);
    await chrome.tabs.update(tab.id, { url: ADD_ACCOUNT_URL, active: true });
    return { ok: true };
  }
  const now = await chrome.tabs.get(tab.id);
  const url = now.url || now.pendingUrl || '';
  if (url.startsWith('https://gemini.google.com/')) {
    await chrome.storage.local.remove('geminiAccountList'); // one more account: read anew
    return { step: 'done', url };
  }
  if (/^https:\/\/myaccount\.google\.com\//.test(url)) {
    await chrome.storage.local.remove('geminiAccountList');
    await chrome.tabs.update(tab.id, { url: `${APP}?hl=en` });
    return { step: 'done', url };
  }
  if (!url.startsWith('https://accounts.google.com/')) return { step: 'unknown', url };
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [action, selector, email],
    func: (act, sel, mail) => {
      const visible = (el) => {
        if (!el || el.disabled || el.getAttribute('aria-hidden') === 'true' || el.name === 'hiddenPassword') return false;
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 2 && r.height > 2 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      const q = (s) => [...document.querySelectorAll(s)].find(visible) || null;
      if (act === 'focus') {
        const el = q(sel);
        if (!el) return { ok: false };
        el.focus();
        el.select && el.select();
        return { ok: true };
      }
      if (act === 'choose') {
        const rows = [...document.querySelectorAll('[data-identifier]')];
        const mine = rows.find((r) => (r.getAttribute('data-identifier') || '').toLowerCase() === mail.toLowerCase());
        const other = [...document.querySelectorAll('li, div[role="link"]')]
          .find((el) => /use another account|utiliser un autre compte/i.test(el.textContent || ''));
        (mine || other)?.click();
        return { ok: !!(mine || other) };
      }
      const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
      const error = [...document.querySelectorAll('[aria-live="assertive"], [aria-live="polite"]')]
        .map((e) => (e.innerText || '').trim()).filter(Boolean).join(' ').slice(0, 200);
      let step = 'unknown';
      if (/browser or app may not be secure|couldn.t sign you in/i.test(text)) step = 'blocked';
      else if (q('input[name="ca"], #captchaimg')) step = 'captcha';
      else if (q('input[type="email"], #identifierId, input[name="identifier"]')) step = 'email';
      else if (q('input[type="password"], input[name="Passwd"]')) step = 'password';
      else if (q('input[name="totpPin"], #totpPin, input[name="idvPin"], #idvPin, input[name="Pin"], input[type="tel"]')) step = 'code';
      else if (/check your phone|google sent a notification|tap yes|open the gmail app/i.test(text)) step = 'phone';
      else if (document.querySelector('[data-identifier]')) step = 'chooser';
      else if (/verify it.s you|choose how you want to sign in|try another way/i.test(text)) step = 'verify';
      return { step, url: location.href, error, text: text.slice(0, 300) };
    },
  });
  return injected?.result || { step: 'unknown' };
}

// ── talking to the agent ─────────────────────────────────────────────────────
const post = (path, body) =>
  fetch(`${AGENT}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function report(id, body) {
  for (let i = 0; i < 3; i++) {
    try {
      if ((await post('/result', { id, ...body })).ok) return;
    } catch { /* the agent is restarting */ }
    await sleep(1000);
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      let job = null;
      try {
        const r = await fetch(`${AGENT}/poll?browser=${BROWSER}`);
        if (r.status === 200) {
          const body = await r.json();
          if (body.command) {
            const result = await signInStep(body.command).catch((e) => ({ error: String(e?.message || e) }));
            await post('/command', { id: body.command.id, result }).catch(() => {});
            continue;
          }
          job = body.job;
        }
      } catch {
        await sleep(3000); // the agent is not up yet
        continue;
      }
      if (!job) continue;
      const beat = setInterval(() => post('/beat', { id: job.id }).catch(() => {}), 5_000);
      const trail = [];
      try {
        const result = await run(job, trail);
        await report(job.id, { ok: true, result, accounts: trail });
      } catch (e) {
        await report(job.id, { ok: false, error: e.message || String(e), accounts: trail });
      } finally {
        clearInterval(beat);
      }
    }
  } finally {
    polling = false;
  }
}

// A service worker is stopped when idle; the alarm brings the loop back.
chrome.alarms.create('gemini-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'gemini-keepalive') pollLoop(); });
chrome.runtime.onStartup.addListener(pollLoop);
chrome.runtime.onInstalled.addListener(pollLoop);
pollLoop();
