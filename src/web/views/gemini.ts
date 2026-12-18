import { html, raw, timeAgo, type Html } from './layout.js';
import type { GeminiAccountRow, GeminiBrowserState } from '../../integrations/gemini.js';

/** Setup -> Gemini. The logic and routes are in src/web/gemini.ts. */

interface StateView {
  kind: 'ok' | 'bad' | 'idle';
  label: string;
  detail: string;
}

interface StageView {
  title: string;
  about: string;
}

const CSS = `
.gm-steps { display: grid; gap: 8px; margin: 4px 0 14px; }
.gm-step { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; align-items: baseline; padding: 10px 12px; border: 1px solid rgba(127,127,127,.3); border-radius: 10px; cursor: pointer; }
.gm-step:has(input:checked) { border-color: currentColor; }
.gm-step input { grid-row: span 2; }
.gm-step span { opacity: .7; font-size: 13px; }
.gm-try textarea { width: 100%; min-height: 96px; }
.gm-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 10px; }
.gm-reply { margin-top: 16px; padding: 14px 16px; border: 1px solid rgba(127,127,127,.3); border-radius: 10px; }
.gm-reply.bad { border-color: #dc2626; }
.gm-text { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font: inherit; }
.gm-code { margin: 12px 0 0; padding: 10px 12px; border-radius: 8px; border: 1px solid rgba(127,127,127,.3); overflow-x: auto; font: 13px/1.5 ui-monospace, monospace; white-space: pre; }
.gm-pics { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
.gm-pics img { max-width: 260px; max-height: 260px; border-radius: 8px; }
.gm-acts { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
.gm-acts form { margin: 0; }
.gm-actions { display: flex; gap: 8px; margin-top: 12px; }
`;

export function geminiPage(state: StateView, stages: StageView[], onStages: string[], browser: GeminiBrowserState | null = null, timezone = 'UTC'): Html {
  const badge = state.kind === 'ok' ? 'ok' : state.kind === 'bad' ? 'error' : 'muted';
  return html`<style>${raw(CSS)}</style>
    <h1>Gemini <span class="badge ${badge}">${state.label}</span></h1>
    <p class="subtitle">
      Gemini runs in the image service's browser, beside Google Flow, signed in with the Google
      account that browser is on. There is nothing to install or connect. Ticked steps are written
      by Gemini; if it cannot answer (signed out, daily limit reached, not JSON), the step is written
      by your AI keys instead, so nothing stops.
    </p>

    <div class="card">
      <p><b>Status:</b> ${state.detail}</p>
      <p><b>Steps using Gemini:</b> ${onStages.length ? onStages.join(', ') : 'None yet. Your AI keys write everything.'}</p>
    </div>

    <div class="card">
      <h2>Choose which steps Gemini writes</h2>
      <form method="post" action="/settings/gemini/steps">
        <div class="gm-steps">${stages.map(
          (s) => html`<label class="gm-step"><input type="checkbox" name="stage" value="${s.title}" ${raw(onStages.includes(s.title) ? 'checked' : '')}><b>${s.title}</b><span>${s.about}</span></label>`,
        )}</div>
        <p class="small muted">Gemini's daily limits are low for automatic use, and it answers one prompt at a time:
          start with one light step, such as Social posts. A single prompt can also be pointed at
          <span class="mono">gemini</span> on the Prompts page.</p>
        <button class="primary" type="submit">Save</button>
      </form>
    </div>

    ${browserCard(browser, timezone)}

    <div class="card gm-try">
      <h2>Try Gemini</h2>
      <form id="gm-form">
        <label for="gm-prompt" class="small muted">Ask anything. Links in your message are read too, and you can attach pictures, PDFs or other files.</label>
        <textarea id="gm-prompt" name="prompt" placeholder="For example: write three short Pinterest titles for a lemon cake recipe"></textarea>
        <div class="gm-row">
          <input type="file" id="gm-files" multiple>
          <button class="primary" type="submit" id="gm-send">Send</button>
          <span class="small muted" id="gm-wait" role="status"></span>
        </div>
      </form>
      <div class="gm-reply" id="gm-reply" hidden></div>
    </div>
    ${raw(TRY_SCRIPT)}`;
}

const STATUS: Record<NonNullable<GeminiAccountRow['status']>, { badge: string; label: string }> = {
  ready: { badge: 'ok', label: 'ready' },
  limit: { badge: 'warn', label: 'limit reached' },
  signed_out: { badge: 'error', label: 'signed out' },
  failed: { badge: 'error', label: 'sign-in failed' },
  unknown: { badge: 'muted', label: 'not checked yet' },
};

const clock = (iso: string, timezone: string): string => {
  const at = new Date(iso);
  try {
    return at.toLocaleString('en-GB', { timeZone: timezone || 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return `${at.toISOString().slice(11, 16)} UTC`;
  }
};

/** One account: what it is now, whether it writes, and what can be done about it. */
function accountRow(a: GeminiAccountRow, i: number, b: GeminiBrowserState, timezone: string): Html {
  const status = a.status ?? (a.state === 'failed' ? 'failed' : 'unknown');
  const shown = STATUS[status] ?? STATUS.unknown;
  const busy = Boolean(b.check?.running) || b.login_running;
  const act = (action: string, label: string, title: string, off = false) => html`<form method="post" action="/settings/gemini/accounts/${action}">
      <input type="hidden" name="email" value="${a.email}"><button class="small" type="submit" title="${title}" ${raw(off ? 'disabled' : '')}>${label}</button></form>`;
  const out = status === 'signed_out' || status === 'failed';
  return html`<tr>
    <td>${i + 1}</td>
    <td>${a.email} ${a.in_use ? html`<span class="badge ok" title="The next prompt is written with it">in use</span>` : raw('')}</td>
    <td><span class="badge ${shown.badge}">${shown.label}</span>
      <div class="small muted">${status === 'limit' && a.limit_until ? `back ${clock(a.limit_until, timezone)}. ` : ''}${a.checked_at ? `seen ${timeAgo(a.checked_at)}` : ''}</div></td>
    <td>${a.answers_today ?? 0}</td>
    <td><div class="gm-acts">
      ${out || a.in_use ? raw('') : act('use', 'Use now', 'Write with this account from the next prompt on')}
      ${out ? html`<button class="small primary" type="button" data-gm-signin="${a.email}">Sign in</button>` : raw('')}
      ${act('check', 'Check', 'Open this account and see whether it is signed in and at its limit. Nothing is asked.', busy)}
      <form method="post" action="/settings/gemini/accounts/remove" onsubmit="return confirm('Forget this account here? Its Google session stays in Gemini\'s browser until it is signed out there.')">
        <input type="hidden" name="email" value="${a.email}"><button class="small danger" type="submit">Remove</button></form>
    </div></td>
  </tr>`;
}

// Sign in: the form below with the address filled in. The page refreshes itself while a check or a
// sign-in runs, but never under a password being typed.
const ACCOUNTS_SCRIPT = `<script>
(function () {
  document.querySelectorAll('[data-gm-signin]').forEach(function (b) {
    b.addEventListener('click', function () {
      var email = document.getElementById('gm-email'), pass = document.getElementById('gm-pass');
      if (!email || !pass) return;
      email.value = b.getAttribute('data-gm-signin');
      pass.scrollIntoView({ block: 'center' });
      pass.focus();
    });
  });
  var card = document.getElementById('accounts');
  if (!card || card.getAttribute('data-busy') !== '1') return;
  setInterval(function () {
    var pass = document.getElementById('gm-pass'), prompt = document.getElementById('gm-prompt');
    if ((pass && (pass.value || document.activeElement === pass)) || (prompt && prompt.value)) return;
    location.replace('/settings/gemini#accounts'); location.reload();
  }, 5000);
})();
</script>`;

/** Gemini's own browser: on or off, its Google accounts, and signing one in from here. */
function browserCard(b: GeminiBrowserState | null, timezone: string): Html {
  if (!b) {
    return html`<div class="card"><h2>Gemini's own browser</h2>
      <p class="small muted">The image service is not answering, so its browsers cannot be shown. Try again in a minute.</p></div>`;
  }
  const login = b.login && b.login.state !== 'idle' ? b.login : null;
  const tone = login?.state === 'failed' ? 'error' : login?.state === 'done' ? 'ok' : 'warn';
  return html`<div class="card">
    <h2>Gemini's own browser <span class="badge ${b.enabled ? 'ok' : 'muted'}">${b.enabled ? (b.running ? 'on, running' : 'on, asleep') : 'off'}</span></h2>
    <p class="small muted">
      A second Chrome beside Flow's, with only the Google accounts below signed in. Flow's account
      switches never touch it, so a prompt is no longer cut off when Flow changes account, and
      Gemini's allowance is no longer spent on Flow's accounts. When one account's Gemini limit is
      reached, the next one writes. Off: Gemini runs in Flow's browser, as before.
    </p>
    <div class="row" style="gap:8px">
      <form method="post" action="/settings/gemini/browser">
        <input type="hidden" name="enabled" value="${b.enabled ? '0' : '1'}">
        <button class="${b.enabled ? '' : 'primary'}" type="submit">${b.enabled ? 'Switch off' : 'Switch on'}</button>
      </form>
      ${b.enabled
        ? html`<a class="button" href="/gemini-browser" target="_blank" rel="noopener"
             title="Gemini's browser alone, on its own screen: sign accounts in or out, check what Gemini shows">Browser</a>`
        : raw('')}
    </div>

    ${b.enabled
      ? html`
        <div class="row" style="gap:10px;margin-top:18px;align-items:center" id="accounts" data-busy="${b.check?.running || b.login_running ? '1' : '0'}">
          <h3 style="margin:0">Accounts</h3>
          ${b.accounts.length
            ? html`<form method="post" action="/settings/gemini/accounts/check" style="margin:0">
                <button class="small" type="submit" ${raw(b.check?.running || b.login_running ? 'disabled' : '')}>${b.check?.running ? 'Checking…' : 'Check all'}</button></form>`
            : raw('')}
        </div>
        ${b.check && !b.check.running && b.check.failed && b.check.message ? html`<div class="flash warn">Last check: ${b.check.message}</div>` : raw('')}
        ${b.accounts.length
          ? html`<table class="table"><thead><tr><th>#</th><th>Gmail</th><th>State</th><th>Answers today</th><th></th></tr></thead><tbody>
              ${b.accounts.map((a, i) => accountRow(a, i, b, timezone))}
            </tbody></table>
            <p class="small muted">The account in use writes until its limit, then the next ready one. With every account
              at its limit, the one in use is still tried while Gemini goes on answering. The state is updated by each prompt and by Check.</p>`
          : html`<p class="small muted">No account yet. Sign the first one in below.</p>`}
        ${(b.removed ?? []).length
          ? html`<h3 style="margin-top:18px">Removed accounts</h3>
            <p class="small muted">Removed here, but perhaps still signed in to Gemini's browser: Gemini passes them over.
              If every prompt fails with “every Google account … was removed”, use one again.</p>
            <table class="table"><tbody>
              ${(b.removed ?? []).map((email) => html`<tr>
                <td>${email}</td>
                <td><form method="post" action="/settings/gemini/accounts/restore">
                  <input type="hidden" name="email" value="${email}"><button class="primary" type="submit">Use again</button></form></td>
              </tr>`)}
            </tbody></table>`
          : raw('')}

        <h3 style="margin-top:18px">Sign in to Google from here</h3>
        ${login
          ? html`<div class="flash ${tone}">${login.email ? html`${login.email}: ` : raw('')}${login.message || login.state}</div>
            ${login.state === 'need_code'
              ? html`<form method="post" action="/settings/gemini/accounts/code" class="row" style="gap:8px;margin-bottom:12px">
                  <input name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="verification code" required style="width:180px" />
                  <button type="submit" class="primary">Send code</button>
                </form>`
              : raw('')}
`
          : raw('')}
        <form method="post" action="/settings/gemini/accounts/login" class="row wrap" style="gap:8px;align-items:flex-end" autocomplete="off">
          <div class="field" style="margin:0;min-width:220px">
            <label for="gm-email">Gmail</label>
            <input id="gm-email" name="email" type="email" required autocomplete="off" />
          </div>
          <div class="field" style="margin:0;min-width:200px">
            <label for="gm-pass">Password</label>
            <input id="gm-pass" name="password" type="password" required autocomplete="new-password" />
          </div>
          <button type="submit" class="primary" ${b.login_running ? raw('disabled') : raw('')}>Sign in</button>
        </form>
        <p class="small muted">Typed into Google's own sign-in page in Gemini's browser, then forgotten -- the
          password is not stored. If Google sends a prompt to your phone, tap Yes; if it asks for a code, a box
          for it appears here. If Google refuses an automatic sign-in, sign in once on the Browser page, in the
          Gemini window. Use Google accounts that are not Flow's: each brings its own Gemini allowance.</p>
        ${raw(ACCOUNTS_SCRIPT)}`
      : raw('')}
  </div>`;
}

// The reply is put on the page as text nodes, never as HTML: it is whatever Gemini wrote.
const TRY_SCRIPT = `<script>
(function () {
  var form = document.getElementById('gm-form');
  if (!form) return;
  var send = document.getElementById('gm-send'), wait = document.getElementById('gm-wait'), out = document.getElementById('gm-reply');
  // Files travel as base64 (a third larger) in a request the server caps at 20 MB.
  var MAX = 14 * 1024 * 1024;
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function readFile(f) {
    return new Promise(function (ok, no) {
      var r = new FileReader();
      r.onload = function () { ok({ name: f.name, mime: f.type || 'application/octet-stream', base64: String(r.result).split(',')[1] || '' }); };
      r.onerror = function () { no(new Error('Could not read ' + f.name)); };
      r.readAsDataURL(f);
    });
  }
  function show(reply, error) {
    out.hidden = false; out.className = 'gm-reply' + (error ? ' bad' : ''); out.textContent = '';
    if (error) { out.appendChild(el('p', 'gm-text', error)); return; }
    out.appendChild(el('pre', 'gm-text', reply.text || '(no text)'));
    (reply.code_blocks || []).forEach(function (b) { out.appendChild(el('pre', 'gm-code', b.code)); });
    var pics = (reply.images || []).filter(function (i) { return i.data_base64; });
    if (pics.length) {
      var box = el('div', 'gm-pics');
      pics.forEach(function (i) { var img = el('img'); img.src = 'data:' + (i.mime || 'image/png') + ';base64,' + i.data_base64; img.alt = i.alt || 'Picture from Gemini'; box.appendChild(img); });
      out.appendChild(box);
    }
    var actions = el('div', 'gm-actions'), copy = el('button', 'small', 'Copy as Markdown');
    copy.type = 'button';
    copy.onclick = function () { navigator.clipboard.writeText(reply.markdown || reply.text || '').then(function () { copy.textContent = 'Copied'; }); };
    actions.appendChild(copy); out.appendChild(actions);
  }
  function done() { send.disabled = false; wait.textContent = ''; }
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var prompt = document.getElementById('gm-prompt').value.trim();
    var picked = Array.from(document.getElementById('gm-files').files || []);
    if (!prompt && !picked.length) { show(null, 'Write a message or attach a file first.'); return; }
    if (picked.reduce(function (n, f) { return n + f.size; }, 0) > MAX) { show(null, 'The files are too large together. Keep them under 14 MB.'); return; }
    send.disabled = true; wait.textContent = 'Sending…'; out.hidden = true;
    try {
      var files = await Promise.all(picked.map(readFile));
      var r = await fetch('/settings/gemini/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: prompt, files: files }) });
      var body = await r.json();
      if (!r.ok) throw new Error(body.error || 'Could not send it.');
      var started = Date.now();
      for (;;) {
        await new Promise(function (ok) { setTimeout(ok, 2000); });
        var s = Math.round((Date.now() - started) / 1000);
        wait.textContent = 'Gemini is answering… ' + s + ' s (the first message can take a minute while the browser starts)';
        var p = await fetch('/settings/gemini/ask/' + encodeURIComponent(body.id));
        var job = await p.json();
        if (job.status === 'done') { show(job.reply); break; }
        if (job.status === 'failed' || !p.ok) { show(null, job.error || 'Gemini could not answer.'); break; }
      }
    } catch (err) { show(null, err.message || String(err)); }
    done();
  });
})();
</script>`;
