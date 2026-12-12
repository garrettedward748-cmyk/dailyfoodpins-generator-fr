import type { Settings } from '../settings.js';

/**
 * The daily auto research that lived here was replaced by Auto keywords
 * (src/research/auto-keywords.ts, 2026-12): one way keywords arrive, not two.
 * What is left is shared by the research that still runs.
 */

/** The Serper key in use, kept in settings so every search goes on from it. */
export const serperStateIn = (settings: Settings) => ({
  get: () => Number(settings.get('serper_key_index')) || 0,
  set: (i: number) => settings.set('serper_key_index', String(i)),
});
