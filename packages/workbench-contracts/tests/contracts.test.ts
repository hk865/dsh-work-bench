import { describe, expect, it } from 'vitest';
import {
  BOOTSTRAP_SUFFIX,
  CORE_API_PREFIX,
  CanonicalJsonError,
  WORKBENCH_PAGES,
  WORKBENCH_PATH,
  canonicalJson,
  isSafeProjectPath,
  isSafeWorkspaceRelativePath,
  lineKeyOf,
  splitWorkspacePath,
} from '../src/index.js';
import { PLATFORM_TOKEN_HEADER, PLATFORM_TOKEN_META_NAME } from '../src/host-http.js';

describe('@dsh-workbench/workbench-contracts', () => {
  it('canonicalJson produces deterministic JCS output and rejects non-finite numbers', () => {
    expect(canonicalJson({ b: 2, a: [true, null, 'hi'] })).toBe('{"a":[true,null,"hi"],"b":2}');
    expect(() => canonicalJson(Number.NaN)).toThrow(CanonicalJsonError);
  });

  it('exposes consistent HTTP route and token constants', () => {
    expect(WORKBENCH_PATH).toBe('/workbench/');
    expect(CORE_API_PREFIX).toBe('/workbench/api/real/core/');
    expect(BOOTSTRAP_SUFFIX).toBe('bootstrap');
    expect(PLATFORM_TOKEN_HEADER).toBe('x-platform-token');
    expect(PLATFORM_TOKEN_META_NAME).toBe('platform-token');
    expect(WORKBENCH_PAGES.length).toBeGreaterThan(0);
  });

  it('validates workspace-relative and project-prefixed paths safely', () => {
    expect(isSafeWorkspaceRelativePath('src/index.ts')).toBe(true);
    expect(isSafeWorkspaceRelativePath('../secret')).toBe(false);
    expect(isSafeProjectPath('/@ws:docs/README.md')).toBe(true);
    expect(splitWorkspacePath('/@ws:docs/README.md')).toEqual({ workspaceId: 'docs', path: 'README.md' });
    expect(lineKeyOf('main', '/repo/main')).toBe('["main","/repo/main"]');
  });
});

it('preserves SHA-256, UTF-8 sizes and base64url cursors across runtimes', async () => {
  const { sha256Hex, artifactBodyDigest, artifactBodySize, encodeKeysetCursor, decodeKeysetCursor } =
    await import('../src/index.js');
  const { createHash } = await import('node:crypto');
  const text = '中文 / 🧪 + \u0000';
  const digest = createHash('sha256').update(text).digest('hex');
  expect(sha256Hex(text)).toBe(digest);
  expect(artifactBodyDigest(text)).toBe(digest);
  expect(artifactBodySize(text)).toBe(Buffer.byteLength(text));
  const after = { order: 42, refKey: text };
  const legacy = Buffer.from(JSON.stringify({ v: 1, goalId: text, after })).toString('base64url');
  expect(encodeKeysetCursor(text, after)).toBe(legacy);
  expect(decodeKeysetCursor(legacy, text)).toEqual(after);
  expect(decodeKeysetCursor(legacy, null)).toBeNull();
  expect(decodeKeysetCursor('!', text)).toBeNull();
});
