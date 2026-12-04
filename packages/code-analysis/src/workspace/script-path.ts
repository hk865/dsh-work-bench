import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolve a Python analyzer helper script under `packages/code-analysis/scripts/` from either `src/` or `dist/`. */
export function queryScriptPath(
  scriptName: 'python-source-query.py' | 'cpp-source-query.py' | 'python-symbol-signatures.py',
): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  const twoUp = resolve(dir, '../../scripts', scriptName);
  if (existsSync(twoUp)) return twoUp;
  const threeUp = resolve(dir, '../../../scripts', scriptName);
  if (existsSync(threeUp)) return threeUp;
  return twoUp;
}
