/** The UI's font setting (Settings → Font), shared by the hub (checks it) and the UI. No Node APIs. */
import type { HubSettings } from './types.js';

/** The bundled font's CSS family (web/src/styles/base.css, web/src/fonts). */
export const COMIC_FAMILY = 'clamux Comic Shanns Mono';

/**
 * Font names as the user typed them: one, or several separated by commas (the first one installed
 * wins). Only what can be in a name is kept, so it can go into CSS between quotes.
 */
export function cleanFontNames(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const names = raw
    .split(',')
    .map((n) => n.replace(/[^\p{L}\p{N} ._+&()-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80))
    .filter(Boolean);
  return names.length ? names.slice(0, 5).join(', ') : undefined;
}

/** For a CSS font-family list, ending in a comma: clamux's own fonts follow (base.css, --user-font). */
export function cssFontPrefix(names: string | undefined): string {
  const clean = cleanFontNames(names);
  return clean ? `${clean.split(', ').map((n) => `"${n}"`).join(', ')},` : '';
}

/** The fonts to put before clamux's own, for text and for code ('' = none). */
export function fontPrefixes(s: Pick<HubSettings, 'font' | 'customFont' | 'customMono'>): { text: string; mono: string } {
  if (s.font === 'comic') return { text: cssFontPrefix(COMIC_FAMILY), mono: cssFontPrefix(COMIC_FAMILY) };
  if (s.font === 'custom') return { text: cssFontPrefix(s.customFont), mono: cssFontPrefix(s.customMono) };
  return { text: '', mono: '' };
}
