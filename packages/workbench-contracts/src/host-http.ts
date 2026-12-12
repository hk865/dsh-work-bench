/**
 * The local Host's HTTP transport contract shared by the Host and the browser
 * workbench (frontend-2026-11 foundation C1, ruling 2): the URL prefixes, the
 * token header/meta/placeholder, the bootstrap reply, the change-stream frames,
 * the core route names and the closed table of workbench pages.
 *
 * Constants and types only, and every import is `import type`, so the browser
 * bundle can value-import this file without pulling `node:crypto` in. The
 * per-route request/response aliases stay in `src/app/core-http-types.ts`: they
 * are derived from the owner ports and are not moved here.
 */
import type { MaterialSourceScope } from './material-access.js';
import type { AdoptInitialArchitectureInput } from './architecture-catalog.js';
import type { PlanRevisionDraft } from './plan.js';
import type { RoleConfigurationRef } from './core/identity.js';
import type { RoleBindingRefV1 } from './dispatch.js';
import type { RuntimeBudget } from './runtime-budget.js';
import type { QueryJobIntentV1 } from './query-job.js';

// ---------------------------------------------------------------------------
// Transport constants
// ---------------------------------------------------------------------------

export const PLATFORM_TOKEN_HEADER = 'x-platform-token';
/** Literal placeholder the static build ships; `server.ts` substitutes it per
 * response and never writes the real token back to disk. */
export const PLATFORM_TOKEN_PLACEHOLDER = '__PLATFORM_TOKEN__';
/** E3-2 ruling item 4: the `<meta name>` a served page carries its per-response token under. */
export const PLATFORM_TOKEN_META_NAME = 'platform-token';
export const WORKBENCH_PATH = '/workbench/';
export const CORE_API_PREFIX = '/workbench/api/real/core/';
export const SETTINGS_API_PREFIX = '/workbench/api/real/settings/';
export const BOOTSTRAP_SUFFIX = 'bootstrap';
/** `GET ${CORE_API_PREFIX}${CHANGES_SUFFIX}` is the change-notification stream
 * (task E). Like bootstrap it is a GET transport endpoint served by
 * `server.ts`, not a row of the POST route table. */
export const CHANGES_SUFFIX = 'changes';
/** The SSE resume header; its value is the last commit cursor the page saw. */
export const LAST_EVENT_ID_HEADER = 'last-event-id';

/** The project/workspace navigation scope. It is a real domain scope, not a
 * second source of Project/Workspace registration truth. */
export type CoreScope = MaterialSourceScope;

// ---------------------------------------------------------------------------
// Workbench pages
// ---------------------------------------------------------------------------

/**
 * The one closed table of workbench pages (ruling 3, the address table of the
 * frontend-2026-11 README): the page name (also the old `from` value), the
 * lowercase route segment under `WORKBENCH_PATH`, and the frozen board file of
 * the coexistence period. The Host's index fallback and the front end's route
 * table are both generated from it; a segment never contains `/`.
 */
export const WORKBENCH_PAGES = [
  { page: 'Main', route: 'main', legacyFile: 'Main.dc.html' },
  { page: 'TaskMap', route: 'tasks', legacyFile: 'TaskMap.dc.html' },
  { page: 'Plan', route: 'plan', legacyFile: 'Plan.dc.html' },
  { page: 'Decide', route: 'decide', legacyFile: 'Decide.dc.html' },
  { page: 'Done', route: 'done', legacyFile: 'Done.dc.html' },
  { page: 'Member', route: 'member', legacyFile: 'Member.dc.html' },
  { page: 'Chain', route: 'chain', legacyFile: 'Chain.dc.html' },
  { page: 'Goals', route: 'goals', legacyFile: 'Goals.dc.html' },
  { page: 'ArchOverview', route: 'architecture', legacyFile: 'ArchOverview.dc.html' },
  { page: 'Settings', route: 'settings', legacyFile: 'Settings.dc.html' },
] as const;
export type WorkbenchPage = (typeof WORKBENCH_PAGES)[number];

// ---------------------------------------------------------------------------
// Bootstrap (`GET /api/real/core/bootstrap`)
// ---------------------------------------------------------------------------

/** `GET /api/real/core/bootstrap` omits root, authorization predicate and every
 * technical handle. `review` is whatever trusted startup configuration
 * supplied; the Host never scans the ledger to synthesize it. */
export type BootstrapWorkspace = {
  scope: CoreScope;
  name: string;
  /** 仅工作区相对路径展示所需的工作区根目录（polish.md 第 6 条）。 */
  root?: string;
  workspaceRevision: number;
  /** Display-only capability flags for the cold-start UI. Absence means the
   * capability is NOT granted; no root, prefix list or permission predicate is
   * ever published. */
  writeAllowed?: boolean;
  commandsAllowed?: boolean;
};

export type ReviewCompletionPolicy = {
  policyId: string;
  contentRevision: number;
  /** `CompletionPolicyContentV1` kept structural so the DTO stays pure JSON. */
  content: Record<string, unknown>;
};
export type ReviewGoal = { goalId: string; objective: string };
export type ReviewArchitecture = AdoptInitialArchitectureInput;
export type ReviewPlan = {
  planId: string;
  goalId: string;
  draft: PlanRevisionDraft;
  reasonText: string;
};

/** Trusted startup choice material for the R6.1b "create Session" form. It is
 * only a label plus an EXISTING `RoleConfigurationRef` for one configured
 * scope: it is not a new Role registry, does not authorize anything, and does
 * not replace the domain Role validation. A deployment without entries can
 * still list/read existing Sessions, messages and history. */
export type ReviewSessionRole = {
  scope: CoreScope;
  label: string;
  role: RoleConfigurationRef;
};

export type BootstrapReviewMaterial = {
  notes?: string;
  policies?: ReviewCompletionPolicy[];
  goals?: ReviewGoal[];
  architectures?: ReviewArchitecture[];
  plans?: ReviewPlan[];
  sessionRoles?: ReviewSessionRole[];
};

/** Safe display projection of the frozen startup execution configuration. It
 * excludes every runtime binding, grant, model/baseUrl/options, environment
 * variable name, secret, root and client. It only helps a user choose a legal
 * profile and confers no domain permission; an unconfigured Host publishes empty
 * arrays and never scans the ledger for one. */
export type BootstrapExecutionQueryProfile = {
  id: string;
  label: string;
  scope: CoreScope;
  sessionRole: RoleConfigurationRef;
  roleBinding: RoleBindingRefV1;
  runtimeBudget: RuntimeBudget;
  budget: QueryJobIntentV1['budget'];
  consumerId: string;
};
export type BootstrapExecution = {
  queryProfiles: BootstrapExecutionQueryProfile[];
  workflowScopes: CoreScope[];
};

export type BootstrapResponse = {
  workspaces: BootstrapWorkspace[];
  review: BootstrapReviewMaterial | null;
  execution: BootstrapExecution;
  /** Task E: the change-feed head (the Host sequence id `h…`; null before the
   * first commit notice) when the Host answered `GET bootstrap`. Absent when the
   * Host publishes no change stream, and in the settings `workspaces/open` reply. */
  changesHead?: string | null;
};

// ---------------------------------------------------------------------------
// Task E change stream (`GET /api/real/core/changes`, text/event-stream).
//
// The stream carries CHANGE NOTIFICATIONS only, never domain data: the page
// re-reads the affected resources through the ordinary POST routes. A notice
// derived from a RecordStore commit carries the Host's next sequence number as
// its SSE `id`, so `Last-Event-ID` resumes from the Host's order; its data names
// the project and that project store's own commit cursor. Notices of the two
// Host in-memory handle owners (collaboration driver, command handles) have no
// `id`; a page re-reads its live handles after any reconnect instead.
// ---------------------------------------------------------------------------

/** `stopping` is a requested stop that has not been observed as settled yet.
 * A `settled` handle keeps its output and its real exit/timed-out facts. */
export type WorkbenchCommandState = 'running' | 'stopping' | 'settled';

/** Coarse resource families. `driver`/`command` are the in-memory Host handles;
 * every other kind is derived from the aggregate types a commit touched. */
export type ChangeKind =
  | 'project' | 'goals' | 'tasks' | 'executions' | 'sessions' | 'messages' | 'queries' | 'architecture'
  | 'other' | 'driver' | 'command';

/** The SSE event names. `ready` opens every connection; `reset` means the
 * missed notices cannot be replayed and everything shown must be re-read. */
export type ChangeEventName = 'ready' | 'change' | 'reset';

/** `change` data. `projectId` is the one project the notice belongs to;
 * `cursor` is that project store's commit cursor for a commit notice and, for a
 * driver/command notice, only that store's current head for information.
 * `projects` is `[projectId]`; workspace ids are not part of most aggregate
 * refs, so a page matches commit notices by project. */
export type ChangeNotice = {
  projectId: string;
  cursor: string | null;
  kinds: ChangeKind[];
  projects: string[];
  /** Driver/command notices name the exact handle scope. */
  scope?: CoreScope;
  /** Driver notice: the Goal whose handle (or a sibling handle) moved. */
  goalId?: string;
  taskId?: string | null;
  /** Command notice: the handle and its new state. */
  commandId?: string;
  state?: WorkbenchCommandState;
};

/** `ready` data: the Host head (`h…`) at connect time, the same value as `changesHead` (null before the first
 * commit notice). */
export type ChangeReady = { cursor: string | null };

export type ChangeResetReason = 'cursor_invalid' | 'cursor_unknown' | 'cursor_too_old' | 'head_unknown';
/** `reset` data. */
export type ChangeReset = { cursor: string | null; reason: ChangeResetReason };

// ---------------------------------------------------------------------------
// Core route names (`POST /api/real/core/<suffix>`)
// ---------------------------------------------------------------------------

/** Body kinds. GraphWrite routes keep the domain `{input,meta}` envelope;
 * `source/capture` is an explicit action but is NOT a GraphWrite, matching the
 * real `WorkspaceCapturePort.captureSourceChanges` parameter. */
export type CoreRouteKind = 'graph_write' | 'plain';

/** Every published core route suffix. `CoreRouteSuffix` is declared ONLY here;
 * `src/app/core-routes.ts` adds the table rows, binding types and dispatch cases. */
export type CoreRouteSuffix =
  | 'controls/submit' | 'controls/read' | 'controls/deliver' | 'executions/start'
  | 'projects/create'
  | 'workspaces/register'
  | 'workspaces/exploration/stop'
  | 'workspaces/exploration/continue'
  | 'workspaces/exploration/deepen'
  | 'completion-policies/install'
  | 'completion-policies/activate'
  | 'completion-policies/read'
  | 'goals/create'
  | 'goals/accept-partial'
  | 'goals/read'
  | 'goals/binding'
  | 'architecture/adopt-initial'
  | 'architecture/revise'
  | 'architecture/read'
  | 'architecture/proposals/read'
  | 'architecture/proposal-batch-files'
  | 'architecture/semantic-links'
  | 'architecture/semantic-flows'
  | 'architecture/semantic-links/check'
  | 'architecture/capture'
  | 'architecture/query'
  | 'architecture/compare'
  | 'architecture/compare-formal'
  | 'architecture/impact'
  | 'plans/propose'
  | 'plans/apply'
  | 'plans/proposal'
  | 'tasks/query'
  | 'files/read'
  | 'files/list'
  | 'source/capture'
  | 'source/query'
  | 'sessions/find'
  | 'sessions/read'
  | 'sessions/operation'
  | 'runtime/capabilities'
  | 'sessions/create'
  | 'sessions/history'
  | 'sessions/archive'
  | 'sessions/reactivate'
  | 'sessions/link'
  | 'modules/assign-maintainer'
  | 'messages/send'
  | 'messages/inbox'
  | 'messages/read'
  | 'messages/body'
  | 'messages/outbox'
  | 'messages/withdraw'
  | 'messages/view'
  | 'messages/inbox-view'
  | 'messages/apply'
  | 'messages/forward'
  | 'waits/dispose'
  | 'workspaces/registration'
  | 'queries/submit'
  | 'queries/ask'
  | 'queries/read'
  | 'queries/claim'
  | 'queries/prepare'
  | 'queries/start'
  | 'queries/observe'
  | 'queries/cancel'
  // Node-level review (121-45): the person's commit or acknowledgement of one reviewed node.
  | 'nodes/commit'
  | 'nodes/rework'
  // Delivery (121-45): the delivery page's read and the person's one acceptance write.
  | 'goals/delivery'
  | 'goals/accept-delivery'
  | 'queries/answer'
  | 'materials/open'
  | 'workflow/goal-input'
  | 'workflow/advance'
  | 'workflow/consultation'
  | 'workflow/waits'
  | 'workflow/driver-start'
  | 'workflow/driver-read'
  | 'workflow/driver-stop'
  | 'executions/read'
  | 'executions/history'
  // SHT-2 (121-112): the in-memory running-command read.
  | 'executions/running-commands'
  // MVP UI connection: bounded execution list, narrow project read, Kernel
  // workspace CAS save/compare and the explicit command handles.
  | 'executions/list'
  | 'projects/read'
  // KLS-3a: the project's checkout lines (`{ workspaceId? }` -> `{ lines }`, oldest first).
  | 'workspaces/lines'
  | 'files/save'
  | 'files/compare'
  | 'files/uncommitted'
  | 'files/external-symbols'
  | 'commands/start'
  | 'commands/read'
  | 'commands/stop'
  // NET-B (decision 121-112): one Run's command hosts, `{ subject }` -> the record or null.
  | 'network/read'
  // A.2 step 5.4 (D-3, C1, C3): the operator requeue/continue and the
  // continuation brief pinned to a requeue Run.
  | 'tasks/requeue'
  | 'tasks/hold/release'
  | 'executions/brief'
  // M5-D: export reconstructed trajectory & eval bundle (json / jsonl).
  | 'traces/export'
  // P1 (decision 121-147): one Work Run's or Query round's steps (think/read/edit/command/message/tool).
  | 'executions/steps'
  // R-P1 (E4): the frozen prompt record, read without texts unless the caller asks.
  | 'executions/prompt-record'
  // A.2 step 5.5 (G7): the Goal pause/resume/cancel with its per-Run fan-out,
  // and the Goal display reduction (GOAL-17..30 with runStops).
  | 'goals/control'
  | 'goals/display'
  // A.2 step 5.6 (RUN-22, QRR-06, L-1): the operator's attestation of an
  // unknown end, only through the Host holding the instance lease; and the
  // Host's own instance lease and start-up reconcile report (§12.1 step 7).
  | 'executions/resolve-unknown'
  | 'queries/resolve-unknown'
  | 'host/reconcile-report'
  // A.2 step 5.9 (C5, VR-14): the operator's "重新检查" (work) / "重新验收"
  // (gate): a successor round of a finalized non-PASS chain head, or its
  // committed policy refusal.
  | 'verification/reverify'
  // UI1: one formal round, its subject chain and the adopted Plan's delivery read.
  | 'verification/round'
  | 'verification/installed-checks'
  // Slice 1 (spec §4.4, §0.2 L5): the Session facts, corrections and archive suffixes.
  | 'sessions/archive-line'
  | 'sessions/archive-continue'
  | 'sessions/archive-release'
  | 'sessions/facts'
  | 'sessions/successors'
  | 'sessions/executions'
  | 'sessions/queries'
  | 'sessions/transfer-responsibility'
  | 'tasks/archive-state'
  | 'anomalies/list'
  // K3 (§2 L7, §4): the read-only review lookup, by record ref or original Run.
  | 'unknown-call-reviews/read'
  | 'unknown-call-reviews/list'
  | 'unknown-call-reviews/hold'
  | 'unknown-call-reviews/release-hold'
  | 'messages/undelivered-replies'
  // Slice 3: the two public read-only graph routes.
  | 'graph/look'
  | 'graph/find'
  // Slice 5 §4.5: Goal settings/order/conflicts, per-request candidates, the
  // decision queue/card/answer/application, the notice cursor and the user send.
  | 'goals/settings'
  | 'goals/settings/set'
  | 'goals/reorder'
  | 'goals/conflicts'
  | 'goals/list'
  | 'plans/request-candidate'
  | 'plans/abandon'
  | 'decisions/queue'
  | 'decisions/card'
  | 'decisions/candidate-card'
  | 'decisions/answer'
  | 'decisions/application'
  | 'decisions/notices/seen'
  // Slice 2B L15: the six activity/timeline routes. All are `plain`; only the
  // human-only range backfill performs a write (the Workflow operation).
  | 'activity/calendar'
  | 'activity/runs'
  // Spec L16: the per-Query view beside the per-Run view.
  | 'activity/queries'
  | 'activity/track'
  | 'tasks/timeline'
  | 'activity/backfill'
  // Slice 2C (spec §2, L13): the line reads, the Host conversation page and the
  // two node-detail reads, plus the one graph_write pin route.
  | 'lines/list'
  | 'lines/archived'
  | 'lines/read'
  | 'lines/page'
  | 'lines/pin'
  | 'graph/hover'
  | 'graph/detail'
  // Slice 4C C1.4 (spec §2/L15/L19): the person's notes and the two version lists.
  | 'notes/list'
  | 'notes/read'
  | 'notes/write'
  | 'notes/withdraw'
  | 'notes/review'
  | 'plans/versions'
  | 'architecture/versions'
  // L8 (book ruling 8): the one public observation state with computed pending.
  | 'architecture/observation-state'
  // UI1 A3/A25/A5: the file/module search and the live-Run work set.
  | 'architecture/find'
  | 'architecture/work-scope'
  // The current Goal's actually changed files, summed by module.
  | 'architecture/change-scope'
  // The four person-only request commands.
  | 'requests/submit'
  | 'requests/route'
  | 'requests/select-idea'
  | 'requests/ask'
  // D49-09: the target's current secretary, read before a request is sent.
  | 'requests/recipient'
  // The main conversation's read and one request's read with its cards.
  | 'main/read'
  | 'requests/read'
  // The two secretary lifecycle commands: the person's handoff to a successor line and the manual archive of a
  // secretary with one choice per open request. Both stay internal in the public key list.
  | 'secretaries/handoff'
  | 'secretaries/archive'
  // The project role limits (read/set) and the project role-line allocation read.
  | 'projects/role-limits'
  | 'projects/role-limits/set'
  | 'role-lines/allocation'
  // O1b: open a role line, change its scope, read the role-line operations; O5b: read the role lines.
  | 'role-lines/open' | 'role-lines/change-scope' | 'role-lines/operations' | 'role-lines/read'
  // The project's autonomy rules: the read and the three person-only writes.
  | 'autonomy-rules' | 'autonomy-rules/create' | 'autonomy-rules/revoke' | 'autonomy-rules/update'
  // The project's Goal adviser queue read and its two person writes.
  | 'goals/adviser-queue' | 'goals/adviser-queue/reorder' | 'goals/adviser-queue/assign'
  // §3.6 item 5: the Goal card's three-version read, the one Goal read of the release/dispatch chain.
  | 'goals/dispatch-basis'
  // The person's overlap-gate release and the Goal's gate page.
  | 'goals/overlap-release'
  | 'goals/overlap-gates'
  // The two person-only Goal-card commands, the copy preview and the person-only initialization adoption.
  | 'goals/confirm-draft'
  | 'goals/copy-draft'
  | 'goals/copy-confirm'
  | 'initialization/adopt'
  // KLS-2c: a knowledge notice's recovery items and the person's recovery of one.
  | 'knowledge/recover' | 'knowledge/recovery-items' | 'knowledge/problems'
  // The knowledge directory's git status and the person's commit of it (kls-design §2.2.11).
  | 'knowledge/status' | 'knowledge/commit';
