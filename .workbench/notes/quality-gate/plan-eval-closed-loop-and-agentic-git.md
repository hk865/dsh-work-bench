--- knowledge-note@1
{
  "anchor": {
    "kind": "module",
    "moduleId": "quality-gate"
  },
  "basisFiles": [
    "packages/quality-gate/src/index.ts",
    "packages/quality-gate/src/skill-candidates.ts",
    "packages/quality-gate/src/trace-exporter.ts",
    "packages/workbench-graph/src/codec.ts"
  ],
  "basisHashes": {
    "packages/quality-gate/src/index.ts": "3e38ac4606f41d8a91a08323408b4d14c4864383",
    "packages/quality-gate/src/skill-candidates.ts": "575d3f35712365fc8e2aaf2771088be4861a834b",
    "packages/quality-gate/src/trace-exporter.ts": "68d4cc5aa939bfbde429402043c91177b428b6f9",
    "packages/workbench-graph/src/codec.ts": "1ae17428c4c498fbc7ee6c3e81a38e892e769c11"
  },
  "basisPolicy": "export-contract",
  "basisSymbolDigests": {
    "packages/quality-gate/src/index.ts": {
      "*:./gate-service.js": "sig1:098dc93f73cdc1bb",
      "*:./k3-effects.js": "sig1:63cb7f51f33acdd4",
      "*:./skill-candidates.js": "sig1:933b0e8b547d0f89",
      "*:./status-reducer.js": "sig1:7992333d150b643e",
      "*:./trace-exporter.js": "sig1:5212b497ee30a24c",
      "*:./unknown-call-review.js": "sig1:70560d77f5108dea",
      "Config": "sig1:deb4ef137ccba1a7",
      "QualityGateConfig": "sig1:f944b14187c2e326",
      "apply": "sig1:3df39ddd2d17f609",
      "name": "sig1:e8e992bf5cc6e654"
    },
    "packages/quality-gate/src/skill-candidates.ts": {
      "EpicSkillCandidateEntry": "sig1:6e937e42ef0c65b3",
      "candidateSlugOf": "sig1:cf98d4137bbbeabd",
      "deriveWorkspaceSkillCandidates": "sig1:b5742202d6b50e26",
      "renderSkillOverrideMarkdown": "sig1:0410c9051f6b6148",
      "sanitizeSkillSlug": "sig1:f755ee7f95eaf2cf",
      "writeWorkspaceSkillOverrideSafe": "sig1:db23661bb3569a0c"
    },
    "packages/quality-gate/src/trace-exporter.ts": {
      "*": "surf1:6dd7ebf8fdbb9490"
    },
    "packages/workbench-graph/src/codec.ts": {
      "*": "surf1:e22f4a28ce22c501"
    }
  },
  "conclusion": "在线 Eval 轨迹导出与 Skill 候选已统一收口至 quality-gate；下一步围绕「任务图作架构入口、可 Eval 注记格式与版本/假设隔离、在线 Eval 归因闭环及离线 .eval-bench 实网验证」推进。",
  "extraAnchors": [
    {
      "kind": "module",
      "moduleId": "workbench-graph"
    },
    {
      "kind": "module",
      "moduleId": "roles-epic"
    }
  ],
  "kind": "decision",
  "topic": "在线 Eval 收归 quality-gate 与下一步 Agentic Git 演进方向",
  "trustState": "verified",
  "updatedAt": "2026-12-08T08:50:43.709Z",
  "updatedBy": "human",
  "verifiedBy": "human"
}
---
## 适用条件（When / Scope）
面向 `dsh-workbench` 在 `quality-gate` 完成在线 Eval 基础设施收口后的下一阶段演进；约束范围涵盖在线评测（`quality-gate`）、拓扑记忆（`workbench-graph`）、任务图编排（`roles-epic`）与仓外基准（`../.eval-bench/`）。

## 核心定位共识（Claim）
1. **Agentic Git 分层定位**：不重造 Git 底层对象库，而是在 Git 之上构建 Agent-native 协作控制面与语义表达协议——**Repo（Git）**承载代码 + 同版本演进的拓扑主线注记；**Server / 控制面**承载任务图（Epic DAG）、分支隔离调度与过程态试错（本地 SQLite 为单机原型，长远可云端托管）。
2. **注记与文档的唯一本质区别**：仅在于**拓扑挂靠**（显式绑定架构图的节点或边，用于拓扑导航与自动保鲜）；长短、长期/临时均非本质。
3. **在线与离线 Eval 分工**：在线 Eval 先统一收口到 `@dsh-workbench/quality-gate`（`trace-exporter.ts` 与 `skill-candidates.ts` 已从 `workbench-ui` 下沉），不提前拆第 6 个运行时包；离线 A/B 对照与消融实验继续保持在独立仓外包 `../.eval-bench/`。

## 下一步要做啥（Next Steps）
1. **任务图与架构图入口打通**：把任务图节点的注记定位为进入架构图的入口指针（`moduleId` / `claimPaths` → 触发架构 `search` / `tree`）；单次试错与猜测留任务节点过程态，只有经检验且贴合主线的结论在收口时回流主线注记。
2. **注记「可 Eval 格式 + 版本与标签收敛」**：
   - 正文推广可机检/可评测的固定槽位（适用条件 / 核心断言 / 违反风险 / 验证依据）；
   - 按作用与生命周期收口标签心智（结构说明 / 决策替代链 / 跨边界链路 / 约束红线 + 非稳态待消化项）；
   - 严格隔离三类未验证内容：单次试错（任务节点过程态）、挂点待核验假设（拓扑 `[UNVERIFIED]` 沉底且收口强制结案）、宏观 RFC 草案（独立 `docs/proposals/` 目录，默认不注入执行 Worker）。
3. **在 `quality-gate` 上补齐在线 Eval 闭环**：
   - 接入任务进行中的低延迟偏航监控与早停（不只守 Pre-PR 出口）；
   - 打通「注记命中 / 视图格式」与「返工率 / 探索轮次 / 误导率」的在线归因，淘汰低质或误导注记；
   - 补齐门禁通过后自动驱动 `roles-epic.handleNodeOutcome` 结算与 Scribe 收口反馈。
4. **离线实网验证与云端控制面演进**：配置模型路由后跑通 `../.eval-bench --runner dsh` 留出集 A/B 回归与单条注记/4 视图消融；待在线 Eval 闭环成型后再评估是否将 `quality-gate` 更名/演进为 `workbench-eval` 及推进任务图服务端化。

## 验证与约束（Check / Guardrail）
- 严守 5 包无环依赖 DAG（`code-analysis -> workbench-graph -> roles-epic -> quality-gate -> workbench-ui`）与共享 SQLite 严格 6 表上限。
- 严禁将未验证猜测与已验证主线事实混在同一默认排序层。