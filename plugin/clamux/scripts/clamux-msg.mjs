#!/usr/bin/env node
// clamux-msg: talk to other Claude sessions (on any of your machines) through clamux.
//   clamux-msg peers                    list sessions you can message
//   clamux-msg send <handle> <text...>  send a message ("-" reads the text from stdin)
//   clamux-msg whoami                   show this session's clamux handle
import http from 'node:http';
import { agentPort, readStdin } from './common.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const ctx = { socket: process.env.CLAUDE_CODE_MESSAGING_SOCKET || '', cwd: process.cwd(), session: process.env.CLAMUX_SESSION_ID || '' };

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      { host: '127.0.0.1', port: agentPort(), path, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}, timeout: 70_000 },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          let json = {};
          try {
            json = JSON.parse(text || '{}');
          } catch {
            /* ignore */
          }
          if (res.statusCode >= 400) reject(new Error(json.error || `HTTP ${res.statusCode}`));
          else resolve(json);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? new Error('clamux is not running on this machine (start it with: clamux hub, or clamux agent)') : e));
    if (data) req.end(data);
    else req.end();
  });
}

function qs(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
}

async function main() {
  switch (cmd) {
    case 'peers': {
      const { peers } = await request('GET', '/peers');
      if (!peers.length) return console.log('No other sessions known to clamux.');
      const rows = peers.map((p) => [p.handle, p.status, p.machine, `${p.repo ?? ''}${p.branch ? ' @ ' + p.branch : ''}`, p.issue ?? '', p.title]);
      const widths = [0, 1, 2, 3, 4].map((i) => Math.min(34, Math.max(...rows.map((r) => String(r[i]).length), 4)));
      console.log(['HANDLE', 'STATUS', 'MACHINE', 'REPO @ BRANCH', 'ISSUE', 'TITLE'].map((h, i) => (i < 5 ? h.padEnd(widths[i]) : h)).join('  '));
      for (const r of rows) console.log(r.map((c, i) => (i < 5 ? String(c).slice(0, widths[i]).padEnd(widths[i]) : c)).join('  '));
      return;
    }
    case 'send': {
      const [to, ...words] = rest;
      let text = words.join(' ');
      if (!to || (!text && words[0] !== '-')) throw new Error('usage: clamux-msg send <handle> <message>');
      if (text === '-' || (!text && words[0] === '-')) text = (await readStdin()).trim();
      const r = await request('POST', '/send', { to, text, ...ctx });
      console.log(`→ ${r.to}: ${r.note ?? r.state}`);
      return;
    }
    case 'whoami': {
      const r = await request('GET', `/whoami?${qs(ctx)}`);
      console.log(`${r.title ?? '(untitled)'}\nsession ${r.sessionId} on ${r.machine}\nfolder ${r.cwd}`);
      return;
    }
    default:
      console.log('clamux-msg peers | send <handle> <message> | whoami');
      if (cmd && cmd !== 'help' && cmd !== '--help' && cmd !== '-h') process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`clamux-msg: ${err.message}`);
  process.exitCode = 1;
});
