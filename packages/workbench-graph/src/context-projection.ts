import { createHash } from 'node:crypto';
import { compareUtf8 } from './note-helpers.js';
import type { LoadedArchitectureCatalog, SharedContractNoteRecord, VerifyState } from './service-types.js';

export type RoleKind = 'secretary' | 'advisor' | 'scribe' | 'reviewer' | 'worker';

export type ContextSliceKind =
  | 'architecture_summary'
  | 'stale_knowledge'
  | 'notes_digest'
  | 'shared_contracts'
  | 'domain_knowledge'
  | 'project_memory';

export type ContextSliceAvailability = 'ready' | 'empty' | 'stale' | 'unavailable' | 'restricted';

export interface KnowledgeMemoryItem {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly path?: string;
  readonly anomaly?: boolean;
  /** 可选检索相关性或 RRF 融合得分（仅用于内部排序与展示，非绝对语义阈值）。 */
  readonly score?: number;
}

export interface KnowledgeMemoryQueryRequest {
  readonly repoKey: string;
  readonly workspaceRoot: string;
  readonly lineRef: string;
  readonly query?: string;
  readonly maxItems?: number;
  readonly cursor?: string;
}

export interface KnowledgeMemoryQueryResult {
  readonly status: 'ready' | 'empty' | 'stale' | 'unavailable';
  readonly sourceVersion: string;
  readonly items: readonly KnowledgeMemoryItem[];
  readonly nextCursor?: string;
}

/**
 * 可插拔外部领域知识 / 项目记忆只读端口（归属数据/知识维护层实现，roles-epic 与本端口完全解耦）。
 */
export interface KnowledgeMemorySource {
  readonly id: string;
  readonly slice: 'domain_knowledge' | 'project_memory';
  /** 是否可能包含 `.workbench/` 未核实架构假设；对 Reviewer 必须显式声明为 `false` 才可读。 */
  readonly containsKnowledgeAssumptions?: boolean;
  /** 可选角色访问白名单；Reviewer 必须显式在列且 `containsKnowledgeAssumptions === false`。 */
  readonly allowedRoles?: readonly RoleKind[];
  query(req: KnowledgeMemoryQueryRequest, signal?: AbortSignal): Promise<KnowledgeMemoryQueryResult>;
}

/** 宿主创建 Agent 消费者时绑定的可信上下文切片权限，严禁暴露给模型参数。 */
export interface RoleContextBinding {
  readonly role: RoleKind;
  readonly repoKey: string;
  readonly workspaceRoot: string;
  readonly lineRef?: string;
  readonly ticketId?: string;
  readonly sessionId?: string;
  readonly allowedSlices?: readonly ContextSliceKind[];
}

export interface ContextSliceRequest {
  readonly slice: ContextSliceKind;
  readonly maxBytes: number;
  readonly query?: string;
  readonly cursor?: string;
}

export interface ContextSliceProjection {
  readonly slice: ContextSliceKind;
  readonly availability: ContextSliceAvailability;
  readonly text: string;
  readonly byteLength: number;
  readonly sourceVersion: string;
  readonly truncated: boolean;
  readonly nextCursor?: string;
  readonly totalItems?: number;
  readonly hiddenAnomalySummary?: string;
  readonly reason?: string;
}

export interface RoleContextProvider {
  readonly binding: Readonly<RoleContextBinding>;
  project(req: ContextSliceRequest, signal?: AbortSignal): Promise<ContextSliceProjection>;
}

export interface StaleKnowledgeProjectionRow {
  readonly path: string;
  readonly kind: string;
  readonly blobSha: string;
  readonly verifyState: VerifyState;
  readonly verifyReason: string | null;
}

export interface NoteDigestProjectionRow {
  readonly noteId: string;
  readonly path: string;
  readonly blobSha: string;
  readonly topic: string;
  readonly conclusion: string;
  readonly verifyState: VerifyState;
}

export type BuiltinSliceKind = 'architecture_summary' | 'stale_knowledge' | 'notes_digest' | 'shared_contracts';
/** architecture_summary 必须走磁盘目录加载器；仅其余切片允许 SQLite 窗口投影。 */
export type IncrementalBuiltinSliceKind = Exclude<BuiltinSliceKind, 'architecture_summary'>;

/** 增量后端返回的当前窗口；隐藏异常数不包含窗口最后一条，由投影层按码元偏移补齐。 */
export interface BuiltinSlicePage {
  readonly status: 'ready' | 'empty' | 'stale' | 'unavailable';
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly items: readonly KnowledgeMemoryItem[];
  readonly totalItems: number;
  readonly hiddenAnomalyCount: number;
  readonly extraAnomalies: readonly string[];
  readonly reason?: string;
}

export interface ContextProjectionBackend {
  readonly defaultLineRef: string;
  loadArchitectureForProjection(workspaceRoot: string, lineRef: string, signal?: AbortSignal): Promise<LoadedArchitectureCatalog>;
  listStaleKnowledgeForProjection(repoKey: string, lineRef: string): readonly StaleKnowledgeProjectionRow[];
  listNotesForProjection(repoKey: string, lineRef: string, query?: string): readonly NoteDigestProjectionRow[];
  /** 可选读取当前作用域下对非 Reviewer 可见的共享契约笔记切片。 */
  listSharedContractsForProjection?(repoKey: string, lineRef: string, query?: string): readonly SharedContractNoteRecord[];
  listKnowledgeSources(): readonly KnowledgeMemorySource[];
  /** 可选轻量作用域版本；续页先校验它，避免变化后仍查询当前页窗口与异常统计。 */
  loadBuiltinSliceRevision?(repoKey: string, lineRef: string, slice: IncrementalBuiltinSliceKind): string;
  /** 可选同步增量能力；旧后端省略时继续使用原有全量接口，保持向后兼容。 */
  loadBuiltinSlicePage?(repoKey: string, lineRef: string, slice: IncrementalBuiltinSliceKind, query: string | undefined, itemIndex: number, charOffset: number, budgetBytes?: number): BuiltinSlicePage;
}

export const MAX_CONTEXT_PROJECTION_BYTES = 65_536;

const REVIEWER_FORBIDDEN_SLICES = new Set<ContextSliceKind>([
  'architecture_summary',
  'stale_knowledge',
  'notes_digest',
  'shared_contracts',
]);

interface CursorPayloadV1 {
  readonly v: 1;
  readonly repoKey: string;
  readonly lineRef: string;
  readonly slice: ContextSliceKind;
  readonly query: string;
  readonly sourceIndex: number;
  readonly batchCursor?: string;
  readonly itemIndex: number;
  readonly charOffset: number;
  readonly sourceVersions: Readonly<Record<string, string>>;
}

function encodeCursor(payload: CursorPayloadV1): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): CursorPayloadV1 | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec['v'] !== 1) return null;
    if (
      typeof rec['repoKey'] !== 'string'
      || typeof rec['lineRef'] !== 'string'
      || typeof rec['slice'] !== 'string'
      || typeof rec['query'] !== 'string'
      || typeof rec['sourceIndex'] !== 'number'
      || !Number.isSafeInteger(rec['sourceIndex'])
      || rec['sourceIndex'] < 0
      || typeof rec['itemIndex'] !== 'number'
      || !Number.isSafeInteger(rec['itemIndex'])
      || rec['itemIndex'] < 0
      || typeof rec['charOffset'] !== 'number'
      || !Number.isSafeInteger(rec['charOffset'])
      || rec['charOffset'] < 0
      || !rec['sourceVersions']
      || typeof rec['sourceVersions'] !== 'object'
      || Array.isArray(rec['sourceVersions'])
    ) {
      return null;
    }
    if (rec['batchCursor'] !== undefined && typeof rec['batchCursor'] !== 'string') {
      return null;
    }
    return rec as unknown as CursorPayloadV1;
  } catch {
    return null;
  }
}

/** 构造受限切片的固定空响应，严禁泄露总条数、异常摘要、版本号或游标。 */
function restrictedProjection(slice: ContextSliceKind): ContextSliceProjection {
  return {
    slice,
    availability: 'restricted',
    text: '',
    byteLength: 0,
    sourceVersion: 'restricted',
    truncated: false,
  };
}

function hashVersion(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0'), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 按 Unicode 码点边界在 `maxBytes` UTF-8 字节上限内切分字符串，避免切碎中文多字节字符或代理对。
 */
export function sliceUtf8ByCodePoints(
  text: string,
  maxBytes: number,
): { chunk: string; consumedCodeUnits: number; byteLength: number } {
  if (maxBytes <= 0 || text.length === 0) {
    return { chunk: '', consumedCodeUnits: 0, byteLength: 0 };
  }
  let consumedCodeUnits = 0;
  let byteLength = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (byteLength + chBytes > maxBytes) {
      break;
    }
    byteLength += chBytes;
    consumedCodeUnits += ch.length;
  }
  return {
    chunk: text.slice(0, consumedCodeUnits),
    consumedCodeUnits,
    byteLength,
  };
}

export function formatKnowledgeMemoryItem(item: KnowledgeMemoryItem): string {
  const pathPart = item.path ? ` (${item.path})` : '';
  const anomalyTag = item.anomaly ? '[异常] ' : '';
  const body = item.summary.trim();
  return body.length > 0
    ? `- ${anomalyTag}[${item.id}] ${item.title}${pathPart}: ${body}`
    : `- ${anomalyTag}[${item.id}] ${item.title}${pathPart}`;
}

function isSliceAllowedByBinding(binding: RoleContextBinding, slice: ContextSliceKind): boolean {
  if (binding.role === 'reviewer' && REVIEWER_FORBIDDEN_SLICES.has(slice)) {
    return false;
  }
  if (binding.allowedSlices && !binding.allowedSlices.includes(slice)) {
    return false;
  }
  return true;
}

function isSourceAllowedForRole(source: KnowledgeMemorySource, role: RoleKind): boolean {
  if (role === 'reviewer') {
    // 对 Reviewer 采用双重显式白名单：必须显式允许 reviewer 且显式声明不包含知识假设。
    return source.containsKnowledgeAssumptions === false
      && Array.isArray(source.allowedRoles)
      && source.allowedRoles.includes('reviewer');
  }
  if (Array.isArray(source.allowedRoles)) {
    return source.allowedRoles.includes(role);
  }
  return true;
}

function appendItemsWithinBudget(
  items: readonly KnowledgeMemoryItem[],
  startItemIndex: number,
  startCharOffset: number,
  initialOut: string,
  initialRemaining: number,
): {
  out: string;
  remaining: number;
  itemIndex: number;
  charOffset: number;
  stoppedByBudget: boolean;
  tooSmallForFirstChar: boolean;
} {
  let out = initialOut;
  let remaining = initialRemaining;
  let itemIndex = startItemIndex;
  let charOffset = startCharOffset;
  let stoppedByBudget = false;

  while (itemIndex < items.length && remaining > 0) {
    const formatted = formatKnowledgeMemoryItem(items[itemIndex]!);
    if (charOffset >= formatted.length) {
      itemIndex += 1;
      charOffset = 0;
      continue;
    }
    const prefix = out.length > 0 && charOffset === 0 ? '\n' : '';
    const candidate = `${prefix}${formatted.slice(charOffset)}`;
    const sliced = sliceUtf8ByCodePoints(candidate, remaining);

    if (sliced.consumedCodeUnits === 0) {
      if (out.length === 0) {
        return {
          out,
          remaining,
          itemIndex,
          charOffset,
          stoppedByBudget: true,
          tooSmallForFirstChar: true,
        };
      }
      stoppedByBudget = true;
      break;
    }
    if (prefix.length > 0 && sliced.consumedCodeUnits <= prefix.length) {
      // 仅能容下换行符却容不下下一个字符，停在本条开头等待下一页。
      stoppedByBudget = true;
      break;
    }

    out += sliced.chunk;
    remaining -= sliced.byteLength;
    const consumedTailUnits = sliced.consumedCodeUnits - prefix.length;
    charOffset += consumedTailUnits;
    if (charOffset >= formatted.length) {
      itemIndex += 1;
      charOffset = 0;
    } else {
      stoppedByBudget = true;
      break;
    }
  }

  return {
    out,
    remaining,
    itemIndex,
    charOffset,
    stoppedByBudget,
    tooSmallForFirstChar: false,
  };
}

function buildAnomalySummary(
  hiddenCount: number,
  hiddenAnomalyCount: number,
  extraReasons: readonly string[] = [],
): string | undefined {
  const parts: string[] = [];
  if (hiddenAnomalyCount > 0) {
    parts.push(`后续/折叠项中含 ${hiddenAnomalyCount} 条异常或待核验记录`);
  }
  if (hiddenCount > 0 && hiddenAnomalyCount === 0) {
    parts.push(`另有 ${hiddenCount} 条记录因字节预算未展开`);
  }
  for (const r of extraReasons) {
    if (r) parts.push(r);
  }
  return parts.length > 0 ? parts.join('；') : undefined;
}

interface BuiltinBatchResult {
  readonly status: 'ready' | 'empty' | 'stale' | 'unavailable';
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly items: readonly KnowledgeMemoryItem[];
  readonly extraAnomalies: readonly string[];
  readonly reason?: string;
}

async function loadBuiltinSlice(
  backend: ContextProjectionBackend,
  binding: RoleContextBinding,
  lineRef: string,
  req: ContextSliceRequest,
  signal?: AbortSignal,
): Promise<BuiltinBatchResult> {
  if (req.slice === 'architecture_summary') {
    const catalog = await backend.loadArchitectureForProjection(binding.workspaceRoot, lineRef, signal);
    if (catalog.status === 'missing') {
      return {
        status: 'empty',
        sourceId: 'builtin:architecture',
        sourceVersion: 'missing',
        items: [],
        extraAnomalies: [],
        reason: 'architecture catalog missing',
      };
    }

    const versionParts: string[] = [catalog.status];
    if (catalog.architecture) {
      versionParts.push(`arch:${catalog.architecture.modules.join(',')}`);
    }
    for (const mod of [...catalog.modules].sort((a, b) => a.id.localeCompare(b.id))) {
      versionParts.push(`mod:${mod.id}:${mod.paths.join(',')}:${mod.dependsOn.map(d => d.to).join(',')}`);
    }
    for (const c of catalog.conflicts) {
      versionParts.push(`conf:${c.kind}:${c.reason}`);
    }
    for (const iss of catalog.issues) {
      versionParts.push(`issue:${iss.path}:${iss.reason}`);
    }

    const items: KnowledgeMemoryItem[] = [];
    for (const c of catalog.conflicts) {
      items.push({
        id: `conflict:${c.kind}`,
        title: `架构冲突 (${c.kind})`,
        summary: c.reason,
        ...(c.paths[0] ? { path: c.paths[0] } : {}),
        anomaly: true,
      });
    }
    for (const iss of catalog.issues) {
      items.push({
        id: `issue:${iss.path}`,
        title: '知识文件解析异常',
        summary: iss.reason,
        path: iss.path,
        anomaly: true,
      });
    }
    for (const mod of [...catalog.modules].sort((a, b) => a.id.localeCompare(b.id))) {
      const depList = mod.dependsOn.map(d => d.to).join(', ') || '无';
      items.push({
        id: mod.id,
        title: mod.name,
        summary: `${mod.responsibility} | paths=${mod.paths.join(',')} | deps=${depList}`,
      });
    }

    const extraAnomalies: string[] = [];
    if (catalog.status === 'invalid') {
      extraAnomalies.push(`正式架构目录存在 ${catalog.conflicts.length + catalog.issues.length} 处错误/冲突`);
    }
    return {
      status: items.length > 0 ? 'ready' : 'empty',
      sourceId: 'builtin:architecture',
      sourceVersion: hashVersion(versionParts),
      items,
      extraAnomalies,
    };
  }

  if (req.slice === 'stale_knowledge') {
    const rows = [...backend.listStaleKnowledgeForProjection(binding.repoKey, lineRef)]
      .sort((a, b) => compareUtf8(a.path, b.path));
    if (rows.length === 0) {
      return {
        status: 'empty',
        sourceId: 'builtin:stale_knowledge',
        sourceVersion: 'clean',
        items: [],
        extraAnomalies: [],
      };
    }
    const versionParts = rows.map(r => `${r.path}:${r.blobSha}:${r.verifyState ?? ''}:${r.verifyReason ?? ''}`);
    const items: KnowledgeMemoryItem[] = rows.map(r => ({
      id: r.path,
      title: `${r.kind} 待核验`,
      summary: r.verifyReason ?? 'external_change',
      path: r.path,
      anomaly: true,
    }));
    return {
      status: 'ready',
      sourceId: 'builtin:stale_knowledge',
      sourceVersion: hashVersion(versionParts),
      items,
      extraAnomalies: [],
    };
  }

  if (req.slice === 'shared_contracts') {
    if (typeof backend.listSharedContractsForProjection !== 'function') {
      return {
        status: 'unavailable',
        sourceId: 'builtin:shared_contracts',
        sourceVersion: 'unavailable',
        items: [],
        extraAnomalies: [],
        reason: 'shared_contracts backend unavailable',
      };
    }
    const contracts = [...backend.listSharedContractsForProjection(binding.repoKey, lineRef, req.query)]
      .sort((a, b) => compareUtf8(a.contractId, b.contractId) || compareUtf8(a.lineRef, b.lineRef));
    if (contracts.length === 0) {
      return {
        status: 'empty',
        sourceId: 'builtin:shared_contracts',
        sourceVersion: 'empty',
        items: [],
        extraAnomalies: [],
      };
    }
    const versionParts = contracts.map(c => `${c.contractId}:${c.lineRef}:${c.version}:${c.updatedAt}`);
    const items: KnowledgeMemoryItem[] = contracts.map(c => {
      const epicTag = c.epicId ? `epic=${c.epicId} | ` : '';
      const pathsTag = c.paths.length > 0 ? ` | paths=${c.paths.join(',')}` : '';
      return {
        id: c.contractId,
        title: `${c.moduleId} v${c.version}`,
        summary: `${epicTag}${c.summary}${pathsTag}`,
        ...(c.paths[0] ? { path: c.paths[0] } : {}),
      };
    });
    return {
      status: 'ready',
      sourceId: 'builtin:shared_contracts',
      sourceVersion: hashVersion(versionParts),
      items,
      extraAnomalies: [],
    };
  }

  // notes_digest
  const rows = [...backend.listNotesForProjection(binding.repoKey, lineRef, req.query)]
    .sort((a, b) => compareUtf8(a.path, b.path));
  if (rows.length === 0) {
    return {
      status: 'empty',
      sourceId: 'builtin:notes_digest',
      sourceVersion: 'empty',
      items: [],
      extraAnomalies: [],
    };
  }
  const versionParts = rows.map(r => `${r.path}:${r.blobSha}:${r.verifyState ?? ''}`);
  const items: KnowledgeMemoryItem[] = rows.map(r => ({
    id: r.noteId,
    title: r.topic,
    summary: r.conclusion,
    path: r.path,
    anomaly: r.verifyState === 'needs_verification',
  }));
  return {
    status: 'ready',
    sourceId: 'builtin:notes_digest',
    sourceVersion: hashVersion(versionParts),
    items,
    extraAnomalies: [],
  };
}

/**
 * 为指定 Role 作用域创建彻底解耦的只读上下文投影器。
 * 保证权限拦截先于读取、UTF-8 按码点裁剪不卡死游标、翻页校验 `sourceVersion` 并先算异常摘要。
 */
export function createWorkbenchContextProvider(
  backend: ContextProjectionBackend,
  binding: RoleContextBinding,
): RoleContextProvider {
  const frozenBinding: RoleContextBinding = Object.freeze({
    ...binding,
    ...(binding.allowedSlices ? { allowedSlices: Object.freeze([...binding.allowedSlices]) } : {}),
  });

  return {
    binding: frozenBinding,
    async project(req: ContextSliceRequest, signal?: AbortSignal): Promise<ContextSliceProjection> {
      signal?.throwIfAborted();

      // 1) 角色权限与可见性切面门禁必须先于任何底层读取或缓存探测。
      if (!isSliceAllowedByBinding(frozenBinding, req.slice)) {
        return restrictedProjection(req.slice);
      }

      // 2) 严格校验 UTF-8 字节预算参数。
      if (
        typeof req.maxBytes !== 'number'
        || !Number.isSafeInteger(req.maxBytes)
        || req.maxBytes < 1
      ) {
        return {
          slice: req.slice,
          availability: 'unavailable',
          text: '',
          byteLength: 0,
          sourceVersion: 'none',
          truncated: false,
          reason: 'invalid maxBytes',
        };
      }
      const budgetBytes = Math.min(req.maxBytes, MAX_CONTEXT_PROJECTION_BYTES);

      const resolvedLineRef = frozenBinding.lineRef?.trim() || backend.defaultLineRef?.trim() || '';
      if (!resolvedLineRef) {
        return {
          slice: req.slice,
          availability: 'unavailable',
          text: '',
          byteLength: 0,
          sourceVersion: 'none',
          truncated: false,
          reason: 'lineRef unavailable for context projection',
        };
      }

      const normalizedQuery = req.query ?? '';
      let parsedCursor: CursorPayloadV1 | null = null;
      if (req.cursor !== undefined) {
        parsedCursor = decodeCursor(req.cursor);
        if (
          !parsedCursor
          || parsedCursor.repoKey !== frozenBinding.repoKey
          || parsedCursor.lineRef !== resolvedLineRef
          || parsedCursor.slice !== req.slice
          || parsedCursor.query !== normalizedQuery
        ) {
          return {
            slice: req.slice,
            availability: 'stale',
            text: '',
            byteLength: 0,
            sourceVersion: 'cursor-mismatch',
            truncated: false,
            reason: 'cursor mismatch for repo, lineRef, slice, or query',
          };
        }
      }

      // 3) 内置只读切片分支。
      if (
        req.slice === 'architecture_summary'
        || req.slice === 'stale_knowledge'
        || req.slice === 'notes_digest'
        || req.slice === 'shared_contracts'
      ) {
        // architecture_summary 必须复用磁盘目录加载器，才能与旧路径在冲突/解析异常/空目录上完全等价。
        const incrementalSlice = req.slice;
        if (backend.loadBuiltinSlicePage && incrementalSlice !== 'architecture_summary') {
          // 权限门禁已先于本分支执行；续页先做轻量版本校验，变化时不读取当前页窗口与异常统计。
          let itemIndex = parsedCursor?.itemIndex ?? 0;
          const charOffset = parsedCursor?.charOffset ?? 0;
          if (parsedCursor && backend.loadBuiltinSliceRevision) {
            const sourceId = `builtin:${req.slice}`;
            const currentVersion = backend.loadBuiltinSliceRevision(frozenBinding.repoKey, resolvedLineRef, incrementalSlice);
            if (parsedCursor.sourceVersions[sourceId] !== currentVersion) {
              return { slice: req.slice, availability: 'stale', text: '', byteLength: 0, sourceVersion: currentVersion, truncated: false, reason: 'scope revision changed before cursor continuation' };
            }
          }
          let page = backend.loadBuiltinSlicePage(frozenBinding.repoKey, resolvedLineRef, incrementalSlice, normalizedQuery || undefined, itemIndex, charOffset, budgetBytes);
          if (parsedCursor && parsedCursor.sourceVersions[page.sourceId] !== page.sourceVersion) {
            return { slice: req.slice, availability: 'stale', text: '', byteLength: 0, sourceVersion: page.sourceVersion, truncated: false, reason: 'scope revision changed before cursor continuation' };
          }
          if (page.status !== 'ready') {
            return { slice: req.slice, availability: page.status, text: '', byteLength: 0, sourceVersion: page.sourceVersion, truncated: false, ...(page.reason ? { reason: page.reason } : {}) };
          }
          if (itemIndex >= page.totalItems) {
            return { slice: req.slice, availability: 'stale', text: '', byteLength: 0, sourceVersion: page.sourceVersion, truncated: false, reason: 'cursor offset exceeded available items' };
          }
          let out = '';
          let remaining = budgetBytes;
          let nextItemIndex = itemIndex;
          let nextCharOffset = charOffset;
          let stoppedByBudget = false;
          let hiddenAnomalyCount = 0;
          const extraAnomalies = [...page.extraAnomalies];
          // 每个 SQL 窗口仍有 <=128 行上限；未耗尽预算时继续取下一窗口，
          // 避免 129 条短记录在单页被 128 行窗口提前截断（包括条间换行）。
          while (!stoppedByBudget && remaining > 0 && nextItemIndex < page.totalItems) {
            signal?.throwIfAborted();
            const appendRes = appendItemsWithinBudget(page.items, 0, nextCharOffset, out, remaining);
            if (appendRes.tooSmallForFirstChar) {
              return { slice: req.slice, availability: 'unavailable', text: '', byteLength: 0, sourceVersion: page.sourceVersion, truncated: false, reason: 'maxBytes too small for next Unicode code point' };
            }
            out = appendRes.out;
            remaining = appendRes.remaining;
            nextItemIndex = itemIndex + appendRes.itemIndex;
            nextCharOffset = appendRes.charOffset;
            stoppedByBudget = appendRes.stoppedByBudget;
            const windowEnd = itemIndex + page.items.length;
            hiddenAnomalyCount = page.hiddenAnomalyCount + page.items.slice(appendRes.itemIndex).filter(i => i.anomaly).length;
            if (!stoppedByBudget && remaining > 0 && windowEnd < page.totalItems) {
              const nextPage = backend.loadBuiltinSlicePage!(frozenBinding.repoKey, resolvedLineRef, incrementalSlice, normalizedQuery || undefined, windowEnd, 0, remaining);
              if (nextPage.sourceVersion !== page.sourceVersion) {
                return { slice: req.slice, availability: 'stale', text: '', byteLength: 0, sourceVersion: nextPage.sourceVersion, truncated: false, reason: 'scope revision changed during window continuation' };
              }
              if (nextPage.status !== 'ready') {
                return { slice: req.slice, availability: nextPage.status, text: '', byteLength: 0, sourceVersion: nextPage.sourceVersion, truncated: false, ...(nextPage.reason ? { reason: nextPage.reason } : {}) };
              }
              if (nextPage.items.length === 0 || nextItemIndex !== windowEnd || nextCharOffset !== 0) {
                return { slice: req.slice, availability: 'stale', text: '', byteLength: 0, sourceVersion: nextPage.sourceVersion, truncated: false, reason: 'invalid incremental window continuation' };
              }
              extraAnomalies.push(...nextPage.extraAnomalies);
              page = nextPage;
              itemIndex = windowEnd;
            }
          }
          const hasMore = nextItemIndex < page.totalItems;
          if (!hasMore) hiddenAnomalyCount = 0;
          const anomalySummary = buildAnomalySummary(hasMore ? page.totalItems - nextItemIndex : 0, hiddenAnomalyCount, extraAnomalies);
          return {
            slice: req.slice, availability: 'ready', text: out, byteLength: Buffer.byteLength(out, 'utf8'),
            sourceVersion: page.sourceVersion, truncated: hasMore, totalItems: page.totalItems,
            ...(hasMore ? { nextCursor: encodeCursor({ v: 1, repoKey: frozenBinding.repoKey, lineRef: resolvedLineRef, slice: req.slice, query: normalizedQuery, sourceIndex: 0, itemIndex: nextItemIndex, charOffset: nextCharOffset, sourceVersions: { [page.sourceId]: page.sourceVersion } }) } : {}),
            ...(anomalySummary ? { hiddenAnomalySummary: anomalySummary } : {}),
          };
        }
        const builtin = await loadBuiltinSlice(backend, frozenBinding, resolvedLineRef, req, signal);
        if (parsedCursor) {
          const prevVer = parsedCursor.sourceVersions[builtin.sourceId];
          if (parsedCursor.sourceIndex !== 0 || prevVer !== builtin.sourceVersion) {
            return {
              slice: req.slice,
              availability: 'stale',
              text: '',
              byteLength: 0,
              sourceVersion: builtin.sourceVersion,
              truncated: false,
              reason: 'sourceVersion changed before cursor continuation',
            };
          }
        }
        if (builtin.status !== 'ready') {
          return {
            slice: req.slice,
            availability: builtin.status,
            text: '',
            byteLength: 0,
            sourceVersion: builtin.sourceVersion,
            truncated: false,
            ...(builtin.reason ? { reason: builtin.reason } : {}),
          };
        }

        const totalItems = builtin.items.length;
        let itemIndex = parsedCursor?.itemIndex ?? 0;
        let charOffset = parsedCursor?.charOffset ?? 0;
        if (itemIndex >= totalItems) {
          return {
            slice: req.slice,
            availability: 'stale',
            text: '',
            byteLength: 0,
            sourceVersion: builtin.sourceVersion,
            truncated: false,
            reason: 'cursor offset exceeded available items',
          };
        }

        const appendRes = appendItemsWithinBudget(builtin.items, itemIndex, charOffset, '', budgetBytes);
        if (appendRes.tooSmallForFirstChar) {
          return {
            slice: req.slice,
            availability: 'unavailable',
            text: '',
            byteLength: 0,
            sourceVersion: builtin.sourceVersion,
            truncated: false,
            reason: 'maxBytes too small for next Unicode code point',
          };
        }
        const out = appendRes.out;
        itemIndex = appendRes.itemIndex;
        charOffset = appendRes.charOffset;

        const hasMore = itemIndex < totalItems;
        const hiddenCount = hasMore ? totalItems - itemIndex : 0;
        const hiddenAnomalyCount = hasMore
          ? builtin.items.slice(itemIndex).filter(i => i.anomaly).length
          : 0;
        const anomalySummary = buildAnomalySummary(hiddenCount, hiddenAnomalyCount, builtin.extraAnomalies);
        const nextCursor = hasMore
          ? encodeCursor({
              v: 1,
              repoKey: frozenBinding.repoKey,
              lineRef: resolvedLineRef,
              slice: req.slice,
              query: normalizedQuery,
              sourceIndex: 0,
              itemIndex,
              charOffset,
              sourceVersions: { [builtin.sourceId]: builtin.sourceVersion },
            })
          : undefined;

        return {
          slice: req.slice,
          availability: 'ready',
          text: out,
          byteLength: Buffer.byteLength(out, 'utf8'),
          sourceVersion: builtin.sourceVersion,
          truncated: hasMore,
          totalItems,
          ...(nextCursor !== undefined ? { nextCursor } : {}),
          ...(anomalySummary !== undefined ? { hiddenAnomalySummary: anomalySummary } : {}),
        };
      }

      // 4) 外部领域知识 / 项目记忆端口（支持多源按 ID 稳定排序 + 批次游标翻页）。
      const allForSlice = backend
        .listKnowledgeSources()
        .filter(src => src.slice === req.slice)
        .sort((a, b) => a.id.localeCompare(b.id));

      if (allForSlice.length === 0) {
        return {
          slice: req.slice,
          availability: 'unavailable',
          text: '',
          byteLength: 0,
          sourceVersion: 'no-provider',
          truncated: false,
          reason: `no provider registered for ${req.slice}`,
        };
      }

      const authorizedSources = allForSlice.filter(src => isSourceAllowedForRole(src, frozenBinding.role));
      if (authorizedSources.length === 0) {
        return restrictedProjection(req.slice);
      }

      let sourceIndex = parsedCursor?.sourceIndex ?? 0;
      let batchCursor = parsedCursor?.batchCursor;
      let itemIndex = parsedCursor?.itemIndex ?? 0;
      let charOffset = parsedCursor?.charOffset ?? 0;

      if (sourceIndex >= authorizedSources.length) {
        return {
          slice: req.slice,
          availability: 'stale',
          text: '',
          byteLength: 0,
          sourceVersion: 'cursor-out-of-range',
          truncated: false,
          reason: 'cursor sourceIndex exceeded authorized sources',
        };
      }

      let out = '';
      let remaining = budgetBytes;
      let anyReady = false;
      let anyStale = false;
      let anyUnavailable = false;
      let totalObservedItems = 0;
      let hiddenCount = 0;
      let hiddenAnomalyCount = 0;
      let hasMoreSourcesOrBatches = false;
      const versionMap: Record<string, string> = {};
      let nextCursorPayload: CursorPayloadV1 | null = null;

      for (let sIdx = sourceIndex; sIdx < authorizedSources.length; sIdx += 1) {
        const src = authorizedSources[sIdx]!;
        let activeBatchCursor = sIdx === sourceIndex ? batchCursor : undefined;
        let activeItemIdx = sIdx === sourceIndex ? itemIndex : 0;
        let activeCharOffset = sIdx === sourceIndex ? charOffset : 0;

        while (true) {
          signal?.throwIfAborted();
          let qRes: KnowledgeMemoryQueryResult;
          try {
            qRes = await src.query(
              {
                repoKey: frozenBinding.repoKey,
                workspaceRoot: frozenBinding.workspaceRoot,
                lineRef: resolvedLineRef,
                ...(normalizedQuery ? { query: normalizedQuery } : {}),
                ...(activeBatchCursor !== undefined ? { cursor: activeBatchCursor } : {}),
              },
              signal,
            );
          } catch {
            anyUnavailable = true;
            break;
          }

          versionMap[src.id] = qRes.sourceVersion;
          if (parsedCursor && parsedCursor.sourceVersions[src.id] !== undefined) {
            if (parsedCursor.sourceVersions[src.id] !== qRes.sourceVersion) {
              return {
                slice: req.slice,
                availability: 'stale',
                text: '',
                byteLength: 0,
                sourceVersion: hashVersion(Object.entries(versionMap).map(([k, v]) => `${k}=${v}`)),
                truncated: false,
                reason: `sourceVersion changed on ${src.id}`,
              };
            }
          }

          if (qRes.status === 'stale') {
            anyStale = true;
            break;
          }
          if (qRes.status === 'unavailable') {
            anyUnavailable = true;
            break;
          }
          if (qRes.items.length === 0) {
            if (qRes.nextCursor) {
              activeBatchCursor = qRes.nextCursor;
              activeItemIdx = 0;
              activeCharOffset = 0;
              continue;
            }
            break;
          }

          anyReady = true;
          totalObservedItems += qRes.items.length;

          const appendRes = appendItemsWithinBudget(qRes.items, activeItemIdx, activeCharOffset, out, remaining);
          if (appendRes.tooSmallForFirstChar) {
            return {
              slice: req.slice,
              availability: 'unavailable',
              text: '',
              byteLength: 0,
              sourceVersion: hashVersion(Object.entries(versionMap).map(([k, v]) => `${k}=${v}`)),
              truncated: false,
              reason: 'maxBytes too small for next Unicode code point',
            };
          }
          out = appendRes.out;
          remaining = appendRes.remaining;
          activeItemIdx = appendRes.itemIndex;
          activeCharOffset = appendRes.charOffset;
          const stoppedByBudget = appendRes.stoppedByBudget;

          if (activeItemIdx < qRes.items.length) {
            // 本批次尚有未输出条目：记录本批次请求的 activeBatchCursor，确保续页命中同批次稳定切分。
            const tail = qRes.items.slice(activeItemIdx);
            hiddenCount += tail.length;
            hiddenAnomalyCount += tail.filter(i => i.anomaly).length;
            hasMoreSourcesOrBatches = true;
            nextCursorPayload = {
              v: 1,
              repoKey: frozenBinding.repoKey,
              lineRef: resolvedLineRef,
              slice: req.slice,
              query: normalizedQuery,
              sourceIndex: sIdx,
              ...(activeBatchCursor !== undefined ? { batchCursor: activeBatchCursor } : {}),
              itemIndex: activeItemIdx,
              charOffset: activeCharOffset,
              sourceVersions: { ...parsedCursor?.sourceVersions, ...versionMap },
            };
            break;
          }

          if (qRes.nextCursor) {
            if (stoppedByBudget || remaining <= 0) {
              hasMoreSourcesOrBatches = true;
              nextCursorPayload = {
                v: 1,
                repoKey: frozenBinding.repoKey,
                lineRef: resolvedLineRef,
                slice: req.slice,
                query: normalizedQuery,
                sourceIndex: sIdx,
                batchCursor: qRes.nextCursor,
                itemIndex: 0,
                charOffset: 0,
                sourceVersions: { ...parsedCursor?.sourceVersions, ...versionMap },
              };
              break;
            }
            activeBatchCursor = qRes.nextCursor;
            activeItemIdx = 0;
            activeCharOffset = 0;
            continue;
          }

          if ((stoppedByBudget || remaining <= 0) && sIdx + 1 < authorizedSources.length) {
            hasMoreSourcesOrBatches = true;
            nextCursorPayload = {
              v: 1,
              repoKey: frozenBinding.repoKey,
              lineRef: resolvedLineRef,
              slice: req.slice,
              query: normalizedQuery,
              sourceIndex: sIdx + 1,
              itemIndex: 0,
              charOffset: 0,
              sourceVersions: { ...parsedCursor?.sourceVersions, ...versionMap },
            };
            break;
          }
          break;
        }

        if (nextCursorPayload !== null) {
          break;
        }
      }

      const combinedVersion = hashVersion(
        Object.entries(versionMap)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`),
      );

      if (!anyReady && out.length === 0) {
        if (anyStale) {
          return {
            slice: req.slice,
            availability: 'stale',
            text: '',
            byteLength: 0,
            sourceVersion: combinedVersion,
            truncated: false,
            reason: 'external source reported stale',
          };
        }
        if (anyUnavailable) {
          return {
            slice: req.slice,
            availability: 'unavailable',
            text: '',
            byteLength: 0,
            sourceVersion: combinedVersion,
            truncated: false,
            reason: 'external source unavailable',
          };
        }
        return {
          slice: req.slice,
          availability: 'empty',
          text: '',
          byteLength: 0,
          sourceVersion: combinedVersion,
          truncated: false,
        };
      }

      const nextCursor = nextCursorPayload ? encodeCursor(nextCursorPayload) : undefined;
      const extraAnomalyReasons: string[] = [];
      if (anyUnavailable) extraAnomalyReasons.push('部分外部源暂不可用');
      if (hasMoreSourcesOrBatches && nextCursorPayload) extraAnomalyReasons.push('仍有未拉取的后续外部批次');
      const hiddenAnomalySummary = buildAnomalySummary(hiddenCount, hiddenAnomalyCount, extraAnomalyReasons);

      return {
        slice: req.slice,
        availability: 'ready',
        text: out,
        byteLength: Buffer.byteLength(out, 'utf8'),
        sourceVersion: combinedVersion,
        truncated: nextCursor !== undefined,
        totalItems: totalObservedItems,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        ...(hiddenAnomalySummary !== undefined ? { hiddenAnomalySummary } : {}),
      };
    },
  };
}
