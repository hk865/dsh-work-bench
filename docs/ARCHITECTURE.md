# `dsh-workbench` Architecture & Upstream Contract Alignment

> Status: **M0 Source-Verified Baseline** — Every upstream file path, symbol name, config key, SQL DDL statement, and line reference in this document was verified directly against `/home/hyh001/projects/agent-platform/refs/deepseek-harness`, `/home/hyh001/projects/agent-platform/refs/dsh-superagent-prototype`, and `/home/hyh001/projects/agent-platform/refs/coding-platform` (zero guessed APIs).

---

## 1. DSH Runtime & Cordis Plugin Contract (`refs/deepseek-harness`)

### 1.1 Cordis & Configuration Schema Packages
- **Core framework**: `@deepseek-ai/cordis` (`4.0.5-alpha.1` in `dsh-superagent`; `4.2.0-alpha.2` in `refs/deepseek-harness/vendor/cordis`), exporting `Context`, `Service`, `Plugin.Base`, `Inject`, `ctx.plugin`, `ctx.inject`, `ctx.effect`, `ctx.on` / `ctx.once` (`emit`, `waterfall`, `bail`, `parallel`, `serial`), `ctx.isolate`, `ctx.intercept`.
- **Plugin config schema**: `@deepseek-ai/schemastery` (`3.18.5-alpha.1` / `3.20.0-alpha.2`, forked `schemastery` with `.volatile()` patch P8), imported as `import s from '@deepseek-ai/schemastery'` to declare `export const Config = s.object(...)`.
- **Context augmentation**: Each host/client plugin declares `declare module '@deepseek-ai/cordis' { interface Context { ... } interface Events { ... } }`. Host and client graphs run in separate Cordis realms bridged by Typert (`@deepseek-ai/dsh-api-gateway`).

### 1.2 Bundle Discovery: `cordis.patch.yml` vs `cordis.yml`
- **Important runtime invariant**: `apps/cli/src/profile-boot.ts` overwrites `$DSH_HOME/profiles/<name>/cordis.yml` to `[]` on every boot (`apps/cli/reference/README.md:13`). DSH does **not** treat a profile-level `cordis.yml` as an authored config file.
- **Bundle manifest (`package.json#dsh`)** (`packages/util/package-manifest/src/types.ts:32-41`):
  ```json
  "dsh": {
    "manifestVersion": 1,
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "inject": ["..."] }
  }
  ```
- **Patch composition order**:
  1. Empty root `[]`
  2. Each bundle's `dsh.bundle.patch` files in `dsh.profile.bundles` order
  3. `$DSH_HOME/profiles/<name>/cordis.patch.yml`
  4. `$DSH_HOME/cordis.patch.yml`
  5. `--patch <path>` CLI overlays
- **Patch semantics**: `- insert: [{ id, name, config?, disabled?, inject?, isolate?, intercept? }]` appends entries; `{ id, config }` patches an existing row and **replaces the entire `config` object** rather than deep-merging (`vendor/include/src/patch.ts:165-178`). Relative `./` entry paths in `insert` are anchored to the patch file's directory (`anchorInsertedPluginNames`, `packages/boot/app-boot/src/index.ts:566-576`).
- **Home isolation (`$DSH_HOME`)**: `resolveDshHome()` (`packages/util/home-paths/src/index.ts:101-137`) reads `process.env.DSH_HOME` before defaulting to `~/.dsh`. **`.env` files are forbidden from setting `DSH_*` (`BOOTSTRAP_PREFIXES`, `app-boot/src/index.ts:163`)**, so `DSH_HOME` must be exported in the process environment.

### 1.3 Model Tools (`@deepseek-ai/dsh-tools`, `ctx.tools`)
- Registered via `ctx.tools.register(definition)` (`packages/core/tools/src/index.ts:34-38,166-196`).
- Schema accepts either DSH's `defineTool` DSL (`ParameterSchemaSpec` / `ValueSchemaSpec`, `packages/core/tools/src/schema.ts`) or standard JSON Schema (`z.toJSONSchema(schema)` as used in `dsh-superagent/src/app/sessions.ts:208`).
- Execution lifecycle events (`packages/core/tools/src/events.ts:18-49`):
  - `'tools/pre-execute'` (waterfall returning `PreToolDecision`: `'allow' | 'deny' | 'cancel' | 'ask'`)
  - `'tools/execute'` (waterfall)
  - `'tools/post-execute'` (waterfall -> `'accept' | 'block'`)
  - `'tools/result'` (emit)
- Scoped controls (`packages/core/tools/src/index.ts:261-359,533-550`):
  - `agent.ctx.tools.restrict({ allow?, deny? })` filters **inherited/global** tools while keeping **`own.candidates`** (tools registered directly on `agent.ctx.tools`) exempt.
  - `ctx.tools.guard(fn)` adds a monotonic denial check evaluated after `tools/pre-execute`.
  - `ToolBatch` defaults `maxParallelToolCalls = 10` (`packages/core/tools/src/batch.ts:24`).

### 1.4 System Prompts, Presets & Prompt Prefix Cache (`ctx.systemPrompt`, `ctx.agentPresets`)
- `ctx.systemPrompt` (`packages/core/system-prompt/src/index.ts:547-640`):
  - `.section({ name, order, interpolate, text, complete? })`: static/semi-static system instructions. Setting `complete: true` discards all other sections (`L808-811`).
  - `.context({ name, order, text })`: dynamic runtime facts projected by `RuntimeContextProjection` (`packages/core/agent-loop/src/runtime-context.ts:76-92`) as a trailing `user/message` snapshot **only when changed**, preserving the KV prefix cache.
  - `.variable(name, provider)` & `'system-prompt/assemble'` waterfall.
- **Prefix Cache discipline**: System prompt mutations emit delta `system/message` (`surfaceOp: 'append'`) via `assembleSystemAdmission()` (`system-prompt/src/admission.ts:87-194`); full rebuild (`surfaceOp: 'replace'`) happens only on compaction or `complete` mode switch. Tools stay constant across turns/modes (mid-session changes append `developer/message` referencing `headerSeq`).
- `ctx.agentPresets.register(...)` (`packages/preset/agent-preset-registry/src/index.ts:107-127`) or `@deepseek-ai/dsh-agent-preset` YAML rows mount isolated plugin sets per preset without leaking services to root.

### 1.5 Filesystem, Shell & Sandbox (`ctx.fs`, `ctx.subprocess`, `ctx.sandbox`)
- `ctx.fs` (`@deepseek-ai/dsh-fs`, `SandboxedFileSystem` in `packages/fs/fs-sandbox/src/index.ts`): wraps `resolve`, `processPath`, `stat`, `lstat`, `readText`, `readBytes`, `listDir`, `writeText`, `editText`, `patchText`, `deleteFile`, `moveFile`, and `fs/*-intent` waterfalls.
- `ctx.sandbox` (`LocalSandboxProvider`, `packages/sandbox/sandbox-local/src/index.ts:178-185,553-564`):
  - `PLATFORM_CHAINS.linux = ['bwrap', 'landlock']`.
  - **Host verification**: On Ubuntu 24.04 with AppArmor unprivileged userns restrictions, `bwrap` exits `1` (`bwrap: setting up uid map: Permission denied`). DSH automatically falls back to `landlock`: the prebuilt `@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run` bundled with `@deepseek-ai/dsh@0.2.1-rc.3` was verified on this host (`landlock-run --probe` -> `landlock: fully enforced`, `exit=0`).
  - **Fail-closed rule**: If running from source (`refs/deepseek-harness`) where `--host-addon-only` skips `landlock-run` and `musl-gcc` is absent, DSH throws `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`) and **never** falls back to unconfined execution unless `DSH_PERMISSION_MODE=danger-full-access` or `sandbox.runnerCommand` is set (`dsh-superagent` managed sessions already run with `danger-full-access`).

### 1.6 Append-Only Event Log, Forking & Safepoints (`ctx.sessions`, `ctx.sessionQuery`, `ctx.sessionController`)
- `SESSION_FORMAT_VERSION = 4` (`packages/core/session/src/types.ts:90`), persisted by default via `@deepseek-ai/dsh-session-persistence-jsonl` at `$DSH_HOME/sessions/<projectKey>/<encodedSessionId>/session.v4.jsonl[.zstd]`.
- `ctx.sessionQuery` (`@deepseek-ai/dsh-session-query`): non-activating read-only queries (`observeSession`, `readSession`, `listSessions`, `searchSessions`).
- `ctx.sessions.fork` (`core/session/src/fork.ts:21-30`, `index.ts:1149-1201`): copies inclusive event prefix `events[0..boundary]`, appends `session/end-seed { inherited: true }`, and closes open tails with `openTurnClosers(..., { kind: 'forked' })`.
- `agent.cancel(cause, { keepInbox? })` (`agent-loop/src/agent.ts:188-198,285-591`): enforces clean safepoints at `preStep`, stream `interruptedBlocks()` (`assistant/message { interrupted: true }`), mid-`ToolBatch` (`TOOL_ABORTED_BEFORE_DISPATCH`), and crash recovery `interruptedTurnClosers()`.

### 1.7 WebServer, SSE & Client UI Slots (`ctx.webServer`, `ctx.slots`, `ctx.sidebarRightTabs`)
- `ctx.webServer` (`@deepseek-ai/dsh-host-webserver/src/index.ts`): registers `kind: 'exact' | 'prefix'` HTTP routes (duplicate prefix paths throw `L522-524`); `handler(req, res, peer)` owns the full Node response lifecycle for SSE (`Content-Type: text/event-stream` bypasses gzip at `L322`).
- `dsh.client` bundles (`tsdown` CJS `window.__ModuleLoader__.load`, loaded by `@deepseek-ai/dsh-client-modules`) register UI components into `ctx.slots` (`'sidebar.panellist'` + `'main'`, `'sidebar.panellist.trailing'`, `'shell.overlay'`, or `'sidebar.right.pane.tab'` via `ctx.sidebarRightTabs`).

### 1.8 Runtime Baseline & `0.2.1-rc.3` vs `0.2.3-alpha.3` Version Skew
| Dimension | `dsh-superagent` Baseline (`0.2.1-rc.3`) | `refs/deepseek-harness` (`0.2.3-alpha.3`) | Impact on `dsh-workbench` |
|---|---|---|---|
| Node `engines` | `^22.19.0 \|\| >=24.0.0` | `^24.22.3 \|\| >=26.13.1` | Host runs Node `v24.22.3`; satisfies both |
| `@deepseek-ai/cordis` | `4.0.5-alpha.1` | `4.2.0-alpha.2` | `dsh-workbench` pins `4.0.5-alpha.1` peer/devDep matching `dsh-superagent` in M0–M4 |
| `WebRoute.auth` default | Implicit cookie/sameOrigin patterns (`http.ts:234` omits `auth`) | Defaults to `'required'` (`webserver/src/index.ts:124,781`) | Workbench `/workbench` routes MUST explicitly verify cookie/launch-token auth AND loopback `sameOrigin` |
| `dsh` binary in M0 | `@deepseek-ai/dsh@0.2.1-rc.3` | Source build (`apps/cli/src/bin.ts`) | M0 Demo uses `@deepseek-ai/dsh@0.2.1-rc.3` per `docs/006-deployment.md:76` |

---

## 2. `dsh-superagent-prototype` Architecture & Non-Forking Extension Points

### 2.1 Core Flow (`docs/000`–`008` + `src/`)
- **Ingress & Observe Mode**: `SourceKind` plugins (`github`, `feishu`) push `Trigger`s to `Intake.receive()` (`src/core/intake.ts`). Subscribed threads wake existing Tickets; unowned threads batch into `Evals` -> deterministic `policy.gate()` (`src/policy.ts`, 3-cell `admission` matrix in `src/admission.ts`) -> `MasterAssessor` (`ROUTER_PRESET` `masterId` session). Under default `eval.mode = 'observe'`, inferred accepts downgrade to `ignore` with `audit.would_accept = true` without spawning Tickets (`src/policy.ts:55-58`).
- **Execution & Worktree Isolation**: Accepted Requests become `Ticket`s (`src/core/tickets.ts`, 7-stage precedence in `src/core/stage.ts`). `DshExecutor` (`src/executor/dsh.ts`) runs `settings.executor.prepare` in an isolated worktree `<kebab-name>-<ticketId.slice(0,12)>`, installs shims (`worker-bin`, `worker-gitconfig`, `src/infra/environment.ts`), and spawns `worker-<ticketId>` under `WORKER_PRESET` (`5s` foreground shell/job timeout, `maxWorkers` + 1 `'person'` slot).
- **Effects & Outbox**: Durable SQLite `effect` queue (`assessment`, `launch`, `delivery`, `relay`, `notice`, `reply`) and ordered idempotent `outbox` delivery (`src/app/effects.ts`, `src/app/outbox.ts`).

### 2.2 Existing `node:sqlite` Storage (`<stateDir>/orchestrator.sqlite`)
- Driver: Node built-in `node:sqlite` (`DatabaseSync`, `src/app/store.ts:2`), `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`, cross-process directory lock via `proper-lockfile` (`lockSync(stateDir)`), nested in-process transactions via `SAVEPOINT` (`store.atomic()`).
- **9 existing tables** (`src/app/store.ts:30-44,64,71-87`): `kv` (holds `'schema' = 11`), `trigger`, `disposition`, `thread`, `ticket`, `decision`, `outbox`, `trigger_thread`, `effect` (plus generated columns + partial indexes inspected via `sqlite_master` `sql` string comparison at `L107-111`).

### 2.3 Five Concrete Non-Forking Extension Points
1. **Shared SQLite (`store.db` + `store.atomic()`)**:
   - `Runtime` exposes `super(ctx, 'orchestrator')` (`src/app/runtime.ts:88`). Although its TS augmentation narrows `ctx.orchestrator` to `SourceHost`, runtime `ctx.orchestrator` IS `Runtime`, holding `readonly store: { db: DatabaseSync; atomic: <T>(op: () => T) => T }`.
   - `workbench-graph` injects `['orchestrator']`, obtains `(ctx.orchestrator as OrchestratorRuntimeInternal).store` behind a typed adapter interface (accepting `:memory:` `DatabaseSync` in tests), initializes `workbench_*` tables, and stores workbench schema version in `kv['workbench-schema']` (never altering `dsh-superagent`'s 9 tables or `kv['schema']`).
2. **Pre-PR Interception (Replacing Nonexistent `before_pr`)**:
   - **Verified**: `before_pr` / `beforePr` does **not** exist in either upstream repo. Workers run `gh pr create` via `bash`/`pwsh` (`worker-bin/gh`) and report PR numbers via `orchestrator_report` (`src/app/tools/executor.ts:82-102`), while `Engine` `DomainEvents` remain private to `Runtime`.
   - **Solution**: `quality-gate` hooks `ctx.on('tools/pre-execute', ...)` (waterfall) and `ctx.tools.guard(...)`:
     - When `exec.agent?.id.startsWith('worker-')` and (`exec.name` is `'bash'`|`'pwsh'` with `command` matching `gh pr create` or `git push`, OR `exec.name === 'orchestrator_report'` with `pr_number != null || state === 'ready'`), run deterministic checks + K3 tally + Reviewer verdict.
     - On failure below `maxRetries`, return `{ kind: 'deny', reason: <raw command + exitCode + stderr> }` so the Worker fixes and retries directly. After `maxRetries`, escalate to `person/review` / `blocked`.
3. **Bypassing `tools.restrict()` Masking**:
   - `Sessions.decorate` (`src/app/sessions.ts:263,293`) calls `agent.ctx.tools.restrict({ allow: ... })` inside `ctx.on('agent/created')` on `masterId`, `worker-<ticketId>`, and worker subagents. Globally registered `ctx.tools.register(...)` tools are invisible!
   - **Solution**: Register Workbench tools inside `ctx.on('agent/created', ({ agent }) => ...)` directly onto `agent.ctx.tools.register(...)` (landing in `own.candidates`, exempt from `restrict()`).
4. **Router `complete: true` System Prompt Constraint**:
   - `masterId` registers `dsh-superagent-policy` with `complete: true` (`src/app/sessions.ts:249`), discarding external `systemPrompt.section` calls on the Router.
   - **Solution**: Worker sessions (`!master`) accept additional `systemPrompt.section` / `context` injections (used by `code-analysis` & `workbench-graph`), while Secretary / Advisor / Scribe / Reviewer run as dedicated `dsh-workbench-*` Agent Presets (`order: 92–95`, `roles-epic`).
5. **Panel UI & `/workbench` HTTP/SSE Routes**:
   - `dsh-superagent`'s `src/client/app.tsx` has closed hardcoded tabs (zero slots), and `ctx.webServer.register` forbids duplicate `/orchestrator` prefix routes.
   - **Solution**: `workbench-ui` mounts `/workbench` on `ctx.webServer` (loopback `127.0.0.1`, `sameOrigin`, `x-workbench-request: 1`, `text/event-stream` SSE) and ships its own `dsh.client` browser bundle claiming DSH Web Shell slots (`'sidebar.panellist'` + `'main'`, plus optional `'sidebar.right.pane.tab'` / `'sidebar.panellist.trailing'`).

---

## 3. Shared SQLite Extension Schema (5 Tables Total, `≤ 6` Limit)

All tables live in `<stateDir>/orchestrator.sqlite` (and `:memory:` in Vitest), adhering to **"core relational columns + JSON extension column"** with `WAL` + `FTS5 trigram` (verified natively supported in host Node `v22.23.1` & `v24.22.3` `node:sqlite`):

```sql
-- 1. Tracked .workbench/ files & gitBlobId staleness (标脏) state
CREATE TABLE IF NOT EXISTS workbench_knowledge_files (
  repo_key TEXT NOT NULL,
  line_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- 'architecture' | 'module' | 'note'
  blob_sha TEXT NOT NULL,              -- gitBlobId(body, sha1|sha256)
  verify_state TEXT,                   -- NULL | 'needs_verification'
  verify_reason TEXT,                  -- NULL | 'external_edit' | 'merged' | 'joined_existing_checkout'
  meta_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_key, line_ref, path)
);
CREATE INDEX IF NOT EXISTS workbench_kf_blob
  ON workbench_knowledge_files (repo_key, line_ref, blob_sha);

-- 2. Substring/CJK-friendly trigram FTS5 index for graph_find & note search
CREATE VIRTUAL TABLE IF NOT EXISTS workbench_notes_fts USING fts5(
  repo_key UNINDEXED,
  note_id UNINDEXED,
  anchor,
  topic,
  conclusion,
  body,
  tokenize = 'trigram'
);

-- 3. Formal & source-observed architecture snapshots + diff summaries
CREATE TABLE IF NOT EXISTS workbench_arch_snapshots (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- 'observed' | 'formal_diff' | 'duplicates'
  summary_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_arch_repo_time
  ON workbench_arch_snapshots (repo_key, created_at DESC);

-- 4. Epic DAG decompositions & interface contracts (plan_only / execute)
CREATE TABLE IF NOT EXISTS workbench_epics (
  id TEXT PRIMARY KEY,
  repo_key TEXT NOT NULL,
  root_ticket_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,                -- 'draft' | 'awaiting_confirm' | 'active' | 'done' | 'cancelled'
  mode TEXT NOT NULL,                  -- 'plan_only' | 'execute'
  dag_json TEXT NOT NULL,
  contracts_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_epics_repo
  ON workbench_epics (repo_key, status, updated_at DESC);

-- 5. Deterministic pre-PR quality gate, independent reviewer & K3 side-effect records
CREATE TABLE IF NOT EXISTS workbench_gate_runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  pr_number INTEGER,
  attempt INTEGER NOT NULL,
  verdict TEXT NOT NULL,               -- 'pass' | 'retry' | 'escalated'
  k3_effects TEXT NOT NULL,            -- 'none' | 'changed' | 'unknown'
  reviewer_session_id TEXT,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_gate_ticket
  ON workbench_gate_runs (ticket_id, attempt DESC);
```

---

## 4. Five-Plugin Architecture, Tool Budget (`≤ 15`), & Event Flows

### 4.1 Plugin Dependency Graph & Lifecycle
```text
dsh-superagent ('orchestrator') ──┬──► @dsh-workbench/code-analysis (M1, stateless read-only analysis + Git)
                                  ├──► @dsh-workbench/workbench-graph (M2, injects orchestrator + code-analysis)
                                  ├──► @dsh-workbench/roles-epic (M3, injects orchestrator + sessions + sessionController + agentPresets + graph)
                                  ├──► @dsh-workbench/quality-gate (M3, injects orchestrator + tools + code-analysis + graph)
                                  └──► @dsh-workbench/workbench-ui (M4, injects orchestrator + webServer + graph + roles-epic + quality-gate)
```

### 4.2 Tool Budget Discipline (`≤ 15` Tools Exposed Per Turn)
- **Verified upstream baseline (`dsh-superagent-prototype/src/app/sessions.ts:61-62, 263, 292`)**:
  - `masterId` (Router) allows **7** DSH tools (`skill`, `bash`, `read`, `read_image`, `job_output`, `job_list`, `job_kill`) + `mainTools`.
  - `worker-<ticketId>` inherits `WORK_TOOLS` (20 names in array; on Linux with `pwsh` disabled & `web_fetch: false`, ~18 active tools) + **6** `executorTools` (`orchestrator_read`, `orchestrator_ack`, `orchestrator_thread_unrelated`, `orchestrator_thread_follow`, `orchestrator_trigger_handback`, `orchestrator_report`).
- **Workbench additions (5 flat tools total, zero nested unions, context injected by closure)**:
  1. `code_symbols` (`code-analysis`): `{ path, mode?: 'symbols'|'refs'|'imports', query?, limit? }`
  2. `workspace_diff` (`code-analysis`): `{ baseRef?, includeDuplicates?: boolean }`
  3. `graph_look` (`workbench-graph`): `{ target, depth?: number }`
  4. `graph_find` (`workbench-graph`): `{ query, kind?: 'module'|'file'|'note'|'all', limit? }`
  5. `note_record` (`workbench-graph`): `{ anchor, topic, conclusion, body, basisPaths? }`
- **Enforcing `≤ 15` per turn**:
  - **Workbench Role Presets** (`secretary`, `advisor`, `scribe`, `reviewer` — `order: 92–95`): each mounts only the strict minimal subset (e.g., Scribe: `read`, `glob`, `grep`, `graph_look`, `graph_find`, `note_record`, `code_symbols` = **7 tools**; Reviewer: `read`, `glob`, `grep`, `bash`, `code_symbols`, `workspace_diff`, `graph_look`, `graph_find` = **8 tools**; Secretary/Advisor: **6–9 tools**).
  - **Worker Sessions**: Register our 5 tools via `agent/created` -> `agent.ctx.tools.register(...)` with `deferLoading: true` (or PTC `tools:sdk` mode when `@deepseek-ai/dsh-tool-registry-ptc` is active, which exposes only `run_code` + SDK), and provide an optional Workbench worker preset trimming low-value `WORK_TOOLS` (e.g., `web_search`, `read_image`, `todo_write`, multi-agent relay tools when unused) so active immediate tools stay `≤ 15`.

### 4.3 Key M2–M4 Plugin Flows
- **Scribe Observe Mode (`workbench-graph` + `roles-epic`)**: Periodically / on git change & `dsh-superagent` `observe` audit hits (`would_accept = 1`), inspects diffs, flags `gitBlobId` staleness (`needs_verification`), updates `.workbench/` modules/notes (only via explicit Scribe write path), and re-indexes `workbench_notes_fts`.
- **Secretary / Advisor / Epic DAG (`roles-epic`)**:
  - **Secretary**: Aligns 2–3 structured approaches before execution.
  - **Advisor**: Decomposes large goals into `workbench_epics` DAG + explicit module interface contracts (`plan_only` default requires user confirmation before dispatching `dsh-superagent` Tickets/Workers).
  - **Ask ("问一问")**: Forks the active DSH session log read-only via `ctx.sessions.fork(sessionId, seq)` + `tools.restrict({ allow: ['read', 'glob', 'grep', 'code_symbols', 'graph_look', 'graph_find'] })`, answers without mutating worktree or primary conversation prefix cache.
  - **Direct Intervention ("直接干预")**: Waits for or requests DSH safepoint via `agent.cancel` / `sessionController.prompt(..., 'steer')`, verifies any interrupted turn via K3 side-effect check (`tallyTurnActivity`), then resumes cleanly.
- **Pre-PR Quality Gate & K3 Check (`quality-gate`)**:
  - Intercepts `worker-<ticketId>` `gh pr create` / `git push` / `orchestrator_report(ready|pr_number)` via `tools/pre-execute` + `tools.guard`.
  - Runs configured deterministic checks (`typecheck`, `test`, `lint`, `formal_comparison`, `duplicateCandidates`); attaches raw command + exit code + verbatim `stderr` on failure (`maxRetries: 3`, then escalates).
  - Triggers independent read-only **Reviewer** session (`dsh-workbench-reviewer` preset, `.workbench/` hidden from raw code review via `reviewerSourcePathAllowed` rules) + runs **K3 side-effect classification** (`unknownCallKindOf` + `tallyTurnActivity` + `runWitnessCheck`) on interrupted/crashed tool windows before allowing PR bind.
- **Minimal Dark-Gray SPA (`workbench-ui`)**:
  - ~20 aggregated `GET`/`POST` endpoints under `/workbench/api/*` + incremental SSE `/workbench/api/events` (disabling gzip automatically via `text/event-stream`).
  - Browser bundle (`dsh.client`) consumes `refs/coding-platform/docs/ui-reference/workbench-2026-10/kit.css` & `DESIGN.md` tokens (`--side: #181818`, `--ground: #1F1F1F`, `--surface: #262626`, `--raised: #262626`, 4-px grid, `<= 12` squares per comb, `.s-notyet` / `.s-future` state semantics, 280ms CSS `.hcard` hover card, single-path `<svg class="deps">` bezier relation overlay) inside DSH's `'sidebar.panellist'` + `'main'` slots.

---

## 5. M1 Extraction Plan (`refs/coding-platform` → `packages/code-analysis`)

### 5.1 Extraction Inventory (Zero `RecordStore` Coupling Confirmed)
1. **Python & C++ Source Analyzers** (verbatim/minimal adaptation from `refs/coding-platform/scripts/`):
   - `scripts/cpp-source-query.py` (`1730` lines): Uses `ctypes.CDLL` directly (zero `clang.cindex` dependency). Receives explicit `libraryPath` defaulting to `'/usr/lib/llvm-18/lib/libclang.so.1'` (verified present on host). Supports `import_graph`, `single_file`, and `cpp_index` modes over isolated `python3 -I -S`.
   - `scripts/python-source-query.py` (`832` lines): Uses Python 3.12 stdlib only (`ast`, `tomllib`, `configparser`) for `single_file` and `import_graph`; optional `analyzers.zip` (`jedi`/`parso`) for `python_index` with graceful `status: 'unsupported'` fallback.
2. **TypeScript Modules to Extract from `refs/coding-platform/src/core/workspace/`**:
   - **Core static analysis**: `typescript-light-scan.ts` (438L), `typescript-source-query.ts` (376L), `single-file-syntax.ts` (216L), `project-source-snapshot.ts` (337L), `analysis-runner.ts` (686L), `architecture-language-provider.ts` (321L), `architecture-source.ts` (121L), `python-source-index.ts` (102L), `cpp-source-index.ts` (86L), `native-single-file.ts` (223L), `source-index.ts` (151L), `source-query.ts` (206L), `capture.ts` (969L).
   - **Git & Duplicate Detection**: `git-read.ts` (738L), `uncommitted-files.ts` (91L), `workspace-change-capture.ts` (752L, minus `RecordStore`/`ArtifactRef` bundle-only bits if unused), `duplicate-candidates.ts` (125L), `denied-prefixes.ts` (45L), `path-validation.ts` (13L), `workspace-read.ts` (201L), `reviewer-source-reader.ts` (8L).
   - **Omit / Replace**: Do **not** port `vendor/coding-agent` dependency or `WorkspaceBaselineArtifact` (`ArtifactRef`) glue unless needed.

### 5.2 External Dependency Resolution
- **`vendor/coding-agent/dist/public-api.js` (`access.ts:2`)**: Replace `WorkspaceSandbox` + `DefaultPermissionPolicy` with a lightweight internal `PathBoundaryAccess` helper backed by Node `realpath` / `lstat` / `O_NOFOLLOW` + DSH `ctx.fs.contains` and `WORKSPACE_DENIED_PREFIXES` (`.git`, `.env*`, `.workbench/local`, etc.).
- **Pure `src/contracts/*` dependencies**: Extract only the small pure types & pure functions (`canonicalJson`, `sha256Hex`, `messageOf`, `gitLines`, `lineEditCounts`, `ownerNodesOf`, `ownershipRuleOf`, `architectureSourceIssues`, `compactUnresolvedLines`, `withinKnowledgeDirectory`, `KNOWLEDGE_DIRECTORY`, plus pure snapshot/location TS interfaces) into an internal `packages/code-analysis/src/contracts/` directory.

### 5.3 M1 Acceptance Criteria
1. Expose 2 flat DSH tools (`code_symbols`, `workspace_diff`) registered via `ctx.on('agent/created', ...)` with known `workspaceRoot` / `branch` injected from session/ticket context.
2. Unit + fixture tests (`vitest`) covering TS, Python, C++ (`libclang-18` `/usr/lib/llvm-18/lib/libclang.so.1`), Git uncommitted/tree diff, and `duplicateCandidates`.
3. End-to-end verification with a real model turn in DSH producing a PR summary with observed architecture diff + duplicate candidate report.
