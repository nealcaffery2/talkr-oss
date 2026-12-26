import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The package is ESM, so `__dirname` does not exist here.
const dir = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * Point the build at your own servers without editing source:
 *   VITE_TALKR_API_URL   default API; its origin is added to host_permissions
 *   VITE_TALKR_WEB_URL   web app, for "Forgot password?"
 *   VITE_CLOZR_APP_URL   where "Open in CLOZR" goes
 */
const apiPermission = {
  name: 'talkr-api-permission',
  closeBundle() {
    if (!process.env.VITE_TALKR_API_URL) return;
    const file = dir('./dist/manifest.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { host_permissions: string[] };
    // A match pattern has no port: "https://host/*" covers every port.
    const api = new URL(process.env.VITE_TALKR_API_URL);
    const pattern = `${api.protocol}//${api.hostname}/*`;
    if (!manifest.host_permissions.includes(pattern)) manifest.host_permissions.push(pattern);
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  },
};

/**
 * Four entry points, three of them pages:
 *   popup.html      the 400×620 dialer (design 1a)
 *   sidepanel.html  the 400×780 call console (design 1b)
 *   offscreen.html  the Twilio Device's home — see src/offscreen
 *   service-worker  MV3 background, kept at a fixed filename for the manifest
 *
 * MV3 forbids remote code, so everything is bundled; no chunk hashing on the
 * entries, because the manifest and the offscreen API name these files.
 */
export default defineConfig({
  plugins: [react(), apiPermission],
  resolve: {
    alias: { '@': dir('./src') },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome116',
    rollupOptions: {
      input: {
        popup: dir('./popup.html'),
        sidepanel: dir('./sidepanel.html'),
        offscreen: dir('./offscreen.html'),
        mic: dir('./mic.html'),
        'service-worker': dir('./src/background/service-worker.ts'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
