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

## Distribution / Quick Setup

The published bundle ships **only** the five packages' build output plus the root config/readme (see the `files` allowlist in [`package.json`](./package.json)); source code and tests are not included. On another machine, clone and build from source, then load the bundle through the DSH patch:

```bash
# 1) Environment: Node >= 22.19 (Node 24 recommended, for the built-in node:sqlite)
node -v
corepack enable && pnpm install

# 2) Build and typecheck all five packages (each emits its own dist/)
pnpm -r build && pnpm -r typecheck

# 3) Load the Workbench bundle with an isolated temporary DSH_HOME (never pollutes ~/.dsh)
export DSH_HOME="$(mktemp -d)"
export DSH_TELEMETRY_MODE=DISABLED
dsh --profile web --patch ./cordis.patch.yml
```

Runtime paths are resolved automatically, so no source edits are needed. Override them with environment variables when the defaults do not fit:

| Environment variable | Purpose | Default |
|---|---|---|
| `DSH_WORKBENCH_PYTHON` | Python 3 interpreter path | `python` on Windows, `python3` elsewhere |
| `DSH_WORKBENCH_LIBCLANG` | libclang shared library path (takes precedence over `LIBCLANG_PATH`) | Auto-detected common install locations per platform |
| `LIBCLANG_PATH` | libclang ecosystem path variable | Same as above |

## Upstream Reference Baseline (Read-Only)

Located under `../refs/` (sibling directory of this repository):
- `refs/deepseek-harness` (`@deepseek-ai/dsh-root` `0.2.3-alpha.3` — reference source; `dsh-workbench` targets `engines.dsh: "^0.2.3-alpha.1"`, verified against `@deepseek-ai/dsh@0.2.3-alpha.4` and `@deepseek-ai/cordis: 4.2.0-alpha.3`, while keeping widened peerDependencies compatible down to `4.0.5-alpha.1` / `3.18.5-alpha.1`)
- `refs/dsh-superagent-prototype` (`dsh-superagent` `0.1.0`, `engines.dsh: ^0.2.1-alpha.2`, `@deepseek-ai/cordis: 4.0.5-alpha.1` — read-only architectural reference)
- `refs/coding-platform` (`main` / `origin/feat/orchestration-slices` @ `ac64c953` — read-only algorithm/UI extraction source)

## Development Commands

Require Node 24 (or >= 22.19 with the built-in `node:sqlite`):

```bash
# Confirm node -v is Node 24; with nvm:
nvm use 24
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r --workspace-concurrency=1 test   # 5 packages: 247 unit tests (31+103+12+42+59)
pnpm test:e2e                           # Real DSH Host CLI (@deepseek-ai/dsh@0.2.3-alpha.4) + cordis.patch.yml E2E: 3 tests
```

## Minimal Native Demo (Isolated from `~/.dsh`)

```bash
# DSH_HOME must point at a dedicated demo directory, never at ~/.dsh
export DSH_HOME="<path-to-isolated-dsh-home>"
export DSH_TELEMETRY_DISABLED=1
dsh --profile superagent --no-open
```

Panel runs on `http://127.0.0.1:3082/` (using the one-time launch token URL printed on startup) and Superagent Management API answers at `GET http://127.0.0.1:3082/orchestrator/api/state` with header `x-orchestrator-request: 1`.
