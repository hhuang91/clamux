// Bundles everything (hub + agent + CLI + plugin files + the built UI) into dist/clamux.mjs: a
// single file that runs anywhere Node does (`node clamux.mjs hub`, `node clamux.mjs agent ...`),
// and what a GitHub release carries. Build the UI first (npm run build does both).
import { build } from 'esbuild';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

function collect(root, read = (buf) => buf.toString('utf8'), base = root, out = {}) {
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) collect(full, read, base, out);
    else out[path.relative(base, full).split(path.sep).join('/')] = read(readFileSync(full));
  }
  return out;
}

// the UI: path -> text, or { b64 } for what is not text (the fonts)
const WEB = 'dist/web';
function embed(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return { b64: buf.toString('base64') };
  }
}
const web = existsSync(`${WEB}/index.html`) ? collect(WEB, embed) : {};
const webLicenses = web['.vite/license.md'];
delete web['.vite/license.md'];
if (!Object.keys(web).length) console.warn('dist/web is missing: this clamux.mjs has no UI (run npm run build)');

await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'dist/clamux.mjs',
  banner: {
    js: "import { createRequire as __clamuxCreateRequire } from 'node:module'; const require = __clamuxCreateRequire(import.meta.url);",
  },
  define: {
    __CLAMUX_VERSION__: JSON.stringify(pkg.version),
    __CLAMUX_PLUGIN_FILES__: JSON.stringify(collect('plugin')),
    __CLAMUX_WEB_FILES__: JSON.stringify(web),
    // the status line script the agent installs as ~/.clamux/statusline.mjs
    __CLAMUX_STATUSLINE__: JSON.stringify(readFileSync('src/agent/statusline.mjs', 'utf8')),
  },
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'none',
  logLevel: 'info',
});

// The licenses of what is bundled must travel with it: as a comment at the end of the file.
const notices = [
  `clamux ${pkg.version}, https://github.com/hhuang91/clamux, Apache License 2.0:\n\n${readFileSync('LICENSE', 'utf8')}`,
  `ws (bundled in the server), MIT:\n\n${readFileSync('node_modules/ws/LICENSE', 'utf8')}`,
  `Bundled in the UI (font):\n\n${readFileSync('web/src/fonts/LICENSE-ComicShannsMono.md', 'utf8')}`,
  ...(webLicenses ? [`Bundled in the UI:\n\n${webLicenses}`] : []),
].join(`\n\n${'-'.repeat(80)}\n\n`);
appendFileSync('dist/clamux.mjs', `\n/*!\n${notices.replaceAll('*/', '* /')}\n*/\n`);
