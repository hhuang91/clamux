import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RemoteAccess, keyArg, listenAddr, serveArgs, tunnelPortFor } from '../src/hub/remote.js';
import { deviceKey, forwardCommand, shortKey } from '../src/shared/remote.js';

const KEY_A = `nodekey:${'e8'.repeat(32)}`;
const KEY_B = `nodekey:${'4f'.repeat(32)}`;
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'clamux-remote-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('remote access helpers', () => {
  it('takes device keys as tailcat prints them, and nothing else', () => {
    expect(deviceKey(`  ${KEY_A.toUpperCase().replace('NODEKEY', 'nodekey')}\n`)).toBe(KEY_A);
    expect(deviceKey(KEY_A.slice(0, -2))).toBeUndefined();
    expect(deviceKey(`${KEY_A},${KEY_B}`)).toBeUndefined(); // one key: no smuggling a second into --allow
    expect(deviceKey('tcpGFwWCAXE3CD6io3fIX')).toBeUndefined();
    expect(deviceKey(undefined)).toBeUndefined();
  });

  it('serves only the listed devices, and nobody when there is none', () => {
    const devices = [
      { key: KEY_A, name: 'Laptop', addedAt: 1 },
      { key: KEY_B, name: 'Desk', addedAt: 2 },
    ];
    expect(serveArgs('C:\\Users\\me\\.clamux\\tailcat\\hub.private.json', devices, 7372)).toEqual(['serve', '--json', '--key=C:/Users/me/.clamux/tailcat/hub.private.json', `--allow=${KEY_A},${KEY_B}`, '7372']);
    // an empty --allow would let everyone in
    expect(serveArgs('/home/me/.clamux/tailcat/hub.private.json', [], 7372)).toContain('--allow=none');
    expect(keyArg('C:\\a\\b.json')).toBe('C:/a/b.json'); // tailcat reads it as a path only with a "/"
  });

  it('reads the address from serve --json', () => {
    const addr = 'tcpGFwWCAXE3CD6io3fIXcWJk9GfSsNg-giDVq0WDRAIKfhikdDGFrWCBsgir_Jz3nVmMv8qedP';
    expect(listenAddr(JSON.stringify({ listenAddr: addr }))).toBe(addr);
    expect(listenAddr('# Selected bootstrap relay region 301')).toBeUndefined();
    expect(listenAddr('{"listenAddr":"; rm -rf /"}')).toBeUndefined();
  });

  it('builds the command for the other computer', () => {
    expect(forwardCommand('tcABC', 7372)).toBe('tailcat forward --open-browser tcABC 7372');
    expect(tunnelPortFor(7370)).toBe(7372);
    expect(shortKey(KEY_A)).toBe('nodekey:e8e8…e8e8');
  });
});

describe('RemoteAccess', () => {
  it('keeps the device list, refuses bad and repeated keys', async () => {
    const dir = tmp();
    let changes = 0;
    const r = new RemoteAccess(dir, 7372, () => changes++);
    expect(r.view()).toMatchObject({ enabled: false, state: 'off', devices: [], port: 7372 });
    await r.addDevice(KEY_A, ' Laptop ');
    await expect(r.addDevice(KEY_A, 'again')).rejects.toThrow(/already/);
    await expect(r.addDevice('nodekey:123', 'bad')).rejects.toThrow(/not a tailcat device key/);
    await r.addDevice(KEY_B, '');
    expect(r.view().devices.map((d) => d.name)).toEqual(['Laptop', 'Computer 2']);
    expect(changes).toBeGreaterThan(0);
    // kept on disk
    const again = new RemoteAccess(dir, 7372, () => undefined);
    expect(again.view().devices.map((d) => d.key)).toEqual([KEY_A, KEY_B]);
    await again.removeDevice(KEY_A);
    expect(new RemoteAccess(dir, 7372, () => undefined).view().devices.map((d) => d.key)).toEqual([KEY_B]);
  });

  it('only takes a tailcat program as the tailcat path', async () => {
    const r = new RemoteAccess(tmp(), 7372, () => undefined);
    await expect(r.setTailcatPath(process.execPath)).rejects.toThrow(/not a tailcat program/);
  });

  it('in the demo, shows remote access on and runs nothing', async () => {
    const r = new RemoteAccess(tmp(), 7392, () => undefined, true);
    let opened = false;
    r.attachDoor({ open: async () => void (opened = true), close: async () => undefined });
    await new Promise((res) => setTimeout(res, 20));
    expect(r.view()).toMatchObject({ enabled: true, state: 'on', port: 7392 });
    expect(r.view().address).toMatch(/^tc/);
    expect(opened).toBe(false);
  });
});
