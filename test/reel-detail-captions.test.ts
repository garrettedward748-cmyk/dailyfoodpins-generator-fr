import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../src/db/index.js';
import { reelDetailPage } from '../src/web/views/reel-detail.js';

beforeEach(() => { openDatabase(':memory:'); });
afterEach(() => closeDatabase());

describe('reel page', () => {
  it('shows the caption each other Facebook page was sent', () => {
    const reel = {
      id: 1, status: 'published', caption: 'The first page caption', run_title: 'Stew',
      channels_json: JSON.stringify({ facebook: { status: 'ok', id: 'a' }, captions: { '999999': 'A rewrite for the second page' } }),
    } as never;
    const page = String(reelDetailPage(reel));
    expect(page).toContain('The first page caption');
    expect(page).toContain('A rewrite for the second page');
    expect(page).toContain('Caption on');
  });
});
