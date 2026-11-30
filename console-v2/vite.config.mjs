import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: directory,
  plugins: [vue()],
  base: '/console-v2/',
  build: {
    outDir: path.resolve(directory, '../public/console-v2'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 8789,
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
});
