/**
 * The four role-line duties and their default per-project limits. Kept apart from `role-lines.ts` (which re-exports
 * every name) because that file reaches `node:crypto` through `fingerprint.ts`, and the browser settings page reads
 * these values.
 */

export const ROLE_LINE_DUTIES = ['secretary', 'adviser', 'scribe', 'executor'] as const;
export type RoleLineDutyV1 = (typeof ROLE_LINE_DUTIES)[number];
export const ROLE_LINE_DEFAULT_LIMITS = { open: { secretary: 8, adviser: 8, scribe: 4, executor: 16 },
  running: { secretary: 4, adviser: 4, scribe: 2, executor: 8 } };
