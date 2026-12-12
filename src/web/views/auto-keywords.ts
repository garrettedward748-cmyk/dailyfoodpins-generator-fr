import { html, raw, type Html } from './layout.js';
import type { AutoKeywordsReport, ReserveRow, SeedRow } from '../../research/auto-keywords.js';

/** Content -> Auto keywords: one card per site. */
export interface AutoKeywordsSiteView {
  id: number;
  domain: string;
  on: boolean;
  splinterOn: boolean;
  niche: string;
  below: number;
  batch: number;
  target: number;
  waiting: number;
  reserve: { waiting: number; moved: number; dropped: number };
  seeds: SeedRow[];
  report: AutoKeywordsReport | null;
}

const SOURCE: Record<SeedRow['source'], string> = {
  owner: 'yours',
  board_map: 'board map',
  manual: 'your keywords',
  niche: 'niche',
  board: 'Pinterest board',
};

const STATUS: Record<SeedRow['status'], Html> = {
  open: html`<span class="badge ok">growing</span>`,
  pending: html`<span class="badge warn">waiting for you</span>`,
  done: html`<span class="badge muted">done</span>`,
  rejected: html`<span class="badge error">rejected</span>`,
};

const checked = (on: boolean) => raw(on ? 'checked' : '');

/** "in 31h" / "now" until an ISO time. */
function until(iso: string | null): string {
  if (!iso) return '';
  const h = Math.round((Date.parse(iso) - Date.now()) / 3_600_000);
  return h <= 0 ? 'now' : `in ${h}h`;
}

function seedRows(site: AutoKeywordsSiteView): Html {
  const shown = site.seeds.filter((s) => s.status !== 'rejected').slice(0, 60);
  if (shown.length === 0) return html`<p class="muted small">No seeds yet: the next round picks the first one.</p>`;
  return html`<table>
    <thead><tr><th>Seed</th><th>From</th><th>State</th><th>Keywords</th><th></th></tr></thead>
    <tbody>
      ${shown.map((s) => html`<tr>
        <td><a href="/auto-keywords/seed/${s.id}">${s.seed}</a>${s.topic && s.topic !== s.seed ? html` <span class="muted small">→ group “${s.topic}”</span>` : raw('')}
          ${s.last_error ? html`<div class="small" style="color:var(--danger,#c33)">${s.last_error}</div>` : raw('')}</td>
        <td class="small">${SOURCE[s.source] ?? s.source}</td>
        <td>${STATUS[s.status]}${s.status === 'pending' ? html` <span class="small muted">accepted ${until(s.approve_by)}</span>` : raw('')}</td>
        <td class="small">${s.made} / ${s.target}</td>
        <td class="row wrap">
          ${s.status === 'pending'
            ? html`<form method="post" action="/auto-keywords/seed/${s.id}/accept"><button class="small primary">Accept</button></form>`
            : raw('')}
          ${s.status !== 'rejected'
            ? html`<form method="post" action="/auto-keywords/seed/${s.id}/reject" onsubmit="return confirm('Reject this seed? Its keywords still in the reserve are dropped.')"><button class="small">Reject</button></form>`
            : raw('')}
        </td>
      </tr>`)}
    </tbody>
  </table>`;
}

function reportLine(r: AutoKeywordsReport | null): Html {
  if (!r) return html`<span class="small muted">No round yet.</span>`;
  const when = new Date(r.at).toISOString().slice(0, 16).replace('T', ' ');
  return html`<span class="small muted">Last round ${when} UTC ·
    ${r.error ? html`<span class="badge error">failed</span> ${r.error} · ` : raw('')}
    ${r.moved} moved to Keywords · ${r.grown} new in the reserve${r.seed ? ` (seed “${r.seed}”)` : ''}
    ${r.proposed?.length ? ` · proposed: ${r.proposed.join(', ')}` : ''}
    ${r.notes.length ? html`<br />${r.notes.slice(0, 4).join(' · ')}` : raw('')}</span>`;
}

function siteCard(s: AutoKeywordsSiteView): Html {
  const pending = s.seeds.filter((x) => x.status === 'pending');
  return html`<section class="card" style="margin-top:14px">
    <div class="spread"><h2 style="margin:0">${s.domain}</h2>
      <span class="small">${s.waiting} keyword(s) waiting · reserve ${s.reserve.waiting} ready, ${s.reserve.moved} used, ${s.reserve.dropped} dropped</span></div>
    ${pending.length
      ? html`<div class="notice warn" style="margin-top:10px">
          <strong>Proposed seeds for this new site:</strong> ${pending.map((p) => p.seed).join(', ')}.
          Accept or reject them below; untouched, they are accepted ${until(pending[0]!.approve_by)}.
          <form method="post" action="/auto-keywords/${s.id}/accept-all" style="display:inline"><button class="small primary">Accept all</button></form>
        </div>`
      : raw('')}
    <form method="post" action="/auto-keywords/${s.id}" style="margin-top:10px">
      <div class="row wrap">
        <label class="inline-check"><input type="checkbox" name="on" value="1" ${checked(s.on)} /> Auto keywords on</label>
        <label class="inline-check"><input type="checkbox" name="splinter" value="1" ${checked(s.splinterOn)} /> Splinter (split each seed by reader, diet, tool, occasion)</label>
      </div>
      <div class="field-row" style="margin-top:10px">
        <div class="field"><label>Niche</label><input name="niche" value="${s.niche}" placeholder="e.g. dessert" /></div>
        <div class="field"><label>Refill when fewer than</label><input type="number" min="1" max="200" name="below" value="${s.below}" /></div>
        <div class="field"><label>Keywords per refill</label><input type="number" min="1" max="200" name="batch" value="${s.batch}" /></div>
        <div class="field"><label>Keywords per seed</label><input type="number" min="10" max="1000" name="target" value="${s.target}" /></div>
      </div>
      <div class="row wrap">
        <button type="submit" class="primary small">Save</button>
        <button type="submit" class="small" formaction="/auto-keywords/${s.id}/run" title="Save, then refill and grow the reserve now">Run a round now</button>
        ${reportLine(s.report)}
      </div>
    </form>
    <form method="post" action="/auto-keywords/${s.id}/seeds" style="margin-top:12px">
      <div class="field"><label>Your own seeds (one per line): splintered first</label>
        <textarea name="seeds" rows="2" placeholder="brownies&#10;banana pudding"></textarea></div>
      <button type="submit" class="small">Add seeds</button>
    </form>
    <div style="margin-top:12px">${seedRows(s)}</div>
  </section>`;
}

export function autoKeywordsPage(sites: AutoKeywordsSiteView[]): Html {
  return html`
    <h1>Auto keywords</h1>
    <p class="help">
      Keywords never run dry. When a site has fewer keywords waiting than its limit, the next ones come from its
      <strong>reserve</strong>. The reserve is grown from <strong>seeds</strong>, one batch of ${30} at a time:
      with Splinter on, a seed such as “brownies” becomes up to its number of recipes, each for its own reader
      (air fryer, gluten free, for a crowd, for Christmas…), checked against Google's search bar and against what the
      site already has. Seeds are taken in this order, yours always first: your own seeds, the board map's groups,
      your keyword groups, the niche's dish families, then the Pinterest boards. A new site's first seeds wait for you
      and are accepted by themselves after 48 hours.
    </p>
    ${sites.length ? sites.map(siteCard) : html`<p class="muted">No sites yet.</p>`}`;
}

export function seedPage(seed: SeedRow, domain: string, rows: ReserveRow[]): Html {
  const badge = (r: ReserveRow) =>
    r.status === 'moved' ? html`<span class="badge ok">in Keywords</span>`
      : r.status === 'dropped' ? html`<span class="badge muted">dropped</span>`
        : html`<span class="badge">reserve</span>`;
  return html`
    <p><a href="/auto-keywords">← Auto keywords</a></p>
    <h1>“${seed.seed}” <span class="muted small">${domain} · ${seed.made} / ${seed.target}</span></h1>
    <table>
      <thead><tr><th>Keyword</th><th>Google</th><th>State</th><th>For whom</th></tr></thead>
      <tbody>
        ${rows.map((r) => html`<tr>
          <td>${r.title}</td>
          <td class="small">${r.seen === null ? '?' : r.seen ? 'searched' : 'not seen'}</td>
          <td>${badge(r)}</td>
          <td class="small muted">${r.notes.split('\n').join(' · ')}</td>
        </tr>`)}
      </tbody>
    </table>`;
}
