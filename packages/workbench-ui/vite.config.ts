import { isBuiltin } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

/** 禁止 Node 内置模块（如 node:crypto）打入浏览器产物，构建期直接报错阻断。 */
function noNodeBuiltins(): Plugin {
  return {
    name: 'no-node-builtins',
    enforce: 'pre',
    resolveId(source, importer) {
      if (isBuiltin(source) || source.startsWith('node:')) {
        throw new Error(`browser bundle imports ${source} (from ${importer ?? '?'})`);
      }
      return null;
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('./src/web', import.meta.url)),
  base: '/workbench/',
  plugins: [noNodeBuiltins(), react()],
  build: {
    outDir: fileURLToPath(new URL('./dist/client', import.meta.url)),
    emptyOutDir: true,
    manifest: true,
    sourcemap: true,
    assetsDir: 'assets',
    target: 'es2022',
  },
});
