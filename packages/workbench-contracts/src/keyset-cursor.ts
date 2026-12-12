import { isRecord } from './validation/common.js';

/**
 * An ordered lookup's page cursor, bound to one Goal (`null`: the workspace page). `after` is the page's `next`
 * (`src/core/record-store/lookup-ports.ts:64`) as it came. Its `order` is the store's `OrderedLookupValue` (`:45`)
 * written out, because `src/contracts/` imports no `src/core` file (`src/contracts/README.md:6`).
 */
export type KeysetCursorV1 = { v: 1; goalId: string | null; after: { order: string | number; refKey: string } };

/** base64url of the cursor's JSON. */
export function encodeKeysetCursor(goalId: string | null, after: KeysetCursorV1['after']): string {
  const cursor: KeysetCursorV1 = { v: 1, goalId, after };
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** `after` as written, or `null` when `raw` is not base64url JSON, its `v` is not 1, or its `goalId` is not
 *  `goalId`. */
export function decodeKeysetCursor(raw: string, goalId: string | null): KeysetCursorV1['after'] | null {
  let parsed: unknown;
  try {
    const binary = atob(raw.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed['v'] !== 1 || parsed['goalId'] !== goalId) return null;
  return parsed['after'] as KeysetCursorV1['after'];
}
