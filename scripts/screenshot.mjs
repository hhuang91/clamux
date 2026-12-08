// Screenshot the clamux UI with headless Edge / Chrome over the DevTools protocol.
//   node scripts/screenshot.mjs --url "http://127.0.0.1:7370/#map" --out shot.png
//     [--width 1720] [--height 1080] [--wait 5000] [--dark | --light] [--focus] [--js "<snippet run before the shot>"]
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : acc), []),
);
if (!args.url || !args.out) {
  console.error('usage: node scripts/screenshot.mjs --url <url> --out <file.png> [--width] [--height] [--wait] [--dark] [--js]');
  process.exit(2);
}
const candidates = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];
const browser = candidates.find((c) => existsSync(c));
if (!browser) {
  console.error('no Edge / Chrome found');
  process.exit(1);
}
const width = Number(args.width ?? 1720);
const height = Number(args.height ?? 1080);
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(path.join(os.tmpdir(), 'clamux-shot-'));
const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(200);
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
    } catch {
      /* not up yet */
    }
  }
  if (!target) throw new Error('browser did not start');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  let id = 0;
  const pending = new Map();
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) => new Promise((r) => (pending.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
  // surface page errors (a crashed render otherwise just looks blank)
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.method === 'Runtime.exceptionThrown') console.error('page error:', m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') console.error('console.error:', m.params.args.map((x) => x.value ?? x.description ?? '').join(' ').slice(0, 600));
  });
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  // headless pages are unfocused unless told otherwise (matters for "looking at it counts as seen")
  if (args.focus) await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  if (args.dark) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  if (args.light) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await send('Page.navigate', { url: args.url });
  await sleep(Number(args.wait ?? 5000));
  if (typeof args.js === 'string') {
    const r = await send('Runtime.evaluate', { expression: args.js, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) console.error('js error:', r.result.exceptionDetails.text);
    else if (r.result?.result?.value !== undefined) console.log('js result:', JSON.stringify(r.result.result.value));
    await sleep(800);
  }
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(args.out, Buffer.from(shot.result.data, 'base64'));
  console.log(`wrote ${args.out}`);
  await send('Browser.close').catch(() => undefined);
} finally {
  proc.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
