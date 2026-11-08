import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { stampAppVersion } from './shared/app-footer';

const base = process.env.APP_BASE || '/subwaysForNerds/';
const { version: appVersion } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
export default defineConfig({
  base,
  define: { __APP_VERSION__: JSON.stringify(appVersion) },
  plugins: [react(), {
    name: 'versioned-offline-shell',
    apply: 'build',
    closeBundle() {
      const assets = readdirSync('dist/assets');
      const version = createHash('sha256').update(assets.join('|') + readFileSync('dist/index.html', 'utf8') + readFileSync('public/sw.js', 'utf8')).digest('hex').slice(0, 12);
      const worker = readFileSync('public/sw.js', 'utf8').replace('__BUILD_VERSION__', version)
        .replace('/* __PRECACHE__ */', JSON.stringify(assets.map(name => 'assets/' + name)).slice(1, -1));
      writeFileSync('dist/sw.js', worker);
      writeFileSync('dist/privacy.html', stampAppVersion(readFileSync('dist/privacy.html', 'utf8'), appVersion));
    },
  }],
  server: { proxy: { [base + 'api']: 'http://127.0.0.1:8091' } },
  build: { target: 'es2022' },
});
