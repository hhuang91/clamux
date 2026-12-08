#!/usr/bin/env node
// `npm link` / `npm i -g .` entry point. Build first: npm run build
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../dist/clamux.mjs', import.meta.url));
if (!existsSync(bundle)) {
  console.error('clamux is not built yet: run `npm run build` in the clamux folder.');
  process.exit(1);
}
await import(new URL('../dist/clamux.mjs', import.meta.url).href);
