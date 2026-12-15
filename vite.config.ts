import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const hubPort = Number(process.env.CLAMUX_PORT ?? 7370);

export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/ws': { target: `ws://127.0.0.1:${hubPort}`, ws: true },
      '/api': { target: `http://127.0.0.1:${hubPort}` },
    },
  },
  build: {
    outDir: fileURLToPath(new URL('./dist/web', import.meta.url)),
    emptyOutDir: true,
    license: true, // dist/web/.vite/license.md: build-server.mjs puts it into clamux.mjs
    chunkSizeWarningLimit: 1500,
  },
});
