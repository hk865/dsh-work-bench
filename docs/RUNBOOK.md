# `dsh-workbench` 运行与排障手册（Runbook）

> **定位**：面向日常开发、测试与故障现场值守的实操检查清单。每条故障卡均按 **「现象 → 根因 → 排查命令 → 恢复动作」** 编写，不展开设计背景。

---

## 0. 一键健康检查 4 连（修改前后必跑）

仓库强依赖 Node 24 内置的 `node:sqlite` 模块，所有命令前务必确认 `node -v` 为 Node 24（或 >= 22.19 且具备内置 `node:sqlite`）：

```bash
# 预设仓库根目录变量（改成你的实际路径），以下命令均在其中执行
REPO_ROOT=/path/to/dsh-workbench

# 确认 node -v 为 Node 24；使用 nvm 时：
nvm use 24
node -v

cd "$REPO_ROOT"

# 1. 全仓构建与类型检查（含 Vite 前端与 tsconfig.web.json）
pnpm -r build
pnpm -r typecheck

# 2. 五包 Vitest 回归（串行防内存抖动，预期全部通过：共 247 用例 = 31+103+12+42+59）
pnpm -r --workspace-concurrency=1 test

# 3. 真实 DSH Host CLI (dsh 0.2.3-alpha.4) + cordis.patch.yml 端到端测试（预期 3 用例通过）
pnpm test:e2e

# 4. 仓外 A/B 评测工具自检（预期 11 用例通过）+ Diff / refs 只读边界校验
pnpm --dir ../.eval-bench typecheck
pnpm --dir ../.eval-bench test
git diff --check
for ref in ../refs/deepseek-harness ../refs/dsh-superagent-prototype ../refs/coding-platform; do
  [ -e "$ref/.git" ] || { echo "MISSING_REF: $ref" >&2; exit 1; }
  git -C "$ref" status --porcelain
done
```

---

## 1. 高频故障排障卡

### 故障卡 1：运行构建或单测报 `Cannot find module 'node:sqlite'`

- **现象**：导入 `@dsh-workbench/workbench-graph` 或运行 Vitest 时报错缺少 `node:sqlite`。
- **根因**：系统默认 Node 版本过低（如 Node 18/20），未切换至包含内置 `node:sqlite` 的 Node 24。
- **排查命令**：
  ```bash
  which node && node -v
  ls "${NVM_DIR:-$HOME/.nvm}/versions/node/" 2>/dev/null
  ```
- **恢复动作**：在当前会话环境变量最前方注入 Node 24 路径后重试：
  ```bash
  nvm use 24   # 或 export PATH="$HOME/.nvm/versions/node/<v24.x.x>/bin:$PATH"
  ```

---

### 故障卡 2：Worktree 合并冲突或宿主重启后节点进入 `blocked / escalated`

- **现象**：任务节点原本已运行结束，结算时却未标 `done`，而是变成 `blocked`（摘要含 `worktree merge conflict` 或 `工作树缺失且分支尚未合入主干`）。
- **根因**：① 并发节点修改了同一文件导致 `git merge --no-ff` 冲突，调度器主动执行 `merge --abort` 保护主干；② 宿主进程重启期间 `.workbench/local/worktrees/<id>` 目录被清理但临时分支 `wb/<id>` 仍有未合入提交，触发 Fail-Closed 保护。
- **排查命令**：
  ```bash
  git -C <repoRoot> worktree list --porcelain
  git -C <repoRoot> branch --list 'wb/*'
  git -C <repoRoot> log --oneline -n 10 HEAD..wb/<worktreeId>
  ```
- **恢复动作**：
  1. 由 Advisor 对照两个节点的契约和分支差异确定冲突消解方案，再由人工或获授权的执行节点合入所需代码。Reviewer 可复验消解结果，不能改 Git。
  2. 确认代码已合入 `HEAD` 后再手动回收工作树与临时分支，**严禁直接 `rm -rf` 跳过 `git worktree`**，以免破坏 Git 注册表：
     ```bash
     git -C <repoRoot> worktree remove --force <repoRoot>/.workbench/local/worktrees/<worktreeId>
     git -C <repoRoot> worktree prune
     git -C <repoRoot> branch -D wb/<worktreeId>
     ```

---

### 故障卡 3：`.workbench/` 笔记大面积显示 `needs_verification` 或出现 `decode_error`

- **现象**：`graph_look` 或 UI 提示多条知识待核验（原因包括 `basis_changed`、`basis_missing`、`decode_error`、`external_edit` 等）。
- **根因**：被引用源码文件的 Git SHA-1 发生变更（目前按整文件粒度比对 `basisHashes`），或人工手改 `.workbench/` 文件破坏了 `--- knowledge-note@1` JSON 头部格式。
- **排查命令**：
  ```bash
  git -C <repoRoot> status -- .workbench/
  ```
  或在 Scribe 会话中执行确定性体检工具 `graph_lint`。
- **恢复动作**：
  1. 先看 `graph_lint` 返回的 P0（断链锚点/解码错误/依据丢失，必须修）与 P1（依据变更）；
  2. 核实代码语义后，由 Scribe 通过 `graph_maintain` 执行 `verify_note` / `archive_note`，或用 `note_record(note_id: ...)` 原地更新正文与 `basis_paths`（自动刷新 `basisHashes`）。

---

### 故障卡 4：Reviewer 的验证命令被拒或第二阶段查不到契约

- **核对会话。** 确认 `resolveWorkbenchRole` 将会话识别为 Reviewer。预设应有 9 个工具，`hideKnowledgeDir: false`。启动时没有知识摘要符合 `defaultContextSlices: []` 的预期。
- **排查 Pass 1。** 用 `code_symbols` 和 `workspace_diff` 在 `strict` 模式下定位变更，再复验 `advisoryEvidence` 中的发现。若 `bash` 被拒，对照 `isSafeReviewerVerificationCommand` 检查操作。允许只读探查、测试、构建与类型检查，拒绝写文件、修改 Git、外网和访问 `.workbench/local`、`.git/`、`.env`。
- **排查 Pass 2。** 在同一审阅会话用 `graph_find` 找人类决策，用 `graph_look` 查看正式契约。两工具缺失时核对角色预设及 `workbench-graph` 的会话注册。若契约已陈旧，将条目和代码依据交 Scribe。写源码、`note_record` 和 `graph_maintain` 均超出 Reviewer 权限。

### 门禁摘要出现 `[ADVISORY]` 时如何定位阻断原因

先看该轮 `advisoryEvidence` 中的路径与发现，再看 `verdict`。`formalDiffMode`、`duplicateCheckMode` 各自默认 `'advisory'`。只有对应项显式设为 `'blocking'` 时，该项失败才直接阻断。若提交被拒，核对命令真实退出码与 stderr、自定义不变量、K3 状态、未结复核单及 Reviewer 结论。返工触顶时，将连续失败记录交 Advisor 重拟计划。

---

### 故障卡 5：DSH 沙箱 / `codex` 报 `bwrap` 失败或外网代理超时

- **现象**：① Linux 宿主执行沙箱命令报 `bwrap: setting up uid map: Permission denied` 或 `loopback: Failed RTM_NEWADDR`；② 调用 `codex` 或拉取 npm 包时因 `socks5h://<local-proxy>` 报错/卡死；③ `git push` 挂起。
- **根因**：Ubuntu 24 AppArmor / 容器策略限制非特权 userns（`codex exec -s workspace-write` 无法在沙箱内写文件或跑 shell）；默认环境变量设置了不可达的 SOCKS 代理。
- **排查命令**：
  ```bash
  env | grep -i proxy
  find / -name "landlock-run" 2>/dev/null
  ```
- **恢复动作**：
  - DSH 沙箱：正常部署应由 `@deepseek-ai/dsh` 自动回退至 `landlock-run`（可用 `landlock-run --probe` 验证 `landlock: fully enforced`）；在独立 `$DSH_HOME` 跑无交互测试时加 `DSH_TELEMETRY_MODE=DISABLED`（注意真实 `dsh` 无密钥运行 `--profile headless` 时会明确报 `MISSING_CREDENTIAL`）。
  - 网络代理与本地 Codex CLI（如 `gpt-6.2-astra`）：在需要出网或调 Codex CLI 时显式覆盖全部代理与 `NO_PROXY` 变量为本地 HTTP 代理；审查代码时使用 `-s read-only` 并通过 stdin 传入完整 diff/源码片段（无需沙箱写盘）：
    ```bash
    proxy="${HTTP_PROXY:-http://<local-proxy>}"
    env HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" ALL_PROXY="$proxy" \
      http_proxy="$proxy" https_proxy="$proxy" all_proxy="$proxy" \
      NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
      "$HOME/.local/bin/codex" exec -m gpt-6.2-astra --ephemeral -s read-only \
      -C "$REPO_ROOT" \
      - < prompt.txt
    ```
  - Git SSH 推送：添加非交互参数防卡住：
    ```bash
    GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o ConnectTimeout=15 -o BatchMode=yes" git push
    ```

---

### 故障卡 6：`.eval-bench` A/B 运行器报错退出或报 `MISSING_CREDENTIAL`

- **现象**：运行 `run-ab` 时抛出未找到 `cordis.patch.yml`、拒绝 `codex` runner，或真实 `dsh`（`0.2.1-rc.3` / `0.2.3-alpha.4`）报 `MISSING_CREDENTIAL` / CLI 参数错误。
- **根因**：① `.eval-bench` 修复了隐式静默降级 Bug——默认 `--runner dsh` 时 `treatment` 组必须能解析到 `dsh-workbench/cordis.patch.yml`，且 `codex` CLI 默认不可冒充 Workbench 实验组；② `dsh` 使用 `--profile headless [--patch <path>] --json -` 并从 stdin 读取 Prompt，且调用真实 LLM 必须在环境中配置 `DEEPSEEK_API_KEY`。
- **排查命令**：
  ```bash
  ls -la "$REPO_ROOT/cordis.patch.yml"
  pnpm --dir ../.eval-bench test
  ```
- **恢复动作**：
  - 测 Workbench 插件真实效果：导出 `DEEPSEEK_API_KEY` 后使用默认 `--runner dsh` 并确认 `dsh-workbench/cordis.patch.yml` 存在；
  - 仅作纯模型基线对照：显式传 `--runner codex --allow-codex-baseline`；
  - 用 Codex 作第三方 Diff 质量裁判：保持 `--runner dsh --judge`。
