/**
 * `@dsh-workbench/workbench-graph` 统一拓扑视图与维护投影：
 * - 安全 `supersedes` 同域折叠与环/多后继异常检测；
 * - Search Markdown 渲染（按有效状态排序与卡片边界裁剪）；
 * - Doc 视图（3 层结构、4 语义章节、12 KiB 块边界游标分页与 `depth=2` 符号展示）；
 * - Tree 视图（Zero-Scan `file_graph` 快照复用、formal/import 聚合、`typeOnly` 方向规则、环/钻石区分、Hub 止步、动态桥接）；
 * - Trace 视图（`flow.steps` 逐步独立新鲜度与执行边校验）。
 */

import { createHash } from 'node:crypto';
import type { SymbolQueryResult } from '@dsh-workbench/code-analysis';
import {
  formatAnchorString,
  parseAnchorString,
  type EdgeAnchorV1,
  type NodeAnchorV1,
  type NoteAnchorV1,
  type NoteFileV1,
} from './codec.js';
import type { SupersedesIssue } from './doc-linter.js';
import { pathOwnershipOf } from './formal-diff.js';
import {
  TRUSTED_VERIFIER_ROLES,
  anchorMatchesModuleId,
  compareAscii,
  deriveEffectiveNoteStatus,
  formatEffectiveStatusBadge,
  resolveFormalEdgeForAnchor,
  truncateUtf8,
} from './note-helpers.js';
import type {
  EffectiveNoteStatus,
  GraphFindHit,
  GraphFindResult,
  GraphTreeDirection,
  IndexedNoteSummary,
  LoadedArchitectureCatalog,
  ObservedFileGraphSnapshot,
  PendingVerifyReason,
  VerifyReason,
  VerifyState,
} from './service-types.js';
import type { NoteTrustState } from './codec.js';

const DEFAULT_SEARCH_MD_BYTES = 8 * 1024;
const DEFAULT_DOC_PAGE_BYTES = 12 * 1024;
const DEFAULT_TREE_BYTES = 10 * 1024;
const DEFAULT_TRACE_BYTES = 12 * 1024;

const MAX_ROOT_NEIGHBORS = 4;
const MAX_BRANCH_CHILDREN = 2;
const MAX_TREE_NODES = 12;
const DEFAULT_HUB_DEGREE_THRESHOLD = 32;
const MAX_TRACE_STEPS = 12;

/** 笔记综合状态排序权重：`verified(4) > observed(3) > pending(2) > stale(1)`。 */
export function effectiveStatusRank(status: EffectiveNoteStatus): number {
  switch (status) {
    case 'verified':
      return 4;
    case 'observed':
      return 3;
    case 'pending':
      return 2;
    case 'stale':
      return 1;
  }
}

function noteEffectiveRank(note: IndexedNoteSummary): number {
  return effectiveStatusRank(
    deriveEffectiveNoteStatus(note.trustState, note.verifyState, note.verifyReasons),
  );
}

function noteStatusBadge(note: IndexedNoteSummary): string {
  return formatEffectiveStatusBadge(
    note.trustState,
    note.verifyState,
    note.verifyReason,
    note.verifyReasons,
  );
}

/** 可参与 `supersedes` 安全折叠的最小笔记投影字段集合。 */
export interface SupersedesFoldableNote {
  noteId: string;
  anchorStr: string;
  extraAnchors: readonly string[];
  topic: string;
  trustState?: NoteTrustState;
  verifiedBy?: string;
  verifiedContentMatch?: boolean;
  supersedes?: string;
  verifyState: VerifyState;
  verifyReason: VerifyReason;
  verifyReasons: readonly PendingVerifyReason[];
}

function noteScopeKey(note: SupersedesFoldableNote): string {
  const sortedExtra = [...new Set(note.extraAnchors)].sort(compareAscii);
  return JSON.stringify([note.anchorStr, sortedExtra, note.topic.trim().toLowerCase()]);
}

function isScribeVerifiedClean(note: SupersedesFoldableNote): boolean {
  // 仅当笔记携带来自受信任角色（scribe/human）的核验署名、库内 verifiedBlobSha 匹配内容 SHA 且基线干净时，才允许触发旧版折叠。
  return (
    note.trustState === 'verified'
    && TRUSTED_VERIFIER_ROLES.has(note.verifiedBy ?? '')
    && note.verifiedContentMatch === true
    && deriveEffectiveNoteStatus(note.trustState, note.verifyState, note.verifyReasons) === 'verified'
  );
}

/** O(N) 三色 DFS 检测全部 `supersedes` 环路节点。 */
function detectSupersedesCycleNoteIds(notes: readonly SupersedesFoldableNote[]): Set<string> {
  const byId = new Map(notes.map(n => [n.noteId, n]));
  const color = new Map<string, 1 | 2>();
  const cycleIds = new Set<string>();

  for (const note of notes) {
    if (!note.supersedes || color.has(note.noteId)) continue;
    const path: string[] = [];
    const indexById = new Map<string, number>();
    let cur: string | undefined = note.noteId;
    while (cur && byId.has(cur)) {
      const c = color.get(cur);
      if (c === 2) break;
      if (c === 1) {
        const startIdx = indexById.get(cur);
        if (startIdx !== undefined) {
          for (let i = startIdx; i < path.length; i += 1) {
            cycleIds.add(path[i]!);
          }
        }
        break;
      }
      color.set(cur, 1);
      indexById.set(cur, path.length);
      path.push(cur);
      cur = byId.get(cur)?.supersedes;
    }
    for (const id of path) {
      color.set(id, 2);
    }
  }
  return cycleIds;
}

export interface SupersedesFoldingResult<T extends SupersedesFoldableNote = IndexedNoteSummary> {
  readonly visibleNotes: T[];
  readonly foldedCount: number;
  readonly supersededByMap: Map<string, string>;
}

/**
 * 安全折叠被 Scribe/Human 核验且同作用域唯一后继替代的旧版笔记；
 * 可传入全仓投影 `scopeNotes` 作为替代链上下文，避免分页/检索子集漏判竞争后继或环路。
 */
export function resolveSupersedesFolding<T extends SupersedesFoldableNote>(
  notes: readonly T[],
  scopeNotes?: readonly SupersedesFoldableNote[],
): SupersedesFoldingResult<T> {
  const contextNotes: readonly SupersedesFoldableNote[] = scopeNotes ?? notes;
  const byId = new Map(contextNotes.map(n => [n.noteId, n]));
  const cycleIds = detectSupersedesCycleNoteIds(contextNotes);
  const verifiedSuccessorsByTarget = new Map<string, SupersedesFoldableNote[]>();

  for (const note of contextNotes) {
    if (!note.supersedes) continue;
    const target = byId.get(note.supersedes);
    if (!target) continue;
    if (cycleIds.has(note.noteId) || cycleIds.has(target.noteId)) continue;
    if (isScribeVerifiedClean(note) && noteScopeKey(note) === noteScopeKey(target)) {
      const list = verifiedSuccessorsByTarget.get(target.noteId) ?? [];
      list.push(note);
      verifiedSuccessorsByTarget.set(target.noteId, list);
    }
  }

  const directFoldMap = new Map<string, string>();
  for (const [targetId, successors] of verifiedSuccessorsByTarget.entries()) {
    if (successors.length === 1) {
      directFoldMap.set(targetId, successors[0]!.noteId);
    }
  }

  // O(N) 记忆化解析每个被折叠节点最终指向的末端替代笔记。
  const supersededByMap = new Map<string, string>();
  const resolveTerminal = (startId: string): string => {
    const cached = supersededByMap.get(startId);
    if (cached !== undefined) return cached;
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur = startId;
    while (directFoldMap.has(cur) && !supersededByMap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      cur = directFoldMap.get(cur)!;
    }
    const terminal = supersededByMap.get(cur) ?? cur;
    for (const id of chain) {
      supersededByMap.set(id, terminal);
    }
    return terminal;
  };
  for (const targetId of directFoldMap.keys()) {
    resolveTerminal(targetId);
  }

  const visibleNotes = notes.filter(n => !supersededByMap.has(n.noteId));
  return {
    visibleNotes,
    foldedCount: notes.length - visibleNotes.length,
    supersededByMap,
  };
}

/** 扫描笔记集合中的 `supersedes` 成环、悬空引用与同作用域多竞争核验后继异常，供 `doc-linter` 报告。 */
export function analyzeSupersedesIssues(notes: readonly IndexedNoteSummary[]): SupersedesIssue[] {
  const issues: SupersedesIssue[] = [];
  const byId = new Map(notes.map(n => [n.noteId, n]));
  const cycleIds = detectSupersedesCycleNoteIds(notes);

  for (const noteId of [...cycleIds].sort(compareAscii)) {
    const note = byId.get(noteId);
    if (note) {
      issues.push({
        noteId: note.noteId,
        path: note.path,
        reason: 'supersedes_cycle',
      });
    }
  }

  const verifiedSuccessorsByTarget = new Map<string, IndexedNoteSummary[]>();
  for (const note of notes) {
    if (!note.supersedes) continue;
    const target = byId.get(note.supersedes);
    if (!target) {
      issues.push({
        noteId: note.noteId,
        path: note.path,
        reason: `dangling_supersedes:${note.supersedes}`,
      });
      continue;
    }
    if (cycleIds.has(note.noteId) || cycleIds.has(target.noteId)) continue;
    if (isScribeVerifiedClean(note) && noteScopeKey(note) === noteScopeKey(target)) {
      const list = verifiedSuccessorsByTarget.get(target.noteId) ?? [];
      list.push(note);
      verifiedSuccessorsByTarget.set(target.noteId, list);
    }
  }

  for (const [targetId, successors] of [...verifiedSuccessorsByTarget.entries()].sort((a, b) => compareAscii(a[0], b[0]))) {
    if (successors.length <= 1) continue;
    const sortedSucc = [...successors].sort((a, b) => compareAscii(a.noteId, b.noteId));
    for (const succ of sortedSucc) {
      issues.push({
        noteId: succ.noteId,
        path: succ.path,
        reason: `competing_verified_successors:${targetId}`,
      });
    }
  }

  return issues;
}

function badgeForFindHit(hit: GraphFindHit, badgeByNoteId?: ReadonlyMap<string, string>): string {
  if (hit.kind !== 'note') return hit.kind;
  if (badgeByNoteId?.has(hit.id)) return badgeByNoteId.get(hit.id)!;
  if (hit.effectiveStatus) return hit.effectiveStatus;
  if (hit.verifyState === 'needs_verification') return 'pending';
  return hit.trustState ?? 'observed';
}

/** 将 `graph_find` 命中结果渲染为卡片边界对齐的结构化 Markdown（默认 <= 8 KiB）。 */
export function renderSearchMarkdown(
  result: GraphFindResult,
  maxBytes = DEFAULT_SEARCH_MD_BYTES,
  badgeByNoteId?: ReadonlyMap<string, string>,
  allFoldedSupersededBy?: Readonly<Record<string, string>>,
): string {
  const hintPool = allFoldedSupersededBy ?? result.supersededBy ?? {};
  const entriesForShownHits = (shownCount: number): Array<[string, string]> => {
    const shownIds = new Set(
      result.hits.slice(0, shownCount).filter(h => h.kind === 'note').map(h => h.id),
    );
    return Object.entries(hintPool).filter(([, nextId]) => !shownIds.has(nextId));
  };
  const headerFor = (shownCount: number): string => {
    const metaParts = [`命中 ${result.total} 条`, `实际展示 ${shownCount} 条`];
    if ((result.supersededCount ?? 0) > 0) {
      metaParts.push(`已折叠旧版 ${result.supersededCount} 条`);
    }
    if ((result.staleMatchCount ?? 0) > 0) {
      metaParts.push(`陈旧命中 ${result.staleMatchCount} 条`);
    }
    const supersededEntries = entriesForShownHits(shownCount);
    const supersededHintLine =
      supersededEntries.length > 0
        ? `\n- 替代指引: ${supersededEntries
            .slice(0, 5)
            .map(([oldId, nextId]) => `\`note:${oldId}\` -> \`note:${nextId}\``)
            .join(', ')}${supersededEntries.length > 5 ? ` (+${supersededEntries.length - 5} more)` : ''}`
        : '';
    return `## 检索结果: ${result.query || '(all)'} (${result.kind})\n- ${metaParts.join(' · ')}${supersededHintLine}`;
  };
  if (result.hits.length === 0) {
    return truncateUtf8(`${headerFor(0)}\n\n_(无匹配结果)_`, maxBytes).text;
  }

  const cards = result.hits.map((hit, idx) => {
    const badge = badgeForFindHit(hit, badgeByNoteId);
    const lines = [
      `### ${idx + 1}. ${hit.title} [${badge}]`,
      `- 位置: \`${hit.path ?? hit.id}\``,
      `- 锚点: \`${hit.anchorStr ?? hit.subtitle}\``,
      `- 命中: ${hit.snippet || hit.subtitle}`,
    ];
    if (hit.basisFiles && hit.basisFiles.length > 0) {
      lines.push(`- 依据: ${hit.basisFiles.join(', ')}`);
    }
    return lines.join('\n');
  });

  const footerFor = (omitted: number): string =>
    omitted > 0 ? `\n\n> +${omitted} more（未展示或受 8 KiB 预算限制，请收窄关键词或调大 limit）` : '';

  const baseHidden = Math.max(0, result.total - result.hits.length);
  const included: string[] = [];
  for (let i = 0; i < cards.length; i += 1) {
    const remainingCards = cards.length - (i + 1) + baseHidden;
    const candidate = `${headerFor(included.length + 1)}\n\n${[...included, cards[i]!].join('\n\n')}${footerFor(remainingCards)}`;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      included.push(cards[i]!);
    } else {
      break;
    }
  }

  if (included.length === 0) {
    // 单卡本身超限时保留首卡安全截断，且严格守住 maxBytes 总预算。
    const singleFooter = footerFor(Math.max(0, result.total - 1));
    const budget = Math.max(0, maxBytes - Buffer.byteLength(singleFooter, 'utf8'));
    const text = `${truncateUtf8(`${headerFor(1)}\n\n${cards[0]!}`, budget).text}${singleFooter}`;
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : truncateUtf8(text, maxBytes).text;
  }

  const omitted = Math.max(0, result.total - included.length);
  const out = `${headerFor(included.length)}\n\n${included.join('\n\n')}${footerFor(omitted)}`;
  return Buffer.byteLength(out, 'utf8') <= maxBytes ? out : truncateUtf8(out, maxBytes).text;
}

interface DocCursorPayload {
  v: 1;
  target: string;
  digest: string;
  offset: number;
}

function encodeDocCursor(payload: DocCursorPayload): string {
  return `doc1:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

function decodeDocCursor(raw: string): DocCursorPayload | null {
  if (!raw.startsWith('doc1:')) return null;
  try {
    const json = Buffer.from(raw.slice('doc1:'.length), 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as Partial<DocCursorPayload>;
    if (
      parsed.v === 1
      && typeof parsed.target === 'string'
      && typeof parsed.digest === 'string'
      && typeof parsed.offset === 'number'
      && Number.isSafeInteger(parsed.offset)
      && parsed.offset >= 0
    ) {
      return parsed as DocCursorPayload;
    }
  } catch {
    return null;
  }
  return null;
}

function sortByDocTopicAndStatus(a: IndexedNoteSummary, b: IndexedNoteSummary): number {
  const topicCmp = compareAscii(a.topic.trim().toLowerCase(), b.topic.trim().toLowerCase());
  if (topicCmp !== 0) return topicCmp;
  const rankDiff = noteEffectiveRank(b) - noteEffectiveRank(a);
  if (rankDiff !== 0) return rankDiff;
  return compareAscii(a.noteId, b.noteId);
}

function formatDocNoteLine(note: IndexedNoteSummary, moduleId: string): string {
  const badge = noteStatusBadge(note);
  const nextHops = [note.anchorStr, ...note.extraAnchors].filter(a => !anchorMatchesModuleId(a, moduleId));
  const basisPart = note.basisFiles.length > 0 ? ` | basis: ${note.basisFiles.join(', ')}` : '';
  const nextPart = nextHops.length > 0 ? ` | next: ${nextHops.join(', ')}` : '';
  return `- \`note:${note.noteId}\` [${badge}] (${note.kind}) ${note.topic}: ${note.conclusion}${basisPart}${nextPart}`;
}

function extractNodeModuleOwner(
  node: NodeAnchorV1,
  catalog: LoadedArchitectureCatalog,
): string | null {
  if (node.kind === 'module' || node.kind === 'interface') return node.moduleId;
  const own = pathOwnershipOf(
    node.path,
    catalog.modules.map(m => ({ value: m, paths: m.paths })),
  );
  return own.status === 'owner' ? own.owner.id : null;
}

function edgeTouchesModule(
  edge: EdgeAnchorV1,
  moduleId: string,
  catalog: LoadedArchitectureCatalog,
): boolean {
  return (
    extractNodeModuleOwner(edge.from, catalog) === moduleId
    || extractNodeModuleOwner(edge.to, catalog) === moduleId
  );
}

export interface ModuleDocViewRenderResult {
  readonly summary: string;
  readonly nextCursor?: string;
  readonly omittedCount?: number;
  readonly supersededCount: number;
  readonly visibleNotes: IndexedNoteSummary[];
  readonly pageNoteIds: string[];
  readonly cursorStale: boolean;
  readonly byteTruncated: boolean;
}

/**
 * 渲染 `module:<id>` 按需 Doc 视图：
 * 1) 严格划分三层：主锚点导读（`docOrder` 优先 + 4 语义章节）、`extraAnchors` 相关说明、子资源与拓扑下钻计数；
 * 2) `depth >= 2` 时将 `observed.symbols` 直接渲染进 `summary`；
 * 3) 按 Markdown 块边界分页（<= 12 KiB/页），带摘要校验游标。
 */
export function renderModuleDocView(input: {
  module: LoadedArchitectureCatalog['modules'][number];
  catalog: LoadedArchitectureCatalog;
  linkedNotes: readonly IndexedNoteSummary[];
  edgeNotes: readonly IndexedNoteSummary[];
  subFileNoteCount: number;
  scopeNotes?: readonly SupersedesFoldableNote[];
  observedSymbols?: SymbolQueryResult;
  cursor?: string;
  maxBytes?: number;
}): ModuleDocViewRenderResult {
  const { module: mod, catalog, linkedNotes, edgeNotes, subFileNoteCount, scopeNotes, observedSymbols } = input;
  const maxBytes = input.maxBytes ?? DEFAULT_DOC_PAGE_BYTES;
  const modAnchor = `module:${mod.id}`;

  const primaryRaw = linkedNotes.filter(n => n.anchorStr === modAnchor);
  const allFolding = resolveSupersedesFolding(linkedNotes, scopeNotes);
  const visibleSet = new Set(allFolding.visibleNotes.map(n => n.noteId));

  const primaryVisible = primaryRaw.filter(n => visibleSet.has(n.noteId));
  const extraVisible = allFolding.visibleNotes.filter(
    n =>
      !anchorMatchesModuleId(n.anchorStr, mod.id)
      && n.extraAnchors.some(e => anchorMatchesModuleId(e, mod.id)),
  );

  const visibleEdgeNotes = resolveSupersedesFolding(edgeNotes, scopeNotes).visibleNotes;
  const ifaceNoteCount = allFolding.visibleNotes.filter(n =>
    n.anchorStr.startsWith(`interface:${mod.id}/`),
  ).length;
  const edgeNoteCount = visibleEdgeNotes.filter(n => {
    if (n.anchor?.kind === 'edge' && edgeTouchesModule(n.anchor, mod.id, catalog)) return true;
    return n.extraAnchors.some(raw => {
      const parsed = parseAnchorString(raw);
      return parsed?.kind === 'edge' && edgeTouchesModule(parsed, mod.id, catalog);
    });
  }).length;

  const headerLines = [
    `## Module \`${mod.id}\` (${mod.name})`,
    `- Responsibility: ${mod.responsibility}`,
    `- Paths: ${mod.paths.join(', ') || '(none)'}`,
    `- DependsOn: ${mod.dependsOn.map(d => `${d.to} (${d.reason})`).join('; ') || '(none)'}`,
    `- Interfaces: ${mod.interfaces.map(i => `${i.id}: ${i.paths.join(', ')}`).join('; ') || '(none)'}`,
    `- Linked notes: ${allFolding.visibleNotes.length}${allFolding.foldedCount > 0 ? ` (folded superseded: ${allFolding.foldedCount})` : ''}`,
  ];

  const orderedPrimary = primaryVisible
    .filter(n => typeof n.docOrder === 'number')
    .sort((a, b) => {
      const orderDiff = a.docOrder! - b.docOrder!;
      if (orderDiff !== 0) return orderDiff;
      const rankDiff = noteEffectiveRank(b) - noteEffectiveRank(a);
      if (rankDiff !== 0) return rankDiff;
      return compareAscii(a.noteId, b.noteId);
    });
  const unorderedPrimary = primaryVisible.filter(n => typeof n.docOrder !== 'number');

  const chapters: Array<{ title: string; notes: IndexedNoteSummary[] }> = [
    {
      title: '### 概览',
      notes: unorderedPrimary.filter(n => n.kind === 'understanding').sort(sortByDocTopicAndStatus),
    },
    {
      title: '### 设计取舍',
      notes: unorderedPrimary
        .filter(n => n.kind === 'decision' || n.kind === 'tradeoff')
        .sort(sortByDocTopicAndStatus),
    },
    {
      title: '### 约定与行为',
      notes: unorderedPrimary
        .filter(n => n.kind === 'convention' || n.kind === 'flow' || n.kind === 'pitfall')
        .sort(sortByDocTopicAndStatus),
    },
    {
      title: '### 补充与待解',
      notes: unorderedPrimary
        .filter(
          n =>
            n.kind !== 'understanding'
            && n.kind !== 'decision'
            && n.kind !== 'tradeoff'
            && n.kind !== 'convention'
            && n.kind !== 'flow'
            && n.kind !== 'pitfall',
        )
        .sort(sortByDocTopicAndStatus),
    },
  ];

  type DocBlock = { chapterTitle?: string; noteId?: string; text: string };
  const blocks: DocBlock[] = [{ text: headerLines.join('\n') }];

  if (orderedPrimary.length > 0) {
    for (let i = 0; i < orderedPrimary.length; i += 1) {
      const note = orderedPrimary[i]!;
      const line = formatDocNoteLine(note, mod.id);
      blocks.push({
        chapterTitle: '### 核心导读',
        noteId: note.noteId,
        text: i === 0 ? `### 核心导读\n${line}` : line,
      });
    }
  }

  for (const chapter of chapters) {
    if (chapter.notes.length === 0) continue;
    for (let i = 0; i < chapter.notes.length; i += 1) {
      const note = chapter.notes[i]!;
      const line = formatDocNoteLine(note, mod.id);
      blocks.push({
        chapterTitle: chapter.title,
        noteId: note.noteId,
        text: i === 0 ? `${chapter.title}\n${line}` : line,
      });
    }
  }

  if (extraVisible.length > 0) {
    const sortedExtra = [...extraVisible].sort(sortByDocTopicAndStatus);
    for (let i = 0; i < sortedExtra.length; i += 1) {
      const n = sortedExtra[i]!;
      const badge = noteStatusBadge(n);
      const line = `- \`note:${n.noteId}\` [${badge}] ${n.conclusion}`;
      blocks.push({
        chapterTitle: '### 相关说明',
        noteId: n.noteId,
        text: i === 0 ? `### 相关说明\n${line}` : line,
      });
    }
  }

  blocks.push({
    text: [
      '### 下钻指引',
      `- 子资源笔记计数: 接口 ${ifaceNoteCount} · 文件 ${subFileNoteCount} · 关系边 ${edgeNoteCount}`,
      `- 拓扑邻域: \`graph_look("module:${mod.id}", { view: "tree" })\` · 文件详情: \`graph_look("file:<path>")\``,
    ].join('\n'),
  });

  if (observedSymbols) {
    const shown = observedSymbols.items.slice(0, 15);
    const symLines = [
      `### Observed Symbols (${observedSymbols.items.length})`,
      ...shown.map(s => {
        const name = s.name ?? s.expression ?? '(anonymous)';
        const kind = s.kind ? ` [${s.kind}]` : '';
        const pathPart = s.path ? ` — \`${s.path}\`` : '';
        return `- \`${name}\`${kind}${pathPart}`;
      }),
    ];
    if (observedSymbols.items.length > shown.length || observedSymbols.hasMore || observedSymbols.totalMatched > shown.length) {
      const extra = Math.max(observedSymbols.totalMatched, observedSymbols.items.length) - shown.length;
      symLines.push(`- ...+${extra > 0 ? extra : 'more'} symbols`);
    }
    if (shown.length === 0) {
      symLines.push('- (none)');
    }
    blocks.push({ text: symLines.join('\n') });
  }

  const digest = createHash('sha256')
    .update(blocks.map(b => b.text).join('\n\n'), 'utf8')
    .digest('hex')
    .slice(0, 16);

  let startOffset = 0;
  let cursorStale = false;
  if (input.cursor) {
    const decodedCursor = decodeDocCursor(input.cursor);
    if (
      !decodedCursor
      || decodedCursor.target !== modAnchor
      || decodedCursor.digest !== digest
      || decodedCursor.offset >= blocks.length
    ) {
      cursorStale = true;
    } else {
      startOffset = decodedCursor.offset;
    }
  }

  const noticePrefix = cursorStale
    ? '> ⚠️ 分页游标已过期或内容已变更，已从第 1 页重新展示（请省略或更新 cursor）。\n\n'
    : '';

  const renderSlice = (endIdxExclusive: number, nextCursor?: string, omitted?: number): string => {
    const parts: string[] = [];
    let lastChapter: string | undefined;
    for (let i = startOffset; i < endIdxExclusive; i += 1) {
      const blk = blocks[i]!;
      // 若续页起点恰好落在某章节中部，补齐章节标题以维持合法 Markdown 结构。
      if (i === startOffset && blk.chapterTitle && !blk.text.startsWith(`${blk.chapterTitle}\n`)) {
        parts.push(`${blk.chapterTitle} (续)\n${blk.text}`);
        lastChapter = blk.chapterTitle;
      } else if (blk.chapterTitle && blk.chapterTitle === lastChapter) {
        const prev = parts[parts.length - 1]!;
        parts[parts.length - 1] = `${prev}\n${blk.text}`;
      } else {
        parts.push(blk.text);
        lastChapter = blk.chapterTitle;
      }
    }
    const footer =
      nextCursor && omitted && omitted > 0
        ? `\n\n> +${omitted} more（继续翻页请传 cursor: "${nextCursor}"）`
        : '';
    return `${noticePrefix}${parts.join('\n\n')}${footer}`;
  };

  let endIdx = startOffset;
  while (endIdx < blocks.length) {
    const candidateEnd = endIdx + 1;
    const omitted = blocks.length - candidateEnd;
    const candidateCursor = omitted > 0 ? encodeDocCursor({ v: 1, target: modAnchor, digest, offset: candidateEnd }) : undefined;
    const candidateText = renderSlice(candidateEnd, candidateCursor, omitted);
    if (Buffer.byteLength(candidateText, 'utf8') <= maxBytes) {
      endIdx = candidateEnd;
    } else {
      break;
    }
  }

  const collectPageNoteIds = (toIdxExclusive: number): string[] => [
    ...new Set(
      blocks
        .slice(startOffset, toIdxExclusive)
        .map(b => b.noteId)
        .filter((id): id is string => typeof id === 'string'),
    ),
  ];

  if (endIdx === startOffset) {
    // 单个超大块兜底安全截断，保证推进游标且严守 maxBytes 上限。
    endIdx = Math.min(blocks.length, startOffset + 1);
    const omitted = blocks.length - endIdx;
    const nextCursor = omitted > 0 ? encodeDocCursor({ v: 1, target: modAnchor, digest, offset: endIdx }) : undefined;
    const footer = nextCursor ? `\n\n> +${omitted} more（继续翻页请传 cursor: "${nextCursor}"）` : '';
    const bodyBudget = Math.max(0, maxBytes - Buffer.byteLength(footer, 'utf8'));
    const rawJoined = `${truncateUtf8(renderSlice(endIdx), bodyBudget).text}${footer}`;
    const text = Buffer.byteLength(rawJoined, 'utf8') <= maxBytes
      ? rawJoined
      : truncateUtf8(rawJoined, maxBytes).text;
    return {
      summary: text,
      ...(nextCursor ? { nextCursor, omittedCount: omitted } : {}),
      supersededCount: allFolding.foldedCount,
      visibleNotes: allFolding.visibleNotes,
      pageNoteIds: collectPageNoteIds(endIdx),
      cursorStale,
      byteTruncated: true,
    };
  }

  const omittedCount = blocks.length - endIdx;
  const nextCursor =
    omittedCount > 0 ? encodeDocCursor({ v: 1, target: modAnchor, digest, offset: endIdx }) : undefined;
  return {
    summary: renderSlice(endIdx, nextCursor, omittedCount),
    ...(nextCursor ? { nextCursor, omittedCount } : {}),
    supersededCount: allFolding.foldedCount,
    visibleNotes: allFolding.visibleNotes,
    pageNoteIds: collectPageNoteIds(endIdx),
    cursorStale,
    byteTruncated: false,
  };
}

interface TreeEdgeRecord {
  fromKey: string;
  toKey: string;
  hasFormal: boolean;
  hasImport: boolean;
  importTypeOnly: boolean;
  fileEdgeCount: number;
  fileEdges: Set<string>;
  formalReasons: string[];
}

function ownerNodeKeyForPath(filePath: string, catalog: LoadedArchitectureCatalog): string {
  const own = pathOwnershipOf(
    filePath,
    catalog.modules.map(m => ({ value: m, paths: m.paths })),
  );
  return own.status === 'owner' ? `module:${own.owner.id}` : `file:${filePath}`;
}

function buildTreeEdges(
  isModuleRoot: boolean,
  catalog: LoadedArchitectureCatalog,
  snapshot: ObservedFileGraphSnapshot,
): TreeEdgeRecord[] {
  const edgeMap = new Map<string, TreeEdgeRecord>();
  const ensureEdge = (fromKey: string, toKey: string): TreeEdgeRecord => {
    const key = `${fromKey}\0${toKey}`;
    let rec = edgeMap.get(key);
    if (!rec) {
      rec = {
        fromKey,
        toKey,
        hasFormal: false,
        hasImport: false,
        importTypeOnly: true,
        fileEdgeCount: 0,
        fileEdges: new Set<string>(),
        formalReasons: [],
      };
      edgeMap.set(key, rec);
    }
    return rec;
  };

  if (isModuleRoot && catalog.adopted) {
    for (const dep of catalog.adopted.dependencies) {
      const fromKey = `module:${dep.from}`;
      const toKey = `module:${dep.to}`;
      if (fromKey === toKey) continue;
      const rec = ensureEdge(fromKey, toKey);
      rec.hasFormal = true;
      rec.formalReasons.push(dep.reason);
    }
  }

  if (snapshot.status === 'ready') {
    for (const imp of snapshot.edges) {
      const fromKey = isModuleRoot ? ownerNodeKeyForPath(imp.from, catalog) : `file:${imp.from}`;
      const toKey = isModuleRoot ? ownerNodeKeyForPath(imp.to, catalog) : `file:${imp.to}`;
      // 模块视图跳过同模块内文件间自环；文件视图保留文件自导入环（↺）。
      if (isModuleRoot && fromKey === toKey) continue;
      const rec = ensureEdge(fromKey, toKey);
      if (!rec.hasImport) {
        rec.hasImport = true;
        rec.importTypeOnly = imp.typeOnly;
      } else {
        rec.importTypeOnly = rec.importTypeOnly && imp.typeOnly;
      }
      rec.fileEdgeCount += 1;
      rec.fileEdges.add(`${imp.from}\0${imp.to}`);
    }
  }

  return [...edgeMap.values()];
}

function topEffectiveNote(notes: readonly IndexedNoteSummary[]): IndexedNoteSummary | null {
  if (notes.length === 0) return null;
  const folded = resolveSupersedesFolding(notes).visibleNotes;
  if (folded.length === 0) return null;
  const sorted = [...folded].sort((a, b) => {
    const rankDiff = noteEffectiveRank(b) - noteEffectiveRank(a);
    if (rankDiff !== 0) return rankDiff;
    return compareAscii(a.noteId, b.noteId);
  });
  return sorted[0]!;
}

/**
 * 渲染 `module:<id>` 或 `file:<path>` 的邻域拓扑 `Tree` 视图：
 * - 零 `codeAnalysis` 调用，仅消费 formal 目录与持久化 `file_graph` 快照；
 * - 严格实现方向性 `typeOnly` 折叠/保留、环（`↺`）与钻石重访（`[已见]`）、非根 Hub 止步（>= 32）、动态桥接与字节预算。
 */
export function renderTreeView(input: {
  rootAnchor: string;
  isModuleRoot: boolean;
  catalog: LoadedArchitectureCatalog;
  snapshot: ObservedFileGraphSnapshot;
  direction: GraphTreeDirection;
  depth: number;
  listNotesByAnchors: (anchorStrs: readonly string[]) => IndexedNoteSummary[];
  edgeNotes: readonly IndexedNoteSummary[];
  hubThreshold?: number;
  maxBytes?: number;
}): { summary: string; data: Record<string, unknown>; truncated: boolean } {
  const { rootAnchor, isModuleRoot, catalog, snapshot, direction, listNotesByAnchors, edgeNotes } = input;
  const depth = Math.max(1, Math.min(input.depth, 2));
  const hubThreshold = input.hubThreshold ?? DEFAULT_HUB_DEGREE_THRESHOLD;
  const maxBytes = input.maxBytes ?? DEFAULT_TREE_BYTES;

  const allEdges = buildTreeEdges(isModuleRoot, catalog, snapshot);
  const degreeByNode = new Map<string, number>();
  for (const e of allEdges) {
    degreeByNode.set(e.fromKey, (degreeByNode.get(e.fromKey) ?? 0) + 1);
    degreeByNode.set(e.toKey, (degreeByNode.get(e.toKey) ?? 0) + 1);
  }

  const notesByNodeCache = new Map<string, IndexedNoteSummary | null>();
  const getTopPrimaryNoteForNode = (nodeKey: string): IndexedNoteSummary | null => {
    if (notesByNodeCache.has(nodeKey)) return notesByNodeCache.get(nodeKey)!;
    const candidates = listNotesByAnchors([nodeKey]).filter(n => n.anchorStr === nodeKey);
    const picked = topEffectiveNote(candidates);
    notesByNodeCache.set(nodeKey, picked);
    return picked;
  };

  const extractEdgeAnchors = (note: IndexedNoteSummary): EdgeAnchorV1[] => {
    const out: EdgeAnchorV1[] = [];
    if (note.anchor?.kind === 'edge') out.push(note.anchor);
    for (const raw of note.extraAnchors) {
      const parsed = parseAnchorString(raw);
      if (parsed?.kind === 'edge') out.push(parsed);
    }
    return out;
  };

  const endpointKeyOf = (node: NodeAnchorV1): string => {
    if (!isModuleRoot) return formatAnchorString(node);
    const mod = extractNodeModuleOwner(node, catalog);
    return mod ? `module:${mod}` : formatAnchorString(node);
  };

  const visibleEdgePairSet = new Set(
    allEdges
      .filter(e => !(direction === 'downstream' && !e.hasFormal && e.hasImport && e.importTypeOnly))
      .map(e => `${e.fromKey}\0${e.toKey}`),
  );

  const getTopEdgeNote = (edge: TreeEdgeRecord): IndexedNoteSummary | null => {
    const matching = edgeNotes.filter(n =>
      extractEdgeAnchors(n).some(ea => {
        if (ea.source === 'dynamic') return false;
        if (ea.source === 'formal') {
          return (
            edge.hasFormal
            && endpointKeyOf(ea.from) === edge.fromKey
            && endpointKeyOf(ea.to) === edge.toKey
            && resolveFormalEdgeForAnchor(ea, catalog).status === 'matched'
          );
        }
        // import 边笔记必须真实对应此汇聚边内收录的文件导入对，禁止在纯 formal 边上错配。
        return edge.hasImport && edge.fileEdges.has(`${ea.from.path}\0${ea.to.path}`);
      }),
    );
    return topEffectiveNote(matching);
  };

  const getDynamicBridgesForNode = (
    nodeKey: string,
  ): Array<{ note: IndexedNoteSummary; label: string }> => {
    // 仅无任何结构化 edge 锚点的传统 link 笔记允许走节点锚点回退；携带 edge 锚点（formal/import/dynamic）时必须存在触达 nodeKey 的 dynamic 边。
    const direct = listNotesByAnchors([nodeKey]).filter(
      n =>
        n.kind === 'link'
        && extractEdgeAnchors(n).length === 0
        && (n.anchorStr === nodeKey || n.extraAnchors.includes(nodeKey)),
    );
    const dynamicEdges = edgeNotes.filter(n =>
      extractEdgeAnchors(n).some(
        ea =>
          ea.source === 'dynamic'
          && (endpointKeyOf(ea.from) === nodeKey || endpointKeyOf(ea.to) === nodeKey),
      ),
    );
    const merged = new Map<string, IndexedNoteSummary>();
    for (const n of [...direct, ...dynamicEdges]) merged.set(n.noteId, n);
    const visible = resolveSupersedesFolding([...merged.values()]).visibleNotes.sort((a, b) => {
      const rankDiff = noteEffectiveRank(b) - noteEffectiveRank(a);
      return rankDiff !== 0 ? rankDiff : compareAscii(a.noteId, b.noteId);
    });
    return visible.map(note => {
      let hasOut = false;
      let hasIn = false;
      for (const ea of extractEdgeAnchors(note)) {
        if (ea.source !== 'dynamic') continue;
        const fk = endpointKeyOf(ea.from);
        const tk = endpointKeyOf(ea.to);
        if (fk === nodeKey && tk !== nodeKey) hasOut = true;
        if (tk === nodeKey && fk !== nodeKey) hasIn = true;
      }
      const label =
        hasOut && !hasIn
          ? '⚡ 动态桥接出口'
          : hasIn && !hasOut
            ? '⚡ 动态桥接入口'
            : '⚡ 动态桥接';
      return { note, label };
    });
  };

  const statusBanner =
    snapshot.status === 'ready'
      ? snapshot.complete
        ? '[observed 就绪]'
        : '[observed 不完整]'
      : snapshot.status === 'cold'
        ? '[observed 未就绪]'
        : '[observed 快照已过期]';

  const lines: string[] = [
    `## Topology Tree \`${rootAnchor}\` (${direction}, depth=${depth}) ${statusBanner}`,
  ];
  const rootNote = getTopPrimaryNoteForNode(rootAnchor);
  if (rootNote) {
    lines.push(`- 节点说明: \`note:${rootNote.noteId}\` [${noteStatusBadge(rootNote)}] ${rootNote.conclusion}`);
  }
  for (const bridge of getDynamicBridgesForNode(rootAnchor).slice(0, 3)) {
    lines.push(`- ${bridge.label} [${noteStatusBadge(bridge.note)}] ${bridge.note.topic} (\`note:${bridge.note.noteId}\`)`);
  }

  const seenNodes = new Set<string>([rootAnchor]);
  const bestExpandedDepth = new Map<string, number>([[rootAnchor, 0]]);
  const visitedNodesList = [rootAnchor];
  const snapshotIncomplete = snapshot.status === 'ready' && !snapshot.complete;

  const selectEdgesForNode = (nodeKey: string): { kept: Array<{ edge: TreeEdgeRecord; neighbor: string }>; foldedTypeOnly: number } => {
    const raw = allEdges
      .filter(e => (direction === 'downstream' ? e.fromKey === nodeKey : e.toKey === nodeKey))
      .map(edge => ({ edge, neighbor: direction === 'downstream' ? edge.toKey : edge.fromKey }));

    let foldedTypeOnly = 0;
    const kept: Array<{ edge: TreeEdgeRecord; neighbor: string }> = [];
    for (const item of raw) {
      const isPureTypeOnly = !item.edge.hasFormal && item.edge.hasImport && item.edge.importTypeOnly;
      if (direction === 'downstream' && isPureTypeOnly) {
        foldedTypeOnly += 1;
        continue;
      }
      kept.push(item);
    }

    kept.sort((a, b) => {
      if (a.edge.hasFormal !== b.edge.hasFormal) return a.edge.hasFormal ? -1 : 1;
      if (b.edge.fileEdgeCount !== a.edge.fileEdgeCount) return b.edge.fileEdgeCount - a.edge.fileEdgeCount;
      return compareAscii(a.neighbor, b.neighbor);
    });

    return { kept, foldedTypeOnly };
  };

  interface TreeChildEntry {
    readonly kind: 'cycle' | 'seen' | 'node';
    readonly edge: TreeEdgeRecord;
    readonly neighbor: string;
    readonly nodeBox?: TreeNodeBox;
  }

  interface TreeNodeBox {
    readonly nodeKey: string;
    readonly currentDepth: number;
    readonly stoppedAsHub: boolean;
    readonly children: TreeChildEntry[];
    tailNotes: string[];
  }

  const rootBox: TreeNodeBox = {
    nodeKey: rootAnchor,
    currentDepth: 0,
    stoppedAsHub: false,
    children: [],
    tailNotes: [],
  };

  // 按层级 BFS 队列展开拓扑树并记录最短展开深度，确保第 1 层直连邻居优先于深层子节点获得节点预算。
  const bfsQueue: Array<{ box: TreeNodeBox; ancestors: Set<string> }> = [
    { box: rootBox, ancestors: new Set([rootAnchor]) },
  ];

  while (bfsQueue.length > 0) {
    const { box, ancestors } = bfsQueue.shift()!;
    if (box.currentDepth >= depth) continue;
    const { kept, foldedTypeOnly } = selectEdgesForNode(box.nodeKey);
    const branchLimit = box.currentDepth === 0 ? MAX_ROOT_NEIGHBORS : MAX_BRANCH_CHILDREN;

    let shownCount = 0;
    let omittedByBudget = 0;

    for (let i = 0; i < kept.length; i += 1) {
      const { edge, neighbor } = kept[i]!;
      const isCycle = ancestors.has(neighbor);
      const alreadySeen = !isCycle && seenNodes.has(neighbor);
      const needNewNodeBudget = !isCycle && !alreadySeen;
      if (shownCount >= branchLimit || (needNewNodeBudget && seenNodes.size >= MAX_TREE_NODES)) {
        omittedByBudget = kept.length - i;
        break;
      }
      shownCount += 1;

      if (isCycle) {
        box.children.push({ kind: 'cycle', edge, neighbor });
        continue;
      }
      if (alreadySeen) {
        box.children.push({ kind: 'seen', edge, neighbor });
        continue;
      }

      seenNodes.add(neighbor);
      bestExpandedDepth.set(neighbor, box.currentDepth + 1);
      visitedNodesList.push(neighbor);

      const degree = degreeByNode.get(neighbor) ?? 0;
      const canExpandNext = box.currentDepth + 1 < depth;
      const stoppedAsHub = canExpandNext && degree >= hubThreshold;
      const childBox: TreeNodeBox = {
        nodeKey: neighbor,
        currentDepth: box.currentDepth + 1,
        stoppedAsHub,
        children: [],
        tailNotes: [],
      };
      box.children.push({ kind: 'node', edge, neighbor, nodeBox: childBox });

      if (canExpandNext && !stoppedAsHub) {
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(neighbor);
        bfsQueue.push({ box: childBox, ancestors: nextAncestors });
      }
    }

    if (foldedTypeOnly > 0) box.tailNotes.push(`+${foldedTypeOnly} typeOnly`);
    if (omittedByBudget > 0) {
      box.tailNotes.push(
        snapshotIncomplete
          ? `+${omittedByBudget} more [数量未知]`
          : `+${omittedByBudget} more`,
      );
    } else if (snapshotIncomplete) {
      box.tailNotes.push('[数量未知]');
    }
  }

  const arrow = direction === 'downstream' ? '->' : '<-';
  const formatEdgeTags = (edge: TreeEdgeRecord): string => {
    const tags: string[] = [];
    if (edge.hasFormal) tags.push('[formal]');
    if (edge.hasImport) {
      if (direction === 'downstream' && edge.hasFormal && edge.importTypeOnly) {
        tags.push('[typeOnly-import folded]');
      } else {
        tags.push(edge.fileEdgeCount > 1 ? `[import×${edge.fileEdgeCount}]` : '[import]');
        if (direction === 'upstream' && edge.importTypeOnly) {
          tags.push('[typeOnly]');
        }
      }
    }
    return tags.join(' ');
  };

  const renderTreeBox = (box: TreeNodeBox, indent: string): void => {
    for (const child of box.children) {
      const tagsStr = formatEdgeTags(child.edge);
      const edgeNote = getTopEdgeNote(child.edge);
      const edgeNoteStr = edgeNote
        ? ` | 边笔记 \`note:${edgeNote.noteId}\` [${noteStatusBadge(edgeNote)}] ${edgeNote.conclusion}`
        : '';

      if (child.kind === 'cycle') {
        lines.push(`${indent}- ${arrow} \`${child.neighbor}\` ${tagsStr} ↺${edgeNoteStr}`);
        continue;
      }
      if (child.kind === 'seen') {
        // 统一检查可见边集合内是否存在与当前边（fromKey -> toKey）方向相反的反向边，避免 upstream 钻石误判双向互依。
        const mutualTag = visibleEdgePairSet.has(`${child.edge.toKey}\0${child.edge.fromKey}`)
          ? ' [已见 · 双向互依 ⇄]'
          : ' [已见]';
        lines.push(`${indent}- ${arrow} \`${child.neighbor}\` ${tagsStr}${mutualTag}${edgeNoteStr}`);
        continue;
      }

      const childBox = child.nodeBox!;
      const neighborNote = getTopPrimaryNoteForNode(child.neighbor);
      const neighborNoteStr = neighborNote
        ? ` — \`note:${neighborNote.noteId}\` [${noteStatusBadge(neighborNote)}] ${neighborNote.conclusion}`
        : '';
      const hubTag = childBox.stoppedAsHub ? ' [hub stopped]' : '';

      lines.push(`${indent}- ${arrow} \`${child.neighbor}\` ${tagsStr}${hubTag}${edgeNoteStr}${neighborNoteStr}`);

      for (const bridge of getDynamicBridgesForNode(child.neighbor).slice(0, 2)) {
        lines.push(`${indent}  - ${bridge.label} [${noteStatusBadge(bridge.note)}] ${bridge.note.topic} (\`note:${bridge.note.noteId}\`)`);
      }

      if (childBox.children.length > 0 || childBox.tailNotes.length > 0) {
        renderTreeBox(childBox, `${indent}  `);
      }
    }

    if (box.tailNotes.length > 0) {
      lines.push(`${indent}- _(${box.tailNotes.join(' · ')})_`);
    }
  };

  renderTreeBox(rootBox, '');

  const bounded = truncateUtf8(lines.join('\n'), maxBytes);
  return {
    summary: bounded.text,
    data: {
      view: 'tree',
      direction,
      depth,
      snapshotStatus: snapshot.status,
      ...(snapshot.status === 'ready' ? { snapshotComplete: snapshot.complete } : {}),
      visitedNodes: visitedNodesList,
    },
    truncated: bounded.truncated,
  };
}

/**
 * 渲染 `trace:<flowId>` 或 `note:<flowId>(view='trace')` 的流程轨迹视图：
 * - 非 structured `steps` 兼容回退展示原 `flow` 正文与提示；
 * - 每个 `step` 独立校验边存在性（`formal` / `import` / `dynamic`）与自身附着笔记新鲜度，绝不把父级 `flow` 的 `[verified]` 盖到坏步骤上。
 */
export function renderTraceView(input: {
  flowNote: NoteFileV1;
  flowEffectiveStatus: EffectiveNoteStatus;
  flowBadge: string;
  catalog: LoadedArchitectureCatalog;
  snapshot: ObservedFileGraphSnapshot;
  listNotesByAnchors: (anchorStrs: readonly string[]) => IndexedNoteSummary[];
  checkFileEndpoint?: (relPath: string) => 'ok' | 'missing' | 'unknown';
  maxBytes?: number;
}): { summary: string; data: Record<string, unknown>; truncated: boolean } {
  const { flowNote, flowBadge, catalog, snapshot, listNotesByAnchors } = input;
  const maxBytes = input.maxBytes ?? DEFAULT_TRACE_BYTES;

  if (!flowNote.steps || flowNote.steps.length === 0) {
    const fallbackLines = [
      `## Trace \`note:${flowNote.id}\` — ${flowNote.topic} [${flowBadge}]`,
      `- Conclusion: ${flowNote.conclusion}`,
      '',
      '> 尚未编排结构化步骤 (steps)，以下为原始流程说明：',
      '',
      flowNote.body,
    ];
    const bounded = truncateUtf8(fallbackLines.join('\n'), maxBytes);
    return {
      summary: bounded.text,
      data: {
        view: 'trace',
        noteId: flowNote.id,
        hasSteps: false,
        overallStatus: input.flowEffectiveStatus,
      },
      truncated: bounded.truncated,
    };
  }

  const importedEdgeLookup = new Map<string, { typeOnly: boolean }>();
  const completeFromSet = new Set<string>();
  if (snapshot.status === 'ready') {
    for (const p of snapshot.completeFromPaths) completeFromSet.add(p);
    for (const e of snapshot.edges) {
      importedEdgeLookup.set(`${e.from}\0${e.to}`, { typeOnly: e.typeOnly });
    }
  }

  // 一次批量加载全部步骤所需的边笔记与落点笔记，校验全量 steps（禁止截断后漏检第 13+ 步断链）。
  const allStepAnchors = new Set<string>();
  for (const step of flowNote.steps) {
    allStepAnchors.add(formatAnchorString(step.via));
    allStepAnchors.add(formatAnchorString(step.via.to));
  }
  const batchedNotes = allStepAnchors.size > 0 ? listNotesByAnchors([...allStepAnchors]) : [];
  const notesByAnchor = new Map<string, IndexedNoteSummary[]>();
  for (const n of batchedNotes) {
    if (n.noteId === flowNote.id) continue;
    const anchors = new Set([n.anchorStr, ...n.extraAnchors]);
    for (const a of anchors) {
      if (!allStepAnchors.has(a)) continue;
      const list = notesByAnchor.get(a) ?? [];
      list.push(n);
      notesByAnchor.set(a, list);
    }
  }

  const pickWorstNote = (notes: readonly IndexedNoteSummary[]): IndexedNoteSummary | undefined => {
    if (notes.length === 0) return undefined;
    return [...notes].sort(
      (a, b) => noteEffectiveRank(a) - noteEffectiveRank(b) || compareAscii(a.noteId, b.noteId),
    )[0];
  };

  const totalSteps = flowNote.steps.length;
  const stepResults: Array<{
    index: number;
    via: string;
    edgeStatus: string;
    stepStatus: EffectiveNoteStatus;
    label?: string;
  }> = [];

  const stepLines: string[] = [];
  for (let i = 0; i < totalSteps; i += 1) {
    const step = flowNote.steps[i]!;
    const viaStr = formatAnchorString(step.via);
    const toStr = formatAnchorString(step.via.to);

    const edgeAttached = resolveSupersedesFolding(notesByAnchor.get(viaStr) ?? []).visibleNotes;
    const destAttached = resolveSupersedesFolding(notesByAnchor.get(toStr) ?? []).visibleNotes;

    const hasOwnEdgeBasis = edgeAttached.some(n => n.basisFiles.length > 0);
    const borrowsFlowBasis =
      step.via.source === 'dynamic' && !hasOwnEdgeBasis && flowNote.basisFiles.length > 0;

    const checkDynamicEndpoint = (end: NodeAnchorV1): 'ok' | 'gap' | 'incomplete' => {
      if (end.kind === 'file') {
        if (!input.checkFileEndpoint) return 'incomplete';
        const status = input.checkFileEndpoint(end.path);
        if (status === 'missing') return 'gap';
        if (status === 'unknown') return 'incomplete';
        return 'ok';
      }
      if (catalog.status !== 'ready') return 'incomplete';
      const mod = catalog.modules.find(m => m.id === end.moduleId);
      if (!mod) return 'gap';
      if (end.kind === 'interface' && !mod.interfaces.some(iface => iface.id === end.interfaceId)) {
        return 'gap';
      }
      return 'ok';
    };

    let edgeStatus: 'ok' | 'gap' | 'type_only' | 'cold' | 'stale_snapshot' | 'incomplete';
    if (step.via.source === 'formal') {
      edgeStatus = resolveFormalEdgeForAnchor(step.via, catalog).status === 'matched' ? 'ok' : 'gap';
    } else if (step.via.source === 'import') {
      if (snapshot.status !== 'ready') {
        edgeStatus = snapshot.status === 'cold' ? 'cold' : 'stale_snapshot';
      } else {
        const hit = importedEdgeLookup.get(`${step.via.from.path}\0${step.via.to.path}`);
        if (!hit) {
          edgeStatus = completeFromSet.has(step.via.from.path) ? 'gap' : 'incomplete';
        } else {
          edgeStatus = hit.typeOnly ? 'type_only' : 'ok';
        }
      }
    } else {
      // dynamic 边先核验起止模块/接口端点在正式目录中存在，再校验自带或借用 basisFiles。
      const fromCheck = checkDynamicEndpoint(step.via.from);
      const toCheck = checkDynamicEndpoint(step.via.to);
      if (fromCheck === 'gap' || toCheck === 'gap') {
        edgeStatus = 'gap';
      } else if (fromCheck === 'incomplete' || toCheck === 'incomplete') {
        edgeStatus = 'incomplete';
      } else {
        edgeStatus = hasOwnEdgeBasis || borrowsFlowBasis ? 'ok' : 'gap';
      }
    }

    const worstEdgeNote = pickWorstNote(edgeAttached);
    const worstDestNote = pickWorstNote(destAttached);

    // 统一证据归约：取边存在性上限、边附着笔记、落点笔记与借用 flow 基线中的最弱有效状态，绝不让某一方 verified 掩盖另一方过期或缺失。
    type StepEvidenceCandidate = {
      status: EffectiveNoteStatus;
      badge: string;
      note?: IndexedNoteSummary;
      priority: number;
    };
    const candidates: StepEvidenceCandidate[] = [];
    if (edgeStatus === 'gap') {
      candidates.push({ status: 'stale', badge: 'stale:gap', priority: 0 });
    } else if (edgeStatus === 'type_only') {
      candidates.push({ status: 'stale', badge: 'stale:typeOnly', priority: 0 });
    } else if (edgeStatus === 'cold' || edgeStatus === 'stale_snapshot' || edgeStatus === 'incomplete') {
      candidates.push({ status: 'pending', badge: 'pending', priority: 1 });
    }

    if (worstEdgeNote) {
      candidates.push({
        status: deriveEffectiveNoteStatus(
          worstEdgeNote.trustState,
          worstEdgeNote.verifyState,
          worstEdgeNote.verifyReasons,
        ),
        badge: noteStatusBadge(worstEdgeNote),
        note: worstEdgeNote,
        priority: 2,
      });
    }
    if (worstDestNote) {
      candidates.push({
        status: deriveEffectiveNoteStatus(
          worstDestNote.trustState,
          worstDestNote.verifyState,
          worstDestNote.verifyReasons,
        ),
        badge: noteStatusBadge(worstDestNote),
        note: worstDestNote,
        priority: 3,
      });
    }
    if (borrowsFlowBasis) {
      // 借用父级 flow 基线时始终纳入归约池（即使存在无 basisFiles 的边附着笔记），且自身最高不超过 observed。
      const borrowedStatus: EffectiveNoteStatus =
        input.flowEffectiveStatus === 'verified' ? 'observed' : input.flowEffectiveStatus;
      const borrowedBadge = input.flowEffectiveStatus === 'verified' ? 'observed' : flowBadge;
      const flowRefSummary: IndexedNoteSummary = {
        docId: 0,
        path: '',
        blobSha: '',
        noteId: flowNote.id,
        kind: flowNote.kind,
        anchorStr: formatAnchorString(flowNote.anchor),
        anchor: flowNote.anchor,
        extraAnchors: flowNote.extraAnchors.map(formatAnchorString),
        topic: flowNote.topic,
        conclusion: flowNote.conclusion,
        basisFiles: [...flowNote.basisFiles],
        basisHashes: { ...(flowNote.basisHashes ?? {}) },
        hasBasisBaseline: Boolean(flowNote.basisHashes),
        ...(flowNote.trustState !== undefined ? { trustState: flowNote.trustState } : {}),
        bodyBytes: 0,
        verifyState: null,
        verifyReason: null,
        verifyReasons: [],
      };
      candidates.push({ status: borrowedStatus, badge: borrowedBadge, note: flowRefSummary, priority: 4 });
    }
    if (candidates.length === 0) {
      candidates.push({ status: 'observed', badge: 'observed', priority: 5 });
    }

    candidates.sort(
      (a, b) =>
        effectiveStatusRank(a.status) - effectiveStatusRank(b.status)
        || a.priority - b.priority,
    );
    const chosen = candidates[0]!;
    const stepStatus = chosen.status;
    const stepBadge = chosen.badge;
    const refNote = chosen.note;

    const edgeFlagText =
      edgeStatus === 'ok'
        ? '[ok]'
        : edgeStatus === 'gap'
          ? '[gap]'
          : edgeStatus === 'type_only'
            ? '[typeOnly 非执行边]'
            : edgeStatus === 'cold'
              ? '[observed 未就绪]'
              : edgeStatus === 'stale_snapshot'
                ? '[observed 快照已过期]'
                : '[observed 不完整]';

    if (i < MAX_TRACE_STEPS) {
      const labelPart = step.label ? ` — ${step.label}` : '';
      const refPart = refNote ? ` · \`note:${refNote.noteId}\`: ${refNote.conclusion}` : '';
      stepLines.push(
        `${i + 1}. [${stepBadge}] (${step.via.source}) \`${formatAnchorString(step.via.from)}\` -> \`${toStr}\` ${edgeFlagText}${labelPart}${refPart}`,
      );
    }
    stepResults.push({
      index: i + 1,
      via: viaStr,
      edgeStatus,
      stepStatus,
      ...(step.label ? { label: step.label } : {}),
    });
  }

  let overallStatus: EffectiveNoteStatus = 'verified';
  for (const sr of stepResults) {
    if (effectiveStatusRank(sr.stepStatus) < effectiveStatusRank(overallStatus)) {
      overallStatus = sr.stepStatus;
    }
  }

  const lines = [
    `## Trace \`note:${flowNote.id}\` — ${flowNote.topic} [trace:${overallStatus} | flow:${flowBadge}]`,
    `- Conclusion: ${flowNote.conclusion}`,
    `- Steps (${totalSteps}):`,
    ...stepLines,
  ];
  if (totalSteps > MAX_TRACE_STEPS) {
    const hiddenDegraded = stepResults
      .slice(MAX_TRACE_STEPS)
      .filter(s => s.stepStatus === 'stale' || s.stepStatus === 'pending').length;
    lines.push(
      hiddenDegraded > 0
        ? `- ...+${totalSteps - MAX_TRACE_STEPS} more steps（含 ${hiddenDegraded} 步降级/断链，已计入整体状态）`
        : `- ...+${totalSteps - MAX_TRACE_STEPS} more steps`,
    );
  }

  const bounded = truncateUtf8(lines.join('\n'), maxBytes);
  return {
    summary: bounded.text,
    data: {
      view: 'trace',
      noteId: flowNote.id,
      hasSteps: true,
      overallStatus,
      steps: stepResults,
    },
    truncated: bounded.truncated,
  };
}
