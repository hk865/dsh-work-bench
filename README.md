# `dsh-workbench`

A Cordis plugin bundle built on **DeepSeek Harness (DSH)** and **`dsh-superagent-prototype`** following the **"Light Skeleton + Strong Core" (轻骨架 + 强内核)** architecture.

- **Documentation Hub**: [docs/README.md](./docs/README.md) · [Runbook](./docs/RUNBOOK.md) · [Roadmap](./docs/ROADMAP-NEXT-FEATURES.md)
- **Architecture Contract**: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- **Engineering Rules**: [AGENTS.md](./AGENTS.md)
- **Bundle Assembly Patch**: [cordis.patch.yml](./cordis.patch.yml) (plus [cordis.yml](./cordis.yml) overlay note)

## Packages

| Package | Scope | Responsibility |
|---|---|---|
| `@dsh-workbench/code-analysis` | M1 + Track 2 | Multi-language read-only static analysis (TS/Python/C++ `libclang`), Git capture, symbol signature digests, duplicate-code candidate detection |
| `@dsh-workbench/workbench-graph` | M2 + Tracks 1–4 | `.workbench/` plaintext files, formal vs observed diff, shared SQLite (strict 6 tables) + FTS5 trigram + `RRF(k=60)` hybrid memory, 1-hop suspect ledger & `<=16KiB` Scribe invalidation, `kind=reflection` notes |
| `@dsh-workbench/roles-epic` | M3 + Tracks 1–4 | Secretary/Advisor/Scribe/Reviewer presets, Epic DAG (`plan_only`), `upsertEpicContract`, `steer_node`, read-only `sessions.fork`, `overlap_gate` / `worktree` isolation & Fail-Closed recovery |
| `@dsh-workbench/quality-gate` | M3 + Track 3 | Pre-PR deterministic check gate (`tools/pre-execute` + `tools.guard`), raw stderr retry/escalation, independent 4-layer isolated Reviewer, K3 side-effect check |
| `@dsh-workbench/workbench-ui` | M4 + Tracks 1, 4 | React 19 Workbench UI + `/workbench/api/real/{core,settings}/*` host adapter, Worktree Overlay, Eval-to-Skill approval -> `.workbench/skills/`, DSH archived sessions (`exact`/`partial`/`unavailable`), SSE ChangeFeed |

## Upstream Reference Baseline (Read-Only)

Located under `/home/hyh001/projects/agent-platform/refs/`:
- `refs/deepseek-harness` (`@deepseek-ai/dsh-root` `0.2.3-alpha.3` — reference source; runtime baseline pinned for `dsh-superagent` is `@deepseek-ai/dsh@0.2.1-rc.3`)
- `refs/dsh-superagent-prototype` (`dsh-superagent` `0.1.0`, `engines.dsh: ^0.2.1-alpha.2`, `@deepseek-ai/cordis: 4.0.5-alpha.1`)
- `refs/coding-platform` (`main` / `origin/feat/orchestration-slices` @ `ac64c953` — read-only algorithm/UI extraction source)

## Development Commands

Require Node 24 (`node:sqlite`):

```bash
export PATH="/home/hyh001/.nvm/versions/node/v24.22.3/bin:$PATH"
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r --workspace-concurrency=1 test   # 5 packages: 120 unit tests
pnpm test:e2e                           # Real DSH Host CLI + cordis.patch.yml E2E: 3 tests
```

## Minimal Native Demo (Isolated from `~/.dsh`)

```bash
export PATH="/home/hyh001/.nvm/versions/node/v24.22.3/bin:$PATH"
export DSH_HOME="/home/hyh001/projects/agent-platform/.demo-run/dsh-home"
export DSH_TELEMETRY_DISABLED=1
dsh --profile superagent --no-open
```

Panel runs on `http://127.0.0.1:3082/` (using the one-time launch token URL printed on startup) and Superagent Management API answers at `GET http://127.0.0.1:3082/orchestrator/api/state` with header `x-orchestrator-request: 1`.
