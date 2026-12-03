/**
 * The task automation policy (C8; Host setting `automation`): the start-up positions, the policy shape and its
 * defaults and bound. Kept apart from `task-requeue.ts` (which re-exports every name) because that file reaches
 * `node:crypto` through `fingerprint.ts`, and the browser settings page reads these values.
 */

/** The three start-up positions: auto re-drives, ask lists and waits, off only reconciles. */
export const RESUME_ON_STARTUP_MODES = ['auto', 'ask', 'off'] as const;
export type ResumeOnStartupMode = 'auto' | 'ask' | 'off';
export type TaskAutomationPolicyV1 = {
  schemaVersion: 1;
  /** Integer 0..MAX_AUTO_REWORK_LIMIT; 0 forbids counted automatic rework. */
  autoReworkLimit: number;
  /** What a Host start does with the Goals it interrupted (LA-6). */
  resumeOnStartup: ResumeOnStartupMode;
};
export const DEFAULT_AUTO_REWORK_LIMIT = 3;
export const MAX_AUTO_REWORK_LIMIT = 10;
export const DEFAULT_TASK_AUTOMATION_POLICY: Readonly<TaskAutomationPolicyV1> = Object.freeze({
  schemaVersion: 1, autoReworkLimit: DEFAULT_AUTO_REWORK_LIMIT, resumeOnStartup: 'ask',
});
