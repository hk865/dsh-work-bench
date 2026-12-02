import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathBoundary, WORKSPACE_DENIED_PREFIXES } from '../src/index.js';

describe('PathBoundary', () => {
  let root: string;
  let outsideDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-wb-pb-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'dsh-wb-outside-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, '.git'), { recursive: true });
    await mkdir(join(root, '.workbench/local'), { recursive: true });
    await writeFile(join(root, 'src/hello.ts'), 'export const hello = "world";\n', 'utf8');
    await writeFile(join(root, 'src/big.txt'), 'a'.repeat(512), 'utf8');
    await writeFile(join(root, 'src/bin.dat'), Buffer.from([0x01, 0x00, 0x02]));
    await writeFile(join(root, 'src/bad-utf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
    await writeFile(join(root, '.env'), 'SECRET=123\n', 'utf8');
    await writeFile(join(root, '.git/config'), '[core]\n', 'utf8');
    await writeFile(join(root, '.workbench/local/state.json'), '{}\n', 'utf8');
    await writeFile(join(outsideDir, 'secret.txt'), 'top-secret\n', 'utf8');
    await symlink(join(outsideDir, 'secret.txt'), join(root, 'src/escape.txt'));
    await symlink(outsideDir, join(root, 'linked-dir'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it('rejects traversal, absolute paths, and denied prefixes with kernel codes', async () => {
    const boundary = await PathBoundary.create(root, {
      deniedPrefixes: WORKSPACE_DENIED_PREFIXES,
      maxFileBytes: 256,
    });

    expect(boundary.isAllowedPath('src/hello.ts')).toBe(true);
    expect(boundary.isAllowedPath('../outside.txt')).toBe(false);
    expect(boundary.isAllowedPath('/etc/passwd')).toBe(false);
    expect(boundary.isAllowedPath('.git/config')).toBe(false);
    expect(boundary.isAllowedPath('.env')).toBe(false);
    expect(boundary.isAllowedPath('.workbench/local/state.json')).toBe(false);

    await expect(boundary.read('../outside.txt', 256)).rejects.toMatchObject({ code: 'invalid_path' });
    await expect(boundary.read('.git/config', 256)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(boundary.read('.env', 256)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(boundary.read('.workbench/local/state.json', 256)).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('blocks symlinks, oversized files, binary files, invalid utf-8, missing files, and directories', async () => {
    const boundary = await PathBoundary.create(root, {
      deniedPrefixes: WORKSPACE_DENIED_PREFIXES,
      maxFileBytes: 256,
    });

    await expect(boundary.read('src/escape.txt', 256)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(boundary.read('linked-dir/secret.txt', 256)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(boundary.read('src/big.txt', 256)).rejects.toMatchObject({ code: 'too_large' });
    await expect(boundary.read('src/bin.dat', 256)).rejects.toMatchObject({ code: 'binary_file' });
    await expect(boundary.read('src/bad-utf8.txt', 256)).rejects.toMatchObject({ code: 'invalid_encoding' });
    await expect(boundary.read('src/missing.ts', 256)).rejects.toMatchObject({ code: 'not_found' });
    await expect(boundary.read('src', 256)).rejects.toMatchObject({ code: 'not_file' });

    const ok = await boundary.read('src/hello.ts', 256);
    expect(ok.content).toContain('hello');
    expect(ok.byteLength).toBeGreaterThan(0);
    expect(ok.revision).toMatch(/^[a-f0-9]{64}$/);
  });

  it('lists only safe non-denied regular files and preserves error codes in readMany', async () => {
    const boundary = await PathBoundary.create(root, {
      deniedPrefixes: WORKSPACE_DENIED_PREFIXES,
      maxFileBytes: 256,
    });

    const listed = await boundary.listFiles(100);
    expect(listed.truncated).toBe(false);
    expect(listed.paths).toEqual(['src/bad-utf8.txt', 'src/big.txt', 'src/bin.dat', 'src/hello.ts']);

    const batch = await boundary.readMany(['src/hello.ts', 'src/missing.ts', '.env', 'src/big.txt'], 256);
    expect(batch[0]).toMatchObject({ ok: true, file: { content: 'export const hello = "world";\n' } });
    expect(batch[1]).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(batch[2]).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    expect(batch[3]).toMatchObject({ ok: false, error: { code: 'too_large' } });
  });
});
