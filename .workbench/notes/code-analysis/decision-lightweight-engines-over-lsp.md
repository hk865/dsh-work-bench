--- knowledge-note@1
{
  "anchor": {
    "kind": "module",
    "moduleId": "code-analysis"
  },
  "basisFiles": [
    "packages/code-analysis/src/index.ts",
    "packages/code-analysis/src/service.ts",
    "packages/code-analysis/src/workspace/cpp-source-index.ts"
  ],
  "basisHashes": {
    "packages/code-analysis/src/index.ts": "0ad4326ce4a94bf84fafcc144ac20a4b3d8e621d",
    "packages/code-analysis/src/service.ts": "5a75888b856b94c2954ecdce0607d2e6fcb3a3d3",
    "packages/code-analysis/src/workspace/cpp-source-index.ts": "93c80ae06fdfd7e7c650842138d424f5d8e1efc4"
  },
  "conclusion": "多 Worktree 并发短会话场景优先进程可控性与低内存开销，放弃跨工程常驻 LSP 状态同步。",
  "extraAnchors": [],
  "kind": "decision",
  "topic": "多语言静态分析采用内嵌 TS 编译器 + 隔离常驻 ast/libclang，而非重型 IDE LSP 集群",
  "trustState": "verified",
  "updatedAt": "2026-12-04T18:34:51.861Z",
  "updatedBy": "scribe"
}
---
## 背景与约束
多 Worktree 并行调度时会拉起大量短寿命 Worker，且插件卸载时必须能同步清理分析句柄、不留孤儿后台服务。

## 决定
- TypeScript 内嵌 typescript 编译器 API 配合轻量扫描，查单文件直走快路径；
- Python 与 C++ 各自通过 python3 -I -S（隔离用户站点包）运行 scripts/python-source-query.py（stdlib ast）与 scripts/cpp-source-query.py（libclang.so.1）；
- C++ 单独存进 CppSourceIndex，不混入 TS/Python 通用行缓存。

## 被否决方案与代价
否决为每个 Worktree 拉起 tsserver / pyright / clangd 进程集群：内存与冷启动开销过大且难与插件生命周期同步收尾。代价是复杂跨宏或动态类型的深语义分析精度略弱于完整 IDE。

## 何时推翻
若后续强依赖跨多仓库复杂宏展开/全语义诊断，可按单一共享只读语言服务补接，再重写本决策。