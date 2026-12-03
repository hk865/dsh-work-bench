# `dsh-workbench`

A Cordis plugin bundle built on **DeepSeek Harness (DSH)** and **`dsh-superagent-prototype`** following the **"Light Skeleton + Strong Core" (轻骨架 + 强内核)** architecture.

- **Architecture Contract**: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- **Engineering Rules**: [AGENTS.md](./AGENTS.md)
- **Bundle Assembly Patch**: [cordis.patch.yml](./cordis.patch.yml) (plus [cordis.yml](./cordis.yml) overlay note)

## Packages

| Package | Milestone | Responsibility |
|---|---|---|
| `@dsh-workbench/code-analysis` | M1 | Multi-language read-only static analysis (TS/Python/C++ `libclang`), Git capture, duplicate-code candidate detection |
| `@dsh-workbench/workbench-graph` | M2 | `.workbench/` plaintext files, formal vs observed architecture diff, shared SQLite + FTS5 trigram index, `gitBlobId` staleness, Scribe Observe |
| `@dsh-workbench/roles-epic` | M3 | Secretary/Advisor/Scribe/Reviewer presets, Epic DAG (`plan_only`), read-only "问一问" (`sessions.fork`), safepoint "直接干预" |
| `@dsh-workbench/quality-gate` | M3 | Pre-PR deterministic check gate (`tools/pre-execute` + `tools.guard`), raw stderr retry/escalation, independent Reviewer, K3 crash side-effect check |
| `@dsh-workbench/workbench-ui` | M4 | Ported React 19 Workbench UI (`coding-platform@ac64c953` components/styles) + `/workbench/api/real/{core,settings}/*` host adapter + SSE ChangeFeed |

## Upstream Reference Baseline (Read-Only)

Located under `/home/hyh001/projects/agent-platform/refs/`:
- `refs/deepseek-harness` (`@deepseek-ai/dsh-root` `0.2.3-alpha.3` — reference source; runtime baseline pinned for `dsh-superagent` is `@deepseek-ai/dsh@0.2.1-rc.3`)
- `refs/dsh-superagent-prototype` (`dsh-superagent` `0.1.0`, `engines.dsh: ^0.2.1-alpha.2`, `@deepseek-ai/cordis: 4.0.5-alpha.1`)
- `refs/coding-platform` (`main` / `origin/feat/orchestration-slices` @ `ac64c953` — read-only algorithm/UI extraction source)

## Development Commands

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

## Minimal Native Demo (Isolated from `~/.dsh`)

```bash
export PATH="/home/hyh001/.nvm/versions/node/v24.22.3/bin:$PATH"
export DSH_HOME="/home/hyh001/projects/agent-platform/.demo-run/dsh-home"
export DSH_TELEMETRY_DISABLED=1
dsh --profile superagent --no-open
```

Panel runs on `http://127.0.0.1:3082/` (using the one-time launch token URL printed on startup) and Superagent Management API answers at `GET http://127.0.0.1:3082/orchestrator/api/state` with header `x-orchestrator-request: 1`.
