import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  base: './',
  build: {
    outDir: path.resolve(__dirname, '../cmd/shnu-campus-run/frontend/dist'),
    emptyOutDir: true,
    target: 'es2022',
    minify: 'esbuild',
  },
});
