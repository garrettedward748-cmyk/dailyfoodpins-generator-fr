import { describe, expect, it } from 'vitest';
import { formatUiSnapshots } from '../src/web/ui-snapshots.js';

describe('Flow page snapshots as text', () => {
  it('says how to get one when none is kept', () => {
    expect(formatUiSnapshots([])).toContain('?take=1');
  });

  it('shows why, what the (i) said, the selector counts and the buttons', () => {
    const text = formatUiSnapshots([{
      at: '2026-12-07 10:00:00', why: 'composer: SUBMIT_NOT_ACCEPTED', job: 'abcd1234',
      page: {
        url: 'https://flow.google.com/project/p1', extension: '0.7.26', hover: 'Daily limit reached',
        selectors: { tile: 0, editor: 1 }, fileInputs: [], customElements: { 'flow-tile': 4 },
        buttons: ['Add media | add @10,20'], composer: '<div.box>', media: [], floating: [],
      },
    }]);
    expect(text).toContain('why: composer: SUBMIT_NOT_ACCEPTED');
    expect(text).toContain('(i) hover said: Daily limit reached');
    expect(text).toMatch(/tile\s+0/);
    expect(text).toContain('flow-tile×4');
    expect(text).toContain('Add media | add @10,20');
    expect(text).toContain('file inputs: none');
  });

  it('shows the rendering tile and the opened Add media menu when read', () => {
    const text = formatUiSnapshots([{
      at: 'now', why: 'composer: REFERENCES_NOT_ATTACHED', job: 'j',
      page: { pending: '<flow-pending-tile>', addMenu: 'clicked "Add media menu"\n<div role="menu">' },
    }]);
    expect(text).toContain('a generation still rendering (flow-pending-tile):\n<flow-pending-tile>');
    expect(text).toContain('the "Add media" menu, opened:\nclicked "Add media menu"');
  });

  it('keeps a snapshot the page could not answer as its error', () => {
    const text = formatUiSnapshots([{ at: 'now', why: 'no tile', job: '', page: { error: 'no Flow tab is open' } }]);
    expect(text).toContain('snapshot failed: no Flow tab is open');
  });
});
