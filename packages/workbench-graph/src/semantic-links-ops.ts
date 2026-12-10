/** `@dsh-workbench/workbench-graph` 语义链接、语义调用流与符号行号校验实现。 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeAnalysisService,
  PathBoundary,
  gitBlobId,
  type FreshnessMode,
  type ProjectFileGraphV1,
  type SymbolQueryResult,
} from '@dsh-workbench/code-analysis';
import {
  captureWorkspaceAnchor,
  parseStoredAnchor,
  reconcileCaptureWindowAnchor,
  unknownAnchor,
  type SnapshotAnchors,
  type WorkspaceAnchor,
} from './anchor.js';
import {
  createWorkbenchContextProvider,
  type ContextProjectionBackend,
  type KnowledgeMemorySource,
  type NoteDigestProjectionRow,
  type RoleContextBinding,
  type RoleContextProvider,
  type StaleKnowledgeProjectionRow,
} from './context-projection.js';
import { probeGitStatusV2 } from './git-probe.js';
import {
  ReconcileScheduler,
  type KnowledgeProbeFn,
} from './reconcile-scheduler.js';
import {
  ARCHITECTURE_FILE_PATH,
  KNOWLEDGE_DIRECTORY,
  MODULES_DIRECTORY,
  NOTES_DIRECTORY,
  buildAdoptedArchitecture,
  decodeArchitectureFile,
  decodeModuleFile,
  decodeNoteFile,
  detectModuleCycles,
  encodeArchitectureFile,
  encodeModuleFile,
  encodeNoteFile,
  formatAnchorString,
  isSafeCatalogPath,
  isSafeNoteIdSegment,
  moduleIdFromFilePath,
  noteRefFromFilePath,
  parseAnchorString,
  withinLocalKnowledgeDirectory,
  type AdoptedArchitectureV1,
  type ArchitectureFileV1,
  type KnowledgeConflictV1,
  type ModuleFileV1,
  type ModuleInterfaceV1,
  type NoteAnchorV1,
  type NoteFileV1,
  type NoteKindV1,
  type NoteTrustState,
} from './codec.js';
import {
  classifyFragmentedModule,
  evaluateKnowledgeDrift,
  type BasisAccessErrorIssue,
  type BrokenAnchorIssue,
  type ChangedBasisIssue,
  type DecodeErrorIssue,
  type FlowCoverageSummary,
  type FragmentedModuleIssue,
  type KnowledgeDriftReport,
  type KnowledgeLintOptions,
  type MissingBasisIssue,
  type OversizedNoteIssue,
  type UnbaselinedBasisIssue,
} from './doc-linter.js';
import {
  compareFormalObservedGraphs,
  pathOwnershipOf,
  summarizeFormalDiff,
  type FormalDiffSummary,
  type FormalObservedFindingV1,
} from './formal-diff.js';
import type { WorkbenchSqlStore } from './schema.js';

import * as helpers from './note-helpers.js';
import {
  BASIS_PENDING_REASONS, CURRENT_CODEC_REV, KNOWLEDGE_DENIED_PREFIXES, MAX_KNOWLEDGE_FILE_BYTES, MAX_OUTPUT_BYTES, VERIFY_REASON_PRIORITY,
  type ArchiveNoteResult, type BootstrapArchitectureOptions, type BootstrapArchitectureResult, type CompareArchitectureResult,
  type DeepenArchitectureOptions, type DeepenArchitectureResult, type ExistingKnowledgeRow, type GraphFindHit, type GraphFindResult,
  type GraphLookResult, type GraphServiceHost, type IndexedNoteSummary, type KnowledgeFileRow, type KnowledgeScanCoverage,
  type KnowledgeScanResult, type LoadedArchitectureCatalog, type PendingVerifyReason, type ReconcileReport, type ReconcileTrigger,
  type RecordNoteInput, type RecordNoteResult, type ScannedKnowledgeFile, type SemanticFlowRecord, type SemanticFlowStepRecord,
  type SemanticLinkCheckResult, type SemanticLinkEndpointInfo, type SemanticLinkRecord, type SemanticVerificationState,
  type VerifyNoteResult, type VerifyReason, type VerifyState,
} from './service-types.js';

const execFileAsync = promisify(execFile);
const {
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, extractTextSnippet,
  extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
  repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /** 从 SQLite 索引获取每条笔记已记录的 basisHashes 与版本号元信息。 */
function readIndexedNoteMetaMap(
  host: GraphServiceHost,realRoot: string, lineRef: string): Map<string, { version: number; basisHashes: Record<string, string> }> {
    const repoKey = repoKeyFor(realRoot);
    const rows = host.store.db
      .prepare(
        `SELECT entity_id, write_rev, meta_json FROM workbench_knowledge_files
         WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id IS NOT NULL`,
      )
      .all(repoKey, lineRef) as Array<{ entity_id: string; write_rev: number | null; meta_json: string }>;
    const out = new Map<string, { version: number; basisHashes: Record<string, string> }>();
    for (const row of rows) {
      const meta = parseMetaJson(row.meta_json);
      const rawHashes = meta['basisHashes'];
      const basisHashes =
        rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
          ? (rawHashes as Record<string, string>)
          : {};
      out.set(row.entity_id, {
        version: typeof row.write_rev === 'number' && row.write_rev >= 1 ? row.write_rev : 1,
        basisHashes,
      });
    }
    return out;
  }

  /** 解析笔记正文中的轻量语义指令（`relation:` / `from_symbol:` / `to_symbol:` / `steps:`）。 */
function parseSemanticDirectives(body: string): {
    relation: string;
    fromSymbol: string | null;
    toSymbol: string | null;
    steps: string[];
  } {
    let relation = 'calls';
    let fromSymbol: string | null = null;
    let toSymbol: string | null = null;
    const steps: string[] = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/^[-*]\s+/, '');
      const mRel = /^relation\s*:\s*([a-zA-Z0-9_-]+)/i.exec(line);
      if (mRel) {
        relation = mRel[1]!.toLowerCase();
        continue;
      }
      const mFromSym = /^from_symbol\s*:\s*(.+)$/i.exec(line);
      if (mFromSym) {
        const val = mFromSym[1]!.trim();
        if (val) fromSymbol = val;
        continue;
      }
      const mToSym = /^to_symbol\s*:\s*(.+)$/i.exec(line);
      if (mToSym) {
        const val = mToSym[1]!.trim();
        if (val) toSymbol = val;
        continue;
      }
      const mSteps = /^steps\s*:\s*(.+)$/i.exec(line);
      if (mSteps) {
        for (const item of mSteps[1]!.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
          steps.push(item);
        }
      }
    }
    return { relation, fromSymbol, toSymbol, steps };
  }

  /** 解析锚点对应的模块归属、文件路径、符号行号及实时存活状态。 */
async function resolveSemanticEndpoint(
  host: GraphServiceHost,
    boundary: PathBoundary,
    anchor: NoteAnchorV1,
    symbolName: string | null,
    catalog: LoadedArchitectureCatalog,
  ): Promise<{ info: SemanticLinkEndpointInfo; brokenReason: string | null }> {
    const matchModuleForPath = (relPath: string): string | null => {
      let bestId: string | null = null;
      let bestLen = -1;
      for (const mod of catalog.modules) {
        for (const p of mod.paths) {
          const cleanP = p.replace(/\/+$/, '');
          if (relPath === cleanP || relPath.startsWith(`${cleanP}/`)) {
            if (cleanP.length > bestLen) {
              bestLen = cleanP.length;
              bestId = mod.id;
            }
          }
        }
      }
      return bestId;
    };

    if (anchor.kind === 'module') {
      const mod = catalog.modules.find(m => m.id === anchor.moduleId);
      if (!mod) {
        return {
          info: {
            anchor,
            moduleId: anchor.moduleId,
            filePath: null,
            symbolName,
            range: null,
            anchorStatus: 'retired',
          },
          brokenReason: `模块 ${anchor.moduleId} 不存在`,
        };
      }
      return {
        info: {
          anchor,
          moduleId: mod.id,
          filePath: mod.paths[0] ?? null,
          symbolName,
          range: null,
          anchorStatus: 'live',
        },
        brokenReason: null,
      };
    }

    if (anchor.kind === 'interface') {
      const mod = catalog.modules.find(m => m.id === anchor.moduleId);
      const ifc = mod?.interfaces.find(i => i.id === anchor.interfaceId);
      if (!mod || !ifc) {
        return {
          info: {
            anchor,
            moduleId: anchor.moduleId,
            filePath: null,
            symbolName,
            range: null,
            anchorStatus: 'retired',
          },
          brokenReason: `接口 ${anchor.moduleId}/${anchor.interfaceId} 不存在`,
        };
      }
      return {
        info: {
          anchor,
          moduleId: mod.id,
          filePath: ifc.paths[0] ?? mod.paths[0] ?? null,
          symbolName,
          range: null,
          anchorStatus: 'live',
        },
        brokenReason: null,
      };
    }

    if (anchor.kind !== 'file') {
      // 旧版 UI link 列表仅支持节点端点；结构化边锚点请通过 graph_look("trace:<flowId>") 或 Tree 视图消费。
      return {
        info: {
          anchor,
          moduleId: null,
          filePath: null,
          symbolName,
          range: null,
          anchorStatus: 'retired',
        },
        brokenReason: `语义边不支持直接作为旧版 link 端点，请改用 trace/tree 视图查看: ${formatAnchorString(anchor)}`,
      };
    }

    // anchor.kind === 'file'
    const filePath = anchor.path;
    const moduleId = matchModuleForPath(filePath);
    try {
      let fileBoundary = boundary;
      if (filePath.startsWith(`${NOTES_DIRECTORY}/`)) {
        const { realRoot } = boundary;
        const knowledgeBaseRoot = host.resolveKnowledgeBaseRoot(realRoot, { createShadow: false });
        if (knowledgeBaseRoot === null) {
          return {
            info: { anchor, moduleId, filePath, symbolName, range: null, anchorStatus: 'retired' },
            brokenReason: `知识存储已关闭，无法读取锚点文件：${filePath}`,
          };
        }
        if (knowledgeBaseRoot !== realRoot) {
          fileBoundary = await PathBoundary.create(knowledgeBaseRoot, {
            deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
            maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
          });
        }
      }
      const buf = await fileBoundary.readRaw(filePath, MAX_KNOWLEDGE_FILE_BYTES);
      const text = buf.toString('utf8');
      let range: { startLine: number; endLine: number } | null = null;
      if (symbolName) {
        const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const symRe = new RegExp(`\\b(?:function|class|interface|type|const|let|var|def|export\\s+(?:async\\s+)?function)\\s+${escaped}\\b|\\b${escaped}\\s*[:=]`);
        const lines = text.split(/\r?\n/);
        const hitIdx = lines.findIndex(line => symRe.test(line));
        if (hitIdx < 0) {
          return {
            info: {
              anchor,
              moduleId,
              filePath,
              symbolName,
              range: null,
              anchorStatus: 'retired',
            },
            brokenReason: `文件 ${filePath} 中找不到导出符号 ${symbolName}`,
          };
        }
        range = { startLine: hitIdx + 1, endLine: hitIdx + 1 };
      }
      return {
        info: {
          anchor,
          moduleId,
          filePath,
          symbolName,
          range,
          anchorStatus: 'live',
        },
        brokenReason: null,
      };
    } catch {
      return {
        info: {
          anchor,
          moduleId,
          filePath,
          symbolName,
          range: null,
          anchorStatus: 'retired',
        },
        brokenReason: `锚点文件不存在：${filePath}`,
      };
    }
  }

  /** 对单个语义连接/步骤执行真实基线哈希与锚点实时校验。 */
async function evaluateSemanticVerification(
    boundary: PathBoundary,
    basisFiles: readonly string[],
    basisHashes: Readonly<Record<string, string>>,
    fromBroken: string | null,
    toBroken: string | null,
  ): Promise<SemanticVerificationState> {
    if (fromBroken || toBroken) {
      return { status: 'broken', reason: fromBroken || toBroken! };
    }
    for (const relPath of basisFiles) {
      try {
        const buf = await boundary.readRaw(relPath, MAX_KNOWLEDGE_FILE_BYTES);
        const expected = basisHashes[relPath];
        if (expected) {
          const actual = gitBlobId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 'sha1');
          if (actual !== expected) {
            return { status: 'suspect', reason: `依据文件已改动（${relPath}），语义需复核` };
          }
        }
      } catch {
        return { status: 'broken', reason: `依据文件缺失：${relPath}` };
      }
    }
    return { status: 'verified' };
  }

  /** 加载全部 `.workbench/notes` 目录下的解码笔记及实时边界上下文。 */
async function loadNotesAndContext(
  host: GraphServiceHost,workspaceRoot: string, signal?: AbortSignal): Promise<{
    realRoot: string;
    boundary: PathBoundary;
    catalog: LoadedArchitectureCatalog;
    notes: NoteFileV1[];
    indexedMeta: Map<string, { version: number; basisHashes: Record<string, string> }>;
  }> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const scanResult = await host.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
    const boundary = await PathBoundary.create(realRoot, {
      deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
      maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
    });
    const catalog = await host.loadArchitecture(realRoot, signal);
    const indexedMeta = readIndexedNoteMetaMap(host, realRoot, host.defaultLineRef);
    const notes: NoteFileV1[] = [];
    for (const file of scanResult.files) {
      if (file.kind !== 'note') continue;
      const decoded = decodeNoteFile(file.relPath, file.bytes);
      if (typeof decoded !== 'string') notes.push(decoded);
    }
    notes.sort((a, b) => compareAscii(a.id, b.id));
    return { realRoot, boundary, catalog, notes, indexedMeta };
  }

  /**
   * 查询所有结构化语义联系（`kind === 'link'` 笔记），并附带模块归属、符号行号与实时新鲜度检验。
   */
export async function runListSemanticLinks(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ items: SemanticLinkRecord[]; catalogRevision: number }> {
    const { boundary, catalog, notes, indexedMeta } = await loadNotesAndContext(host, workspaceRoot, opts.signal);
    const items: SemanticLinkRecord[] = [];
    for (const note of notes) {
      if (note.kind !== 'link') continue;
      const dir = parseSemanticDirectives(note.body);
      const toAnchor = note.extraAnchors[0] ?? note.anchor;
      const fromRes = await resolveSemanticEndpoint(host, boundary, note.anchor, dir.fromSymbol, catalog);
      const toRes = await resolveSemanticEndpoint(host, boundary, toAnchor, dir.toSymbol, catalog);
      const meta = indexedMeta.get(note.id);
      const mergedHashes = { ...(meta?.basisHashes ?? {}), ...(note.basisHashes ?? {}) };
      const verification = await evaluateSemanticVerification(
        boundary,
        note.basisFiles,
        mergedHashes,
        fromRes.brokenReason,
        toRes.brokenReason,
      );
      items.push({
        noteId: note.id,
        version: meta?.version ?? 1,
        topic: note.topic,
        conclusion: note.conclusion,
        relation: dir.relation,
        from: fromRes.info,
        to: toRes.info,
        verification,
        currentEligible: verification.status === 'verified',
        freshness: verification.status === 'verified' ? 'fresh' : 'stale',
        ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
        ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
      });
    }
    return { items, catalogRevision: Math.max(1, catalog.modules.length) };
  }

  /**
   * 查询跨模块执行流程图（`kind === 'flow'` 笔记），支持显式引用 `link` 序列或从多跳 `extraAnchors` 合成步骤并检测断链缺口。
   */
export async function runListSemanticFlows(
  host: GraphServiceHost,
    workspaceRoot: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ items: SemanticFlowRecord[]; catalogRevision: number }> {
    const { boundary, catalog, notes, indexedMeta } = await loadNotesAndContext(host, workspaceRoot, opts.signal);
    const linkList = await runListSemanticLinks(host, workspaceRoot, opts);
    const linkById = new Map(linkList.items.map(l => [l.noteId, l]));

    const flows: SemanticFlowRecord[] = [];
    for (const note of notes) {
      if (note.kind !== 'flow') continue;
      const dir = parseSemanticDirectives(note.body);
      const meta = indexedMeta.get(note.id);
      const mergedHashes = { ...(meta?.basisHashes ?? {}), ...(note.basisHashes ?? {}) };
      const flowBasisVerification = await evaluateSemanticVerification(
        boundary,
        note.basisFiles,
        mergedHashes,
        null,
        null,
      );

      const steps: SemanticFlowStepRecord[] = [];
      if (dir.steps.length > 0) {
        dir.steps.forEach((stepLinkId, idx) => {
          const found = linkById.get(stepLinkId) ?? null;
          steps.push({
            index: idx + 1,
            linkNoteId: stepLinkId,
            item: found,
            problem: found ? null : `缺失语义联系 ${stepLinkId}`,
          });
        });
      } else {
        const anchors = [note.anchor, ...note.extraAnchors];
        for (let i = 0; i < anchors.length - 1; i += 1) {
          const fromRes = await resolveSemanticEndpoint(host, boundary, anchors[i]!, null, catalog);
          const toRes = await resolveSemanticEndpoint(host, boundary, anchors[i + 1]!, null, catalog);
          const stepVerif = await evaluateSemanticVerification(
            boundary,
            note.basisFiles,
            mergedHashes,
            fromRes.brokenReason,
            toRes.brokenReason,
          );
          const synthId = `${note.id}#step-${i + 1}`;
          const synthItem: SemanticLinkRecord = {
            noteId: synthId,
            version: meta?.version ?? 1,
            topic: `${fromRes.info.moduleId ?? formatAnchorString(anchors[i]!)} → ${toRes.info.moduleId ?? formatAnchorString(anchors[i + 1]!)}`,
            conclusion: note.conclusion,
            relation: dir.relation,
            from: fromRes.info,
            to: toRes.info,
            verification: stepVerif,
            currentEligible: stepVerif.status === 'verified',
            freshness: stepVerif.status === 'verified' ? 'fresh' : 'stale',
            ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
            ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
          };
          steps.push({
            index: i + 1,
            linkNoteId: synthId,
            item: synthItem,
            problem: stepVerif.status === 'verified' ? null : stepVerif.reason,
          });
        }
      }

      const gapsAfter: number[] = [];
      for (let i = 0; i < steps.length - 1; i += 1) {
        const cur = steps[i]!.item;
        const next = steps[i + 1]!.item;
        if (!cur || !next) {
          gapsAfter.push(i + 1);
          continue;
        }
        const curToMod = cur.to.moduleId;
        const nextFromMod = next.from.moduleId;
        const curToFile = cur.to.filePath;
        const nextFromFile = next.from.filePath;
        const sameMod = curToMod !== null && curToMod === nextFromMod;
        const sameFile = curToFile !== null && curToFile === nextFromFile;
        if (!sameMod && !sameFile) {
          gapsAfter.push(i + 1);
        }
      }

      const allStepsOk =
        steps.length > 0 &&
        steps.every(s => s.problem === null && s.item !== null && s.item.verification.status === 'verified');
      const eligible = flowBasisVerification.status === 'verified' && allStepsOk && gapsAfter.length === 0;

      flows.push({
        noteId: note.id,
        version: meta?.version ?? 1,
        topic: note.topic,
        conclusion: note.conclusion,
        steps,
        gapsAfter,
        currentEligible: eligible,
        freshness: eligible ? 'fresh' : 'stale',
        ...(note.updatedBy ? { updatedBy: note.updatedBy } : {}),
        ...(note.updatedAt ? { updatedAt: note.updatedAt } : {}),
      });
    }

    return { items: flows, catalogRevision: linkList.catalogRevision };
  }

  /** 按需复检一组语义联系笔记的最新存活状态。 */
export async function runCheckSemanticLinks(
  host: GraphServiceHost,
    workspaceRoot: string,
    requests: ReadonlyArray<{ noteId: string; version?: number }>,
  ): Promise<SemanticLinkCheckResult[]> {
    const { items } = await runListSemanticLinks(host, workspaceRoot);
    const byId = new Map(items.map(item => [item.noteId, item]));
    return requests.map(req => {
      const hit = byId.get(req.noteId);
      return {
        noteId: req.noteId,
        version: hit?.version ?? req.version ?? 1,
        verification: hit
          ? hit.verification
          : { status: 'broken', reason: `未找到语义联系笔记 ${req.noteId}` },
      };
    });
  }

