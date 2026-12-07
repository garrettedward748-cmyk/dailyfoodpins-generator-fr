/**
 * The image service's Flow page snapshots (see /browser/ui-snapshots), as text
 * a person can read and paste: what failed, the selector counts, the buttons,
 * the composer's outline and the chain of elements above the biggest pictures.
 */
export interface UiSnapshot {
  at: string;
  why: string;
  job: string;
  page: Record<string, unknown>;
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export function formatUiSnapshots(snapshots: UiSnapshot[]): string {
  if (!snapshots.length) {
    return 'No Flow page snapshot yet. One is taken each time an image or reel fails at the Flow page;\n'
      + 'add ?take=1 to this address to read the page now (Chrome must be running).';
  }
  return snapshots.map((s, i) => {
    const p = s.page ?? {};
    if (p.error) return `#${i + 1}  ${s.at}  job ${s.job || '-'}\nwhy: ${s.why}\nsnapshot failed: ${String(p.error)}`;
    const counts = Object.entries((p.selectors as Record<string, unknown>) ?? {})
      .map(([k, v]) => `  ${k.padEnd(18)} ${String(v)}`).join('\n');
    const custom = Object.entries((p.customElements as Record<string, number>) ?? {})
      .sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join('  ');
    return [
      `#${i + 1}  ${s.at}  job ${s.job || '-'}  extension ${String(p.extension ?? '?')}`,
      `why: ${s.why}`,
      `page: ${String(p.url ?? '')}`,
      `(i) hover said: ${String(p.hover || '(nothing)')}`,
      '',
      'selector matches:',
      counts,
      `file inputs: ${list(p.fileInputs).join('  ') || 'none'}`,
      '',
      `custom elements: ${custom || 'none'}`,
      '',
      'buttons (label | text @x,y):',
      ...list(p.buttons).map((b) => `  ${b}`),
      '',
      'composer:',
      String(p.composer ?? ''),
      '',
      'biggest pictures / clips and what holds them:',
      ...list(p.media).map((m) => `  ${m}`),
      '',
      'menus, dialogs, alerts:',
      ...(list(p.floating).length ? list(p.floating).map((f) => `  ${f}`) : ['  none']),
      '',
      'a generation still rendering (flow-pending-tile):',
      String(p.pending ?? 'not read'),
      ...(p.addMenu ? ['', 'the "Add media" menu, opened:', String(p.addMenu)] : []),
    ].join('\n');
  }).join(`\n\n${'='.repeat(80)}\n\n`);
}
