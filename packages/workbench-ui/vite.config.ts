import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  base: '/workbench/',
  build: {
    outDir: '../dist/client',
    emptyOutDir: true,
  },
});
