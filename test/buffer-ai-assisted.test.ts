import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BufferClient } from '../src/integrations/buffer.js';
import { setLogLevel } from '../src/lib/logger.js';

/**
 * Every post sent to Buffer says it was made with AI (`aiAssisted`): Facebook
 * has no AI flag of its own in Buffer's API and treats undisclosed AI content
 * worse. A Buffer that refuses the field still gets the post, without it.
 */

const ok = (id: string) => new Response(JSON.stringify({ data: { createPost: { post: { id } } } }), { status: 200 });

function capture(answer: (query: string) => Response = () => ok('P1')) {
  const queries: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
    const query = JSON.parse(init.body).query as string;
    queries.push(query);
    return answer(query);
  }));
  return queries;
}

const reset = () => { (BufferClient as unknown as { aiAssistedRefused: boolean }).aiAssistedRefused = false; };

describe('aiAssisted on every Buffer post', () => {
  beforeEach(() => { setLogLevel('error'); reset(); });
  afterEach(() => { vi.unstubAllGlobals(); reset(); });

  const posts: [string, (c: BufferClient) => Promise<string>][] = [
    ['a Facebook reel', (c) => c.createReel({ channelId: 'c', text: 'Bars', videoUrl: 'https://s/v.mp4', title: 'Bars' })],
    ['a Facebook photo post', (c) => c.createFacebookImagePost({ channelId: 'c', text: 'Bars', imageUrl: 'https://s/i.jpg' })],
    ['an Instagram reel', (c) => c.createInstagramPost({ channelId: 'c', text: 'Bars', type: 'reel', videoUrl: 'https://s/v.mp4' })],
    ['a TikTok video', (c) => c.createTikTokPost({ channelId: 'c', text: 'Bars', videoUrl: 'https://s/v.mp4' })],
    ['a YouTube Short', (c) => c.createYouTubePost({ channelId: 'c', title: 'Bars', text: 'Bars', videoUrl: 'https://s/v.mp4' })],
  ];

  it.each(posts)('is sent with %s, once, at the top of the post', async (_what, send) => {
    const queries = capture();
    await expect(send(new BufferClient('t'))).resolves.toBe('P1');
    expect(queries[0]).toMatch(/createPost\(\s*input: \{\s*aiAssisted: true\s*text:/);
    expect(queries[0]!.match(/aiAssisted/g)).toHaveLength(1);
  });

  it('is never written into a request that is not a post', async () => {
    const queries = capture(() => new Response(JSON.stringify({ data: { account: { organizations: [] } } }), { status: 200 }));
    await new BufferClient('t').getOrganizationIds().catch(() => {});
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.join('\n')).not.toContain('aiAssisted');
  });

  it('a Buffer that refuses it still gets the reel, and is not sent it again', async () => {
    const queries = capture((query) => query.includes('aiAssisted')
      ? new Response(JSON.stringify({ errors: [{ message: 'Field "aiAssisted" is not defined by type "CreatePostInput".' }] }), { status: 200 })
      : ok('R1'));
    const client = new BufferClient('t');

    await expect(client.createReel({ channelId: 'c', text: 'Bars', videoUrl: 'https://s/v.mp4' })).resolves.toBe('R1');
    await expect(client.createReel({ channelId: 'c', text: 'Pie', videoUrl: 'https://s/p.mp4' })).resolves.toBe('R1');

    expect(queries).toHaveLength(3);
    expect(queries[0]).toContain('aiAssisted: true');
    expect(queries[1]).not.toContain('aiAssisted');
    expect(queries[2]).not.toContain('aiAssisted');
  });

  it('any other refusal is still the post failing', async () => {
    capture(() => new Response(JSON.stringify({ errors: [{ message: 'Channel not found' }] }), { status: 200 }));
    await expect(new BufferClient('t').createReel({ channelId: 'c', text: 'Bars', videoUrl: 'https://s/v.mp4' }))
      .rejects.toThrow(/Channel not found/);
  });
});
