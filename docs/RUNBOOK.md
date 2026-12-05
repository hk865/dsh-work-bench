# `dsh-workbench` 运行与排障手册（Runbook）

> **定位**：面向日常开发、测试与故障现场值守的实操检查清单。每条故障卡均按 **「现象 → 根因 → 排查命令 → 恢复动作」** 编写，不展开设计背景。

---

## 0. 一键健康检查 4 连（修改前后必跑）

仓库强依赖 Node 24 内置的 `node:sqlite` 模块，所有命令前务必确认 `PATH` 指向 Node `v24.22.3`：

```bash
export PATH="/home/hyh001/.nvm/versions/node/v24.22.3/bin:$PATH"
node -v

# 1. 全仓构建与类型检查（含 Vite 前端与 tsconfig.web.json）
pnpm --dir /home/hyh001/projects/agent-platform/dsh-workbench -r build
pnpm --dir /home/hyh001/projects/agent-platform/dsh-workbench -r typecheck

# 2. 五包 Vitest 回归（串行防内存抖动，预期全部通过：共 120 用例 = 24+49+12+22+13）
pnpm --dir /home/hyh001/projects/agent-platform/dsh-workbench -r --workspace-concurrency=1 test

# 3. 真实 DSH Host CLI + cordis.patch.yml 端到端测试（预期 3 用例通过）
pnpm --dir /home/hyh001/projects/agent-platform/dsh-workbench test:e2e

# 4. 仓外 A/B 评测工具自检（预期 11 用例通过）+ Diff / refs 只读边界校验
pnpm --dir /home/hyh001/projects/agent-platform/.eval-bench typecheck
pnpm --dir /home/hyh001/projects/agent-platform/.eval-bench test
git -C /home/hyh001/projects/agent-platform/dsh-workbench diff --check
git -C /home/hyh001/projects/agent-platform/dsh-workbench status --short refs/
```

---

## 1. 高频故障排障卡

### 故障卡 1：运行构建或单测报 `Cannot find module 'node:sqlite'`

- **现象**：导入 `@dsh-workbench/workbench-graph` 或运行 Vitest 时报错缺少 `node:sqlite`。
- **根因**：系统默认 Node 版本过低（如 Node 18/20），未切换至包含内置 `node:sqlite` 的 Node 24。
- **排查命令**：
  ```bash
  which node && node -v
  ls /home/hyh001/.nvm/versions/node/
  ```
- **恢复动作**：在当前会话环境变量最前方注入 Node 24 路径后重试：
  ```bash
  export PATH="/home/hyh001/.nvm/versions/node/v24.22.3/bin:$PATH"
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
  1. 在主仓人工或由解决节点 cherry-pick / merge `wb/<worktreeId>` 保留所需代码；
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

### 故障卡 4：Reviewer 调用知识工具被拒或看不到 `.workbench/` 文件

- **现象**：在审阅者（`dsh-workbench-reviewer` / `reviewer-*`）会话中执行 `graph_look`、访问 `.workbench/` 路径或在 `bash` 中读取 `.workbench` 均报错拒绝。
- **根因**：**这是预期安全行为**，由四层隔离机制（工具白名单、`tools.guard`、`RoleContextProvider` 阻断、`code-analysis` `excludeKnowledgeDir`）强制执行，防止先入为主的确认偏见。
- **排查命令**：检查会话 `agent.preset` 是否误设成了 Reviewer，或普通查询误用了 `reviewer-` ID 前缀（角色解析见 `resolveWorkbenchRole`）。
- **恢复动作**：若确实需要查阅 `.workbench/` 架构与笔记，请使用 `dsh-workbench-secretary`、`dsh-workbench-advisor`、`dsh-workbench-scribe` 或普通 `worker-*` 会话；Reviewer 应只依据源码、`workspace_diff` 与测试输出评审。

---

### 故障卡 5：DSH 沙箱 / `codex` 报 `bwrap` 失败或外网代理超时

- **现象**：① Linux 宿主执行沙箱命令报 `bwrap: setting up uid map: Permission denied` 或 `loopback: Failed RTM_NEWADDR`；② 调用 `codex` 或拉取 npm 包时因 `socks5h://127.0.0.1:10808` 报错/卡死；③ `git push` 挂起。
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
    proxy=http://127.0.0.1:7890
    env HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" ALL_PROXY="$proxy" \
      http_proxy="$proxy" https_proxy="$proxy" all_proxy="$proxy" \
      NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
      "$HOME/.local/bin/codex" exec -m gpt-6.2-astra --ephemeral -s read-only \
      -C /home/hyh001/projects/agent-platform/dsh-workbench \
      - < prompt.txt
    ```
  - Git SSH 推送：添加非交互参数防卡住：
    ```bash
    GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o ConnectTimeout=15 -o BatchMode=yes" git push
    ```

---

### 故障卡 6：`.eval-bench` A/B 运行器报错退出或报 `MISSING_CREDENTIAL`

- **现象**：运行 `run-ab` 时抛出未找到 `cordis.patch.yml`、拒绝 `codex` runner，或真实 `dsh 0.2.1-rc.3` 报 `MISSING_CREDENTIAL` / CLI 参数错误。
- **根因**：① `.eval-bench` 修复了隐式静默降级 Bug——默认 `--runner dsh` 时 `treatment` 组必须能解析到 `dsh-workbench/cordis.patch.yml`，且 `codex` CLI 默认不可冒充 Workbench 实验组；② `dsh 0.2.1-rc.3` 使用 `--profile headless [--patch <path>] --json -` 并从 stdin 读取 Prompt，且调用真实 LLM 必须在环境中配置 `DEEPSEEK_API_KEY`。
- **排查命令**：
  ```bash
  ls -la /home/hyh001/projects/agent-platform/dsh-workbench/cordis.patch.yml
  pnpm --dir /home/hyh001/projects/agent-platform/.eval-bench test
  ```
- **恢复动作**：
  - 测 Workbench 插件真实效果：导出 `DEEPSEEK_API_KEY` 后使用默认 `--runner dsh` 并确认 `dsh-workbench/cordis.patch.yml` 存在；
  - 仅作纯模型基线对照：显式传 `--runner codex --allow-codex-baseline`；
  - 用 Codex 作第三方 Diff 质量裁判：保持 `--runner dsh --judge`。
