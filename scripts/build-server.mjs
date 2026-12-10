// Bundles the whole server side (hub + agent + CLI + plugin files) into dist/clamux.mjs:
// a single file you can copy to another machine and run with `node clamux.mjs agent ...`.
import { build } from 'esbuild';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

function collect(root, base = root, out = {}) {
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) collect(full, base, out);
    else out[path.relative(base, full).split(path.sep).join('/')] = readFileSync(full, 'utf8');
  }
  return out;
}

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
    // the status line script the agent installs as ~/.clamux/statusline.mjs
    __CLAMUX_STATUSLINE__: JSON.stringify(readFileSync('src/agent/statusline.mjs', 'utf8')),
  },
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'none',
  logLevel: 'info',
});
