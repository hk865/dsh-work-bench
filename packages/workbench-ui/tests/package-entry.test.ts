import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import * as source from '../src/index.js';
import * as built from '@dsh-workbench/workbench-ui';
import * as server from '@dsh-workbench/workbench-server';

it('keeps the UI plugin identity, asset root and legacy server exports in both entries', () => {
  const client = fileURLToPath(new URL('../dist/client', import.meta.url));
  for (const entry of [source, built]) {
    expect(entry.name).toBe('dsh-workbench-ui');
    expect(entry.resolveDefaultPublicDir()).toBe(client);
    expect(entry.apply).not.toBe(server.apply);
    expect(entry.startStandaloneWorkbenchServer).not.toBe(server.startStandaloneWorkbenchServer);
    for (const key of Object.keys(server)) {
      expect(entry).toHaveProperty(key);
    }
  }
});

it('bundles the full contracts entry with the SPA Node builtin guard', async () => {
  const { build } = await import('vite');
  const result = await build({
    configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    logLevel: 'silent',
    build: {
      write: false,
      manifest: false,
      sourcemap: false,
      lib: {
        entry: fileURLToPath(import.meta.resolve('@dsh-workbench/workbench-contracts')),
        formats: ['es'],
      },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  expect(outputs.some(bundle => 'output' in bundle && bundle.output.some(
    chunk => chunk.type === 'chunk' && chunk.exports.includes('sha256Hex'),
  ))).toBe(true);
});
