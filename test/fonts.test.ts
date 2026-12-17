import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Hub } from '../src/hub/hub.js';
import { COMIC_FAMILY, cleanFontNames, cssFontPrefix, fontPrefixes } from '../src/shared/fonts.js';
import type { HubSettings } from '../src/shared/types.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'clamux-fonts-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('font setting', () => {
  it('takes one or several names, and nothing that could leave the quotes in CSS', () => {
    expect(cleanFontNames('  Comic   Sans MS ')).toBe('Comic Sans MS');
    expect(cleanFontNames("'Fira Code', Consolas,, ")).toBe('Fira Code, Consolas');
    expect(cleanFontNames('源ノ角ゴシック')).toBe('源ノ角ゴシック');
    expect(cssFontPrefix('x"; } body { background: url(//evil) } "')).toBe('"x body background url(evil)",');
    expect(cssFontPrefix('a\\"b\nc')).toBe('"abc",');
    expect(cleanFontNames(' , ')).toBeUndefined();
    expect(cleanFontNames(42)).toBeUndefined();
  });

  it('puts the chosen fonts before clamux’s own', () => {
    expect(fontPrefixes({ font: undefined })).toEqual({ text: '', mono: '' });
    expect(fontPrefixes({ font: 'default', customFont: 'Arial' })).toEqual({ text: '', mono: '' });
    expect(fontPrefixes({ font: 'comic' })).toEqual({ text: `"${COMIC_FAMILY}",`, mono: `"${COMIC_FAMILY}",` });
    expect(fontPrefixes({ font: 'custom', customFont: 'Comic Sans MS' })).toEqual({ text: '"Comic Sans MS",', mono: '' });
  });

  it('is kept by the hub, checked, and left alone by other changes', async () => {
    const hub = new Hub({ dataDir: dir, machineId: 'm1', port: 0, host: '127.0.0.1', token: 't', bundleAvailable: false });
    const update = (patch: unknown) => hub.handleUiCall('settings.update', { patch }) as Promise<HubSettings>;
    expect(await update({ font: 'custom', customFont: ' Comic Sans MS ', customMono: 'Fira "Code"' })).toMatchObject({ font: 'custom', customFont: 'Comic Sans MS', customMono: 'Fira Code' });
    expect(await update({ theme: 'dark' })).toMatchObject({ theme: 'dark', font: 'custom', customFont: 'Comic Sans MS' });
    expect((await update({ font: 'wingdings' })).font).toBe('custom');
    const cleared = await update({ font: 'comic', customMono: '' });
    expect(cleared.font).toBe('comic');
    expect(cleared.customMono).toBeUndefined();
    expect(cleared.customFont).toBe('Comic Sans MS'); // kept for when Custom is chosen again
    hub.stop();
  });
});
