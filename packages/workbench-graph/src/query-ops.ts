/** `@dsh-workbench/workbench-graph` FTS5 检索与只读图导航查询。 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeAnalysisService,
  PathBoundary,
  computeSymbolSignatureMapFromBytes,
  gitBlobId,
  type FileSymbolSignatureMapResult,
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
import { ensureSqliteScopeHash } from './sqlite-hash.js';

import {
  listEdgeAnchoredNotes,
  listFileAnchoredNotes,
  listNotesByAnchors,
  listSupersedesProjection,
  listSupersedesSuccessorsByTarget,
  loadReadyFileGraphSnapshot,
} from './knowledge-store-ops.js';
import * as helpers from './note-helpers.js';
import {
  BASIS_PENDING_REASONS, CURRENT_CODEC_REV, KNOWLEDGE_DENIED_PREFIXES, MAX_KNOWLEDGE_FILE_BYTES, MAX_OUTPUT_BYTES, VERIFY_REASON_PRIORITY,
  type ArchiveNoteResult, type BootstrapArchitectureOptions, type BootstrapArchitectureResult, type CompareArchitectureResult,
  type DeepenArchitectureOptions, type DeepenArchitectureResult, type EffectiveNoteStatus, type ExistingKnowledgeRow,
  type GraphFindFormat, type GraphFindHit, type GraphFindResult, type GraphLookResult, type GraphLookView,
  type GraphServiceHost, type GraphTreeDirection, type IndexedNoteSummary, type KnowledgeFileRow, type KnowledgeScanCoverage,
  type KnowledgeScanResult, type LoadedArchitectureCatalog, type PendingVerifyReason, type ReconcileReport, type ReconcileTrigger,
  type RecordNoteInput, type RecordNoteResult, type ScannedKnowledgeFile, type SemanticFlowRecord, type SemanticFlowStepRecord,
  type SemanticLinkCheckResult, type SemanticLinkEndpointInfo, type SemanticLinkRecord, type SemanticVerificationState,
  type VerifyNoteResult, type VerifyReason, type VerifyState,
} from './service-types.js';
import {
  effectiveStatusRank,
  renderModuleDocView,
  renderSearchMarkdown,
  renderTraceView,
  renderTreeView,
  resolveSupersedesFolding,
} from './topology-views.js';

const execFileAsync = promisify(execFile);
const {
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, deriveEffectiveNoteStatus,
  escapeSqlLike, evaluateNoteBasisFreshness, extractTextSnippet, extractVerifyReasons, finalizeLookResult,
  formatEffectiveStatusBadge, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
  repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  normalizeForFtsTrigram, unicodeCaseFold, unicodeFtsRequiresExactScan, validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /**
   * Search tracked `.workbench/` notes (hybrid FTS5 trigram + short-term filter + BM25/snippet),
   * SQLite-cached modules, and knowledge files with unified ranking and exact `total` / `hasMore`.
   */
export async function runFind(
  host: GraphServiceHost,
    workspaceRoot: string,
    query: string,
    opts: {
      kind?: 'module' | 'file' | 'note' | 'all';
      limit?: number;
      lineRef?: string;
      freshnessMode?: FreshnessMode;
      format?: GraphFindFormat;
    } = {},
    signal?: AbortSignal,
  ): Promise<GraphFindResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? host.defaultFreshnessMode;
    await host.scheduler.ensureFresh(realRoot, repoKey, lineRef, mode, host.runReconcileBound, signal);
    const kind = opts.kind ?? 'all';
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const trimmed = query.trim();
    const fullPhraseLower = unicodeCaseFold(trimmed);
    const rawTerms = trimmed.length > 0 ? trimmed.split(/\s+/).filter(Boolean) : [];
    const termsLower = [...new Set(rawTerms.map(t => unicodeCaseFold(t)))];
    const normalizedTerms = rawTerms.map(t => normalizeForFtsTrigram(t));
    const longTerms = normalizedTerms.filter(t => Array.from(t).length >= 3);
    const shortTermsLower = termsLower.filter(t => Array.from(t).length < 3);
    const requiresUnicodeExactScan = rawTerms.some(t => unicodeFtsRequiresExactScan(t));

    type RankedHit = {
      hit: GraphFindHit;
      matchTier: number;
      fieldTier: number;
      effectiveRank: number;
      intraScore: number;
      kindOrder: number;
      pathKey: string;
      idKey: string;
    };

    const ranked: RankedHit[] = [];
    let supersededCount = 0;
    let staleMatchCount = 0;
    const foldedNotesForPostSlice: Array<{ noteId: string; successorId: string }> = [];
    const badgeByNoteId = new Map<string, string>();

    if (trimmed.length > 0 && (kind === 'note' || kind === 'all')) {
      type NoteCandidateRow = {
        doc_id: number | bigint;
        path: string;
        blob_sha: string;
        verify_state: VerifyState;
        verify_reason: VerifyReason;
        meta_json: string;
        note_id: string;
        anchor: string;
        topic: string;
        conclusion: string;
        body: string;
        raw_bm25: number;
        body_snippet: string;
        auto_snippet: string;
      };

      let rows: NoteCandidateRow[];
      const derivedIndex = host.getDerivedIndex(realRoot);
      const isPureCjkQuery =
        longTerms.length === 0
        && rawTerms.length > 0
        && rawTerms.length <= 8
        && !requiresUnicodeExactScan
        && rawTerms.every(t => /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(t));

      if (longTerms.length > 0 && longTerms.length <= 8 && !requiresUnicodeExactScan) {
        ensureSqliteScopeHash(host.store.db);
        const matchExpr = longTerms.map(t => ftsTrigramPhrase(t)).join(' AND ');
        rows = host.store.db
          .prepare(
            `SELECT kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json,
                    f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                    bm25(workbench_notes_fts, 0.0, 0.0, 4.0, 6.0, 2.0, 1.0) AS raw_bm25,
                    snippet(workbench_notes_fts, 5, '', '', '…', 24) AS body_snippet,
                    snippet(workbench_notes_fts, -1, '', '', '…', 24) AS auto_snippet
             FROM workbench_knowledge_files kf
             JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'
               AND workbench_notes_fts MATCH ?`,
          )
          .all(repoKey, lineRef, matchExpr) as NoteCandidateRow[];

        // 通过派生索引 `derived_blob_anchors` 覆盖索引查找 extraAnchors 命中，消除全表 `json_each(meta_json)` 扫描。
        const seenDocIds = new Set(rows.map(r => Number(r.doc_id)));
        const anchorCandidateIds = derivedIndex
          .findDocIdsByAnchorTerms(host.store.db, repoKey, lineRef, longTerms.map(t => unicodeCaseFold(t)))
          .filter(id => !seenDocIds.has(id));
        if (anchorCandidateIds.length > 0) {
          const placeholders = anchorCandidateIds.map(() => '?').join(', ');
          const extraRows = host.store.db
            .prepare(
              `SELECT kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json,
                      f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                      0.0 AS raw_bm25, '' AS body_snippet, '' AS auto_snippet
               FROM workbench_knowledge_files kf
               JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
               WHERE kf.doc_id IN (${placeholders})`,
            )
            .all(...anchorCandidateIds) as NoteCandidateRow[];
          for (const er of extraRows) {
            if (!seenDocIds.has(Number(er.doc_id))) {
              seenDocIds.add(Number(er.doc_id));
              rows.push(er);
            }
          }
        }
      } else if (isPureCjkQuery) {
        // 2 字及以上或单字中文查询直接走派生索引无正文 CJK 2-gram/1-gram FTS5，避免全表扫正文。
        const candidateDocIds = derivedIndex.searchNoteDocIds(host.store.db, repoKey, lineRef, rawTerms);
        if (candidateDocIds !== null) {
          if (candidateDocIds.length === 0) {
            rows = [];
          } else {
            const placeholders = candidateDocIds.map(() => '?').join(', ');
            rows = host.store.db
              .prepare(
                `SELECT kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json,
                        f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                        0.0 AS raw_bm25, '' AS body_snippet, '' AS auto_snippet
                 FROM workbench_knowledge_files kf
                 JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
                 WHERE kf.doc_id IN (${placeholders})`,
              )
              .all(...candidateDocIds) as NoteCandidateRow[];
          }
        } else {
          rows = host.store.db
            .prepare(
              `SELECT kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json,
                      f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                      0.0 AS raw_bm25, '' AS body_snippet, '' AS auto_snippet
               FROM workbench_knowledge_files kf
               JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
               WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'`,
            )
            .all(repoKey, lineRef) as NoteCandidateRow[];
        }
      } else {
        rows = host.store.db
          .prepare(
            `SELECT kf.doc_id, kf.path, kf.blob_sha, kf.verify_state, kf.verify_reason, kf.meta_json,
                    f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                    0.0 AS raw_bm25, '' AS body_snippet, '' AS auto_snippet
             FROM workbench_knowledge_files kf
             JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'`,
          )
          .all(repoKey, lineRef) as NoteCandidateRow[];
      }

      const matchedNotes: Array<{
        summary: IndexedNoteSummary;
        rankedEntry: RankedHit;
        effectiveStatus: EffectiveNoteStatus;
      }> = [];

      for (const row of rows) {
        const meta = parseMetaJson(row.meta_json);
        const extraAnchors = Array.isArray(meta['extraAnchors'])
          ? meta['extraAnchors'].filter((x): x is string => typeof x === 'string')
          : [];
        const allAnchors = Array.isArray(meta['anchors'])
          ? meta['anchors'].filter((x): x is string => typeof x === 'string')
          : [];
        const fieldsByTier = [
          { tier: 3, values: [row.topic] },
          { tier: 2, values: [row.anchor, ...extraAnchors, ...allAnchors, row.conclusion] },
          { tier: 1, values: [row.body] },
        ] as const;

        if (shortTermsLower.length > 0) {
          const allValuesLower = fieldsByTier.flatMap(g => g.values.map(v => unicodeCaseFold(v)));
          if (!shortTermsLower.every(st => allValuesLower.some(v => v.includes(st)))) {
            continue;
          }
        }

        const metrics = matchPositionMetrics(fieldsByTier, fullPhraseLower, termsLower);
        if (!metrics.matched) continue;

        let intraScore = 1 / (1 + metrics.firstCodePointPos);
        if (longTerms.length > 0 && row.raw_bm25 < 0) {
          const posBm25 = -row.raw_bm25;
          intraScore = posBm25 / (1 + posBm25);
        }

        const chosenSnippet =
          longTerms.length > 0 && shortTermsLower.length === 0
            ? (row.body_snippet || row.auto_snippet || extractTextSnippet(row.body, rawTerms))
            : extractTextSnippet(row.body, rawTerms);

        const verifyReasons = [...extractVerifyReasons(meta, row.verify_state, row.verify_reason)];
        const rawTrust = meta['trustState'];
        const trustState: NoteTrustState | undefined =
          rawTrust === 'observed' || rawTrust === 'verified' ? rawTrust : undefined;
        const updatedBy = typeof meta['updatedBy'] === 'string' ? meta['updatedBy'] : undefined;
        const verifiedBy = typeof meta['verifiedBy'] === 'string' ? meta['verifiedBy'] : undefined;
        const basisFiles = Array.isArray(meta['basisFiles'])
          ? meta['basisFiles'].filter((x): x is string => typeof x === 'string' && isSafeCatalogPath(x))
          : [];
        const supersedes = typeof meta['supersedes'] === 'string' ? meta['supersedes'] : undefined;
        const effectiveStatus = deriveEffectiveNoteStatus(trustState, row.verify_state, verifyReasons);
        const badge = formatEffectiveStatusBadge(trustState, row.verify_state, row.verify_reason, verifyReasons);
        badgeByNoteId.set(row.note_id, badge);

        const summary: IndexedNoteSummary = {
          docId: Number(row.doc_id),
          path: row.path,
          blobSha: row.blob_sha,
          verifiedContentMatch:
            typeof meta['verifiedBlobSha'] === 'string' && meta['verifiedBlobSha'] === row.blob_sha,
          noteId: row.note_id,
          kind: (typeof meta['noteKind'] === 'string' ? meta['noteKind'] : 'understanding') as NoteKindV1,
          anchorStr: row.anchor,
          anchor: parseAnchorString(row.anchor),
          extraAnchors,
          topic: row.topic,
          conclusion: row.conclusion,
          basisFiles,
          basisHashes: {},
          hasBasisBaseline: false,
          ...(trustState !== undefined ? { trustState } : {}),
          ...(updatedBy !== undefined ? { updatedBy } : {}),
          ...(verifiedBy !== undefined ? { verifiedBy } : {}),
          ...(supersedes !== undefined ? { supersedes } : {}),
          bodyBytes: 0,
          verifyState: row.verify_state,
          verifyReason: row.verify_reason,
          verifyReasons,
        };

        matchedNotes.push({
          summary,
          effectiveStatus,
          rankedEntry: {
            hit: {
              kind: 'note',
              id: row.note_id,
              title: row.topic,
              subtitle: `${row.anchor} — ${row.conclusion}`,
              snippet: chosenSnippet,
              path: row.path,
              verifyState: row.verify_state,
              effectiveStatus,
              ...(trustState !== undefined ? { trustState } : {}),
              anchorStr: row.anchor,
              basisFiles,
            },
            matchTier: metrics.matchTier,
            fieldTier: metrics.fieldTier,
            effectiveRank: effectiveStatusRank(effectiveStatus),
            intraScore,
            kindOrder: 0,
            pathKey: row.path,
            idKey: row.note_id,
          },
        });
      }

      // 结合全仓轻量 supersedes 投影解析安全折叠，避免仅局部命中时漏判竞争后继或环路。
      const repoSupersedesScope = listSupersedesProjection(host, repoKey, lineRef);
      const folding = resolveSupersedesFolding(
        matchedNotes.map(m => m.summary),
        repoSupersedesScope,
      );
      supersededCount = folding.foldedCount;
      const visibleIds = new Set(folding.visibleNotes.map(n => n.noteId));
      for (const item of matchedNotes) {
        if (!visibleIds.has(item.summary.noteId)) {
          const successorId = folding.supersededByMap.get(item.summary.noteId);
          if (successorId) {
            foldedNotesForPostSlice.push({ noteId: item.summary.noteId, successorId });
          }
          continue;
        }
        if (item.effectiveStatus === 'stale') {
          staleMatchCount += 1;
        }
        ranked.push(item.rankedEntry);
      }
    }

    if (kind === 'module' || kind === 'all') {
      const catalog =
        mode === 'strict'
          ? await host.loadArchitecture(realRoot, signal)
          : (host.loadCatalogFromSqlCache(repoKey, lineRef) ?? (await host.loadArchitecture(realRoot, signal)));
      for (const mod of catalog.modules) {
        const fieldsByTier = [
          { tier: 3, values: [mod.id, mod.name] },
          { tier: 2, values: [mod.responsibility, ...mod.paths] },
        ] as const;
        const metrics = matchPositionMetrics(fieldsByTier, fullPhraseLower, termsLower);
        if (!metrics.matched) continue;
        const modPath = `${MODULES_DIRECTORY}/${mod.id}.json`;
        ranked.push({
          hit: {
            kind: 'module',
            id: mod.id,
            title: mod.name,
            subtitle: mod.paths.join(', '),
            snippet: mod.responsibility,
            path: modPath,
          },
          matchTier: metrics.matchTier,
          fieldTier: metrics.fieldTier,
          effectiveRank: 0,
          intraScore: termsLower.length === 0 ? 1 : 1 / (1 + metrics.firstCodePointPos),
          kindOrder: 1,
          pathKey: modPath,
          idKey: mod.id,
        });
      }
    }

    if (kind === 'file' || kind === 'all') {
      type FileCandidateRow = {
        path: string;
        kind: string;
        verify_state: VerifyState;
      };
      const rows = (
        termsLower.length === 1
          ? host.store.db
              .prepare(
                `SELECT path, kind, verify_state
                 FROM workbench_knowledge_files
                 WHERE repo_key = ? AND line_ref = ? AND LOWER(path) LIKE ? ESCAPE '\\'
                 ORDER BY path ASC`,
              )
              .all(repoKey, lineRef, `%${escapeSqlLike(termsLower[0]!)}%`)
          : host.store.db
              .prepare(
                `SELECT path, kind, verify_state
                 FROM workbench_knowledge_files
                 WHERE repo_key = ? AND line_ref = ?
                 ORDER BY path ASC`,
              )
              .all(repoKey, lineRef)
      ) as FileCandidateRow[];

      for (const row of rows) {
        const metrics = matchPositionMetrics([{ tier: 3, values: [row.path] }], fullPhraseLower, termsLower);
        if (!metrics.matched) continue;
        ranked.push({
          hit: {
            kind: 'file',
            id: row.path,
            title: row.path,
            subtitle: row.kind,
            snippet: row.verify_state ? `verify_state=${row.verify_state}` : 'clean',
            path: row.path,
            verifyState: row.verify_state,
          },
          matchTier: metrics.matchTier,
          fieldTier: metrics.fieldTier,
          effectiveRank: 0,
          intraScore: termsLower.length === 0 ? 1 : 1 / (1 + metrics.firstCodePointPos),
          kindOrder: 2,
          pathKey: row.path,
          idKey: row.path,
        });
      }
    }

    ranked.sort((a, b) => {
      if (b.matchTier !== a.matchTier) return b.matchTier - a.matchTier;
      if (b.fieldTier !== a.fieldTier) return b.fieldTier - a.fieldTier;
      if (b.effectiveRank !== a.effectiveRank) return b.effectiveRank - a.effectiveRank;
      if (b.intraScore !== a.intraScore) return b.intraScore - a.intraScore;
      if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
      if (a.pathKey !== b.pathKey) return a.pathKey < b.pathKey ? -1 : 1;
      return a.idKey < b.idKey ? -1 : a.idKey > b.idKey ? 1 : 0;
    });

    const total = ranked.length;
    const hasMore = total > limit;
    const bounded = ranked.slice(0, limit).map(entry => entry.hit);
    const returnedNoteIds = new Set(bounded.filter(h => h.kind === 'note').map(h => h.id));
    const allFoldedSupersededBy: Record<string, string> = {};
    const supersededByHints: Record<string, string> = {};
    for (const pair of foldedNotesForPostSlice) {
      allFoldedSupersededBy[pair.noteId] = pair.successorId;
      if (!returnedNoteIds.has(pair.successorId)) {
        supersededByHints[pair.noteId] = pair.successorId;
      }
    }
    const result: GraphFindResult = {
      query,
      kind,
      total,
      hasMore,
      hits: bounded,
      supersededCount,
      ...(Object.keys(supersededByHints).length > 0 ? { supersededBy: supersededByHints } : {}),
      staleMatchCount,
    };
    if (opts.format === 'md') {
      result.markdown = renderSearchMarkdown(result, 8 * 1024, badgeByNoteId, allFoldedSupersededBy);
    }
    return result;
  }

  /**
   * Inspect a knowledge target: `architecture` / `overview`, `module:<id>`, `note:<id>`, or a file path.
   */
export async function runLook(
  host: GraphServiceHost,
    workspaceRoot: string,
    target: string,
    opts: {
      depth?: number;
      lineRef?: string;
      freshnessMode?: FreshnessMode;
      view?: GraphLookView;
      direction?: GraphTreeDirection;
      cursor?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<GraphLookResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? host.defaultFreshnessMode;
    await host.scheduler.ensureFresh(realRoot, repoKey, lineRef, mode, host.runReconcileBound, signal);
    const trimmed = target.trim();
    const depth = Math.max(1, Math.min(opts.depth ?? 1, 3));

    const isTraceTarget = trimmed.startsWith('trace:');
    const isNoteTarget = trimmed.startsWith('note:');
    if (isTraceTarget || (isNoteTarget && opts.view === 'trace') || isNoteTarget) {
      const wantTrace = isTraceTarget || opts.view === 'trace';
      const noteId = (isTraceTarget ? trimmed.slice('trace:'.length) : trimmed.slice('note:'.length)).trim();

      if (isTraceTarget && opts.view !== undefined && opts.view !== 'trace') {
        return finalizeLookResult({
          status: 'invalid',
          target,
          resolvedKind: 'trace',
          view: opts.view,
          data: {},
          summary: `View "${opts.view}" is not supported on trace target (got ${target})`,
          truncated: false,
        });
      }
      if (opts.view === 'tree' && !isTraceTarget) {
        return finalizeLookResult({
          status: 'invalid',
          target,
          resolvedKind: 'note',
          view: 'tree',
          data: {},
          summary: `Tree view is only supported for module:<id> or file:<path> (got ${target})`,
          truncated: false,
        });
      }

      const indexedRows = host.store.db
        .prepare(
          `SELECT path, blob_sha, write_rev, verify_state, verify_reason, meta_json
           FROM workbench_knowledge_files
           WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id = ?
           ORDER BY path ASC`,
        )
        .all(repoKey, lineRef, noteId) as Array<{
          path: string;
          blob_sha: string;
          write_rev: number;
          verify_state: VerifyState;
          verify_reason: VerifyReason;
          meta_json: string;
        }>;

      const evaluateNoteLive = async (
        decoded: NoteFileV1,
        effectiveHashes: Record<string, string>,
        effectiveSymbolDigests: Record<string, Record<string, string>>,
        existingReasons: ReadonlySet<PendingVerifyReason>,
        allowCodeAnalysisService: boolean,
      ) => {
        const liveSigCache = new Map<string, FileSymbolSignatureMapResult | null>();
        const liveBasis = await computeBasisHashes(realRoot, decoded.basisFiles, {
          onFileBytes: (relPath, basisBytes, sha1) => {
            if (decoded.basisPolicy !== 'export-contract') return;
            const baselineSyms = effectiveSymbolDigests[relPath];
            const expectedHash = effectiveHashes[relPath];
            if (
              typeof expectedHash !== 'string'
              || expectedHash === sha1
              || !baselineSyms
              || Object.keys(baselineSyms).length === 0
            ) {
              return;
            }
            try {
              liveSigCache.set(relPath, computeSymbolSignatureMapFromBytes(relPath, basisBytes));
            } catch {
              liveSigCache.set(relPath, null);
            }
          },
        });
        const resolveLiveSymbolMap = async (relPath: string): Promise<FileSymbolSignatureMapResult | null> => {
          if (liveSigCache.has(relPath)) return liveSigCache.get(relPath)!;
          if (!allowCodeAnalysisService) return null;
          const codeAnalysis = host.getCodeAnalysis();
          if (typeof codeAnalysis.computeSymbolSignatureMap === 'function') {
            try {
              const res = await codeAnalysis.computeSymbolSignatureMap(realRoot, relPath, signal);
              liveSigCache.set(relPath, res);
              return res;
            } catch {
              liveSigCache.set(relPath, null);
              return null;
            }
          }
          return null;
        };
        const evaluated = await evaluateNoteBasisFreshness({
          basisFiles: decoded.basisFiles,
          basisHashes: effectiveHashes,
          basisSymbolDigests: effectiveSymbolDigests,
          ...(decoded.basisPolicy ? { basisPolicy: decoded.basisPolicy } : {}),
          liveBasis,
          existingReasons,
          resolveLiveSymbolMap,
        });
        const effectiveFreshness = formatFreshnessBadge(
          decoded.trustState,
          evaluated.verifyState,
          evaluated.verifyReason,
        );
        const effectiveBadge = formatEffectiveStatusBadge(
          decoded.trustState,
          evaluated.verifyState,
          evaluated.verifyReason,
          evaluated.verifyReasons,
        );
        const effectiveStatus = deriveEffectiveNoteStatus(
          decoded.trustState,
          evaluated.verifyState,
          evaluated.verifyReasons,
        );
        return { evaluated, effectiveFreshness, effectiveBadge, effectiveStatus, liveBasisHashes: liveBasis.hashes };
      };

      const renderFoundNoteResult = async (
        relPath: string,
        liveBlobSha: string,
        decoded: NoteFileV1,
        row: (typeof indexedRows)[number] | null,
        evaluatedState: Awaited<ReturnType<typeof evaluateNoteLive>>,
      ): Promise<GraphLookResult> => {
        if (wantTrace) {
          if (decoded.kind !== 'flow') {
            return finalizeLookResult({
              status: 'invalid',
              target,
              resolvedKind: 'trace',
              view: 'trace',
              data: { noteId: decoded.id, kind: decoded.kind },
              summary: `Trace view requires kind "flow", but note:${decoded.id} has kind "${decoded.kind}".`,
              truncated: false,
            });
          }
          const catalog =
            mode === 'strict'
              ? await host.loadArchitecture(realRoot, signal)
              : (host.loadCatalogFromSqlCache(repoKey, lineRef) ?? (await host.loadArchitecture(realRoot, signal)));
          const snapshot = await loadReadyFileGraphSnapshot(host, realRoot, repoKey, signal);
          const fileEndpointStatus = new Map<string, 'ok' | 'missing' | 'unknown'>();
          const candidatePaths = new Set<string>();
          for (const step of decoded.steps ?? []) {
            if (step.via.source !== 'dynamic') continue;
            if (step.via.from.kind === 'file') candidatePaths.add(step.via.from.path);
            if (step.via.to.kind === 'file') candidatePaths.add(step.via.to.path);
          }
          for (const rel of candidatePaths) {
            if (!isSafeCatalogPath(rel)) {
              fileEndpointStatus.set(rel, 'missing');
              continue;
            }
            try {
              const { target: abs } = await resolveContainment(realRoot, rel);
              const st = await lstat(abs);
              fileEndpointStatus.set(rel, !st.isSymbolicLink() && st.isFile() ? 'ok' : 'missing');
            } catch (err) {
              fileEndpointStatus.set(rel, classifyFsReadError(err) === 'missing' ? 'missing' : 'unknown');
            }
          }
          const traceRes = renderTraceView({
            flowNote: decoded,
            flowEffectiveStatus: evaluatedState.effectiveStatus,
            flowBadge: evaluatedState.effectiveBadge,
            catalog,
            snapshot,
            listNotesByAnchors: anchors => host.listNotesByAnchors(repoKey, lineRef, anchors),
            checkFileEndpoint: rel => fileEndpointStatus.get(rel) ?? 'unknown',
          });
          return finalizeLookResult({
            status: 'ready',
            target,
            resolvedKind: 'trace',
            view: 'trace',
            data: {
              path: relPath,
              ...traceRes.data,
            },
            summary: traceRes.summary,
            truncated: traceRes.truncated,
          });
        }

        const directSuccessors = listSupersedesSuccessorsByTarget(host, repoKey, lineRef, decoded.id);
        const supersededBy =
          directSuccessors.length > 0
            ? resolveSupersedesFolding(listSupersedesProjection(host, repoKey, lineRef)).supersededByMap.get(decoded.id)
            : undefined;
        const extraStr =
          decoded.extraAnchors.length > 0
            ? decoded.extraAnchors.map(formatAnchorString).join(', ')
            : '(none)';
        const basisStr =
          decoded.basisFiles.length > 0
            ? decoded.basisFiles.map(bp => `${bp} [${evaluatedState.evaluated.basisStatus[bp]}]`).join(', ')
            : '(none)';
        const headerLines = [
          `# Note: ${decoded.topic}`,
          `- ID: ${decoded.id}`,
          `- Anchor: ${formatAnchorString(decoded.anchor)}`,
          `- Extra Anchors: ${extraStr}`,
          `- Kind: ${decoded.kind}`,
          `- Status: [${evaluatedState.effectiveBadge}]`,
          `- Freshness: ${evaluatedState.effectiveFreshness}`,
          ...(supersededBy ? [`- Superseded By: \`note:${supersededBy}\` (已有 Scribe 核验的同域新版本)`] : []),
          ...(decoded.updatedBy || decoded.updatedAt
            ? [`- Updated: ${decoded.updatedBy ?? 'unknown'} @ ${decoded.updatedAt ?? 'unknown'}`]
            : []),
          ...(decoded.supersedes ? [`- Supersedes: note:${decoded.supersedes}`] : []),
          ...(decoded.docOrder !== undefined ? [`- Doc Order: ${decoded.docOrder}`] : []),
          ...(decoded.basisPolicy !== undefined ? [`- Basis Policy: ${decoded.basisPolicy}`] : []),
          `- Basis Paths: ${basisStr}`,
          `- Conclusion: ${decoded.conclusion}`,
          '',
          decoded.body,
        ];
        const bounded = truncateMarkdown(headerLines.join('\n'));
        return finalizeLookResult({
          status: 'ready',
          target,
          resolvedKind: 'note',
          ...(opts.view ? { view: opts.view } : {}),
          data: {
            path: relPath,
            blobSha: liveBlobSha,
            note: decoded,
            ...(row
              ? {
                  verifyState: row.verify_state,
                  verifyReason: row.verify_reason,
                  ...(liveBlobSha === row.blob_sha ? { writeRev: Number(row.write_rev) } : {}),
                }
              : {}),
            liveBasisHashes: evaluatedState.liveBasisHashes,
            effectiveVerifyState: evaluatedState.evaluated.verifyState,
            effectiveVerifyReason: evaluatedState.evaluated.verifyReason,
            effectiveFreshness: evaluatedState.effectiveFreshness,
            effectiveStatus: evaluatedState.effectiveStatus,
            ...(supersededBy ? { supersededBy } : {}),
            basisStatus: evaluatedState.evaluated.basisStatus,
            ...(evaluatedState.evaluated.implOnlyChangedPaths.length > 0
              ? { implOnlyChangedPaths: evaluatedState.evaluated.implOnlyChangedPaths }
              : {}),
          },
          summary: bounded.text,
          truncated: bounded.truncated,
        });
      };

      const knowledgeBaseRoot = host.resolveKnowledgeBaseRoot(realRoot, { createShadow: false });
      if (knowledgeBaseRoot !== null && indexedRows.length > 0) {
        const boundary = await PathBoundary.create(knowledgeBaseRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        for (const row of indexedRows) {
          const rowMeta = parseMetaJson(row.meta_json);
          let bytes: Uint8Array;
          try {
            const buf = await boundary.readRaw(row.path, MAX_KNOWLEDGE_FILE_BYTES);
            bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          } catch (error) {
            const errKind = classifyFsReadError(error);
            host.scheduler.markDirtyForObservation(
              realRoot,
              repoKey,
              lineRef,
              `note-read-err:${row.path}:${row.blob_sha}:${errKind}`,
            );
            continue;
          }

          const liveNoteBlobSha = gitBlobId(bytes, 'sha1');
          const noteBlobDrifted = liveNoteBlobSha !== row.blob_sha;
          const decoded = decodeNoteFile(row.path, bytes);
          if (typeof decoded === 'string') {
            const recordedReasons = extractVerifyReasons(rowMeta, row.verify_state, row.verify_reason);
            const alreadyRecordedDecodeErr =
              hasDecodeError(rowMeta)
              && !noteBlobDrifted
              && recordedReasons.has('decode_error');
            if (!alreadyRecordedDecodeErr) {
              host.scheduler.markDirtyForObservation(
                realRoot,
                repoKey,
                lineRef,
                `note-decode-err:${row.path}:${liveNoteBlobSha}`,
              );
            }
            continue;
          }

          const rawHashes = rowMeta['basisHashes'];
          const metaHashes =
            rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
              ? (rawHashes as Record<string, string>)
              : {};
          const rawSymDigests = rowMeta['basisSymbolDigests'];
          const metaSymDigests =
            rawSymDigests && typeof rawSymDigests === 'object' && !Array.isArray(rawSymDigests)
              ? (rawSymDigests as Record<string, Record<string, string>>)
              : {};

          // 磁盘笔记内容已相对索引漂移时，严禁将旧行 meta 中的陈旧 basisHashes 拼接到新笔记上。
          const effectiveHashes = noteBlobDrifted
            ? (decoded.basisHashes ?? {})
            : Object.keys(metaHashes).length > 0
              ? metaHashes
              : (decoded.basisHashes ?? {});
          const effectiveSymDigests = noteBlobDrifted
            ? (decoded.basisSymbolDigests ?? {})
            : Object.keys(metaSymDigests).length > 0
              ? metaSymDigests
              : (decoded.basisSymbolDigests ?? {});

          const existingReasons = extractVerifyReasons(rowMeta, row.verify_state, row.verify_reason);
          if (noteBlobDrifted) {
            // 与 reconcile-ops pass 1 一致：磁盘笔记改动保留既往非解码待核验状态，叠加 external_edit 并清掉旧 decode_error。
            existingReasons.add('external_edit');
            existingReasons.delete('decode_error');
          }

          // trace 视图以及 depth=1 查询禁止调用 codeAnalysis，仅使用字节级/持久化快照。
          const evaluatedState = await evaluateNoteLive(
            decoded,
            effectiveHashes,
            effectiveSymDigests,
            existingReasons,
            depth >= 2 && !wantTrace,
          );

          const indexedProjected = projectVerifyState(
            extractVerifyReasons(rowMeta, row.verify_state, row.verify_reason),
          );
          const indexedImplOnlyPaths = Array.isArray(rowMeta['implOnlyChangedPaths'])
            ? rowMeta['implOnlyChangedPaths'].filter((x): x is string => typeof x === 'string').sort()
            : [];
          const needsReadRepair =
            noteBlobDrifted
            || JSON.stringify(evaluatedState.evaluated.verifyReasons) !== JSON.stringify(indexedProjected.verifyReasons)
            || evaluatedState.evaluated.verifyState !== row.verify_state
            || evaluatedState.evaluated.verifyReason !== row.verify_reason
            || JSON.stringify(evaluatedState.evaluated.implOnlyChangedPaths) !== JSON.stringify(indexedImplOnlyPaths);
          if (needsReadRepair) {
            // 只读查询绝不直接 mutate SQLite；按观测指纹去重标脏，防止重复查看反复推进代次。
            const obsKey = `note:${row.path}:${liveNoteBlobSha}:${JSON.stringify(evaluatedState.evaluated.verifyReasons)}:${JSON.stringify(evaluatedState.evaluated.implOnlyChangedPaths)}`;
            host.scheduler.markDirtyForObservation(realRoot, repoKey, lineRef, obsKey);
          }

          return renderFoundNoteResult(row.path, liveNoteBlobSha, decoded, row, evaluatedState);
        }
        return finalizeLookResult({
          status: 'not_found',
          target,
          resolvedKind: wantTrace ? 'trace' : 'note',
          ...(wantTrace ? { view: 'trace' } : {}),
          data: {},
          summary: `Note not found: ${noteId}`,
          truncated: false,
        });
      }

      const hasAnyIndexedNote = host.store.db
        .prepare("SELECT 1 FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND kind = 'note' LIMIT 1")
        .get(repoKey, lineRef);

      if (knowledgeBaseRoot !== null && !hasAnyIndexedNote) {
        const scanResult = await host.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
        for (const file of scanResult.files) {
          if (file.kind !== 'note') continue;
          const decoded = decodeNoteFile(file.relPath, file.bytes);
          if (typeof decoded !== 'string' && decoded.id === noteId) {
            const evaluatedState = await evaluateNoteLive(
              decoded,
              decoded.basisHashes ?? {},
              decoded.basisSymbolDigests ?? {},
              new Set<PendingVerifyReason>(['joined_existing_checkout']),
              depth >= 2 && !wantTrace,
            );
            // 冷库回退直接命中磁盘笔记时去重标脏，促使后续 hybrid 查询收敛建库。
            host.scheduler.markDirtyForObservation(
              realRoot,
              repoKey,
              lineRef,
              `cold-note:${file.relPath}:${file.blobSha}:${JSON.stringify(evaluatedState.evaluated.verifyReasons)}`,
            );
            return renderFoundNoteResult(file.relPath, file.blobSha, decoded, null, evaluatedState);
          }
        }
      }

      return finalizeLookResult({
        status: 'not_found',
        target,
        resolvedKind: wantTrace ? 'trace' : 'note',
        ...(wantTrace ? { view: 'trace' } : {}),
        data: {},
        summary: `Note not found: ${noteId}`,
        truncated: false,
      });
    }

    const catalog =
      mode === 'strict'
        ? await host.loadArchitecture(realRoot, signal)
        : (host.loadCatalogFromSqlCache(repoKey, lineRef) ?? (await host.loadArchitecture(realRoot, signal)));

    if (trimmed === '' || trimmed === 'architecture' || trimmed === 'overview' || trimmed === '.') {
      if (opts.view === 'tree' || opts.view === 'trace') {
        return finalizeLookResult({
          status: 'invalid',
          target,
          resolvedKind: 'architecture',
          view: opts.view,
          data: {},
          summary: `View "${opts.view}" is not supported on architecture overview`,
          truncated: false,
        });
      }
      const staleRows = host.listStaleRows(repoKey, lineRef);
      const lines = [
        `## Architecture Overview (${catalog.status})`,
        `- Modules: ${catalog.modules.length}`,
        `- Dependencies: ${catalog.adopted?.dependencies.length ?? 0}`,
        `- Catalog conflicts: ${catalog.conflicts.length}`,
        `- Stale .workbench files: ${staleRows.length}`,
      ];
      for (const mod of catalog.modules) {
        lines.push(`- **${mod.id}** (${mod.name}): ${mod.responsibility} [${mod.paths.join(', ')}]`);
      }
      if (staleRows.length > 0) {
        lines.push(``);
        lines.push(`### Needs Verification`);
        for (const s of staleRows.slice(0, 12)) {
          lines.push(`- \`${s.path}\` (${s.verifyReason ?? 'external_edit'})`);
        }
      }
      const bounded = truncateMarkdown(lines.join('\n'));
      return finalizeLookResult({
        status: 'ready',
        target: trimmed || 'architecture',
        resolvedKind: 'architecture',
        ...(opts.view ? { view: opts.view } : {}),
        data: {
          catalogStatus: catalog.status,
          modules: catalog.modules,
          dependencies: catalog.adopted?.dependencies ?? [],
          conflicts: catalog.conflicts,
          issues: catalog.issues,
          staleFiles: staleRows,
        },
        summary: bounded.text,
        truncated: bounded.truncated,
      });
    }

    const explicitModuleId = trimmed.startsWith('module:') ? trimmed.slice('module:'.length).trim() : null;
    const matchedModule = catalog.modules.find(
      m => m.id === (explicitModuleId ?? trimmed),
    );
    if (matchedModule || explicitModuleId !== null) {
      if (!matchedModule) {
        return finalizeLookResult({
          status: 'not_found',
          target,
          resolvedKind: 'module',
          ...(opts.view ? { view: opts.view } : {}),
          data: {},
          summary: `Module not found: ${explicitModuleId}`,
          truncated: false,
        });
      }

      if (opts.view === 'trace') {
        return finalizeLookResult({
          status: 'invalid',
          target,
          resolvedKind: 'module',
          view: 'trace',
          data: {},
          summary: 'Trace view is only supported for trace:<flowId> or note:<flowId>',
          truncated: false,
        });
      }

      if (opts.view === 'tree') {
        // Tree 视图严格零 codeAnalysis 调用，仅读取 formal 目录与持久化 file_graph 快照。
        const snapshot = await loadReadyFileGraphSnapshot(host, realRoot, repoKey, signal);
        const edgeNotes = listEdgeAnchoredNotes(host, repoKey, lineRef);
        const treeRes = renderTreeView({
          rootAnchor: `module:${matchedModule.id}`,
          isModuleRoot: true,
          catalog,
          snapshot,
          direction: opts.direction ?? 'downstream',
          depth,
          listNotesByAnchors: anchors => host.listNotesByAnchors(repoKey, lineRef, anchors),
          edgeNotes,
        });
        return finalizeLookResult({
          status: 'ready',
          target,
          resolvedKind: 'module',
          view: 'tree',
          data: {
            module: matchedModule,
            ...treeRes.data,
          },
          summary: treeRes.summary,
          truncated: treeRes.truncated,
        });
      }

      // 外层 runLook 已按 mode 执行 ensureFresh，内部复用同一快照走 cache_first 避免 strict 重复全库对账。
      const relatedNotes = await host.find(
        realRoot,
        `module:${matchedModule.id}`,
        { kind: 'note', limit: 20, lineRef, freshnessMode: 'cache_first' },
        signal,
      );
      const linkedNotes = host.listNotesLinkedToModule(repoKey, lineRef, matchedModule.id);
      const edgeNotes = listEdgeAnchoredNotes(host, repoKey, lineRef);
      const scopeNotes = listSupersedesProjection(host, repoKey, lineRef);
      const modulePatterns = catalog.modules.map(m => ({ value: m, paths: m.paths }));
      const foldedScopeIds = new Set(resolveSupersedesFolding(scopeNotes).supersededByMap.keys());
      const subFileNoteCount = listFileAnchoredNotes(host, repoKey, lineRef).filter(item => {
        if (foldedScopeIds.has(item.noteId)) return false;
        const own = pathOwnershipOf(item.filePath, modulePatterns);
        return own.status === 'owner' && own.owner.id === matchedModule.id;
      }).length;

      let observed: Partial<Record<'symbols', SymbolQueryResult>> | undefined;
      if (depth >= 2 && matchedModule.paths[0] && matchedModule.paths[0] !== '.') {
        observed = {
          symbols: await host.getCodeAnalysis().querySymbols(
            realRoot,
            { prefix: matchedModule.paths[0], limit: 20, freshnessMode: mode },
            signal,
          ),
        };
      }

      const docRes = renderModuleDocView({
        module: matchedModule,
        catalog,
        linkedNotes,
        edgeNotes,
        subFileNoteCount,
        scopeNotes,
        ...(observed?.symbols ? { observedSymbols: observed.symbols } : {}),
        ...(opts.cursor ? { cursor: opts.cursor } : {}),
      });
      const pageIdSet = new Set(docRes.pageNoteIds);
      const linkedCards = docRes.visibleNotes.filter(n => pageIdSet.has(n.noteId)).map(toRoutingCard);
      return finalizeLookResult({
        status: 'ready',
        target,
        resolvedKind: 'module',
        view: 'doc',
        ...(docRes.nextCursor ? { nextCursor: docRes.nextCursor } : {}),
        ...(docRes.omittedCount !== undefined ? { omittedCount: docRes.omittedCount } : {}),
        data: {
          module: matchedModule,
          notes: relatedNotes.hits,
          totalLinkedNotes: docRes.visibleNotes.length,
          pageNoteIds: docRes.pageNoteIds,
          linkedNotes: linkedCards,
          ...(docRes.supersededCount > 0 ? { supersededCount: docRes.supersededCount } : {}),
          ...(docRes.cursorStale ? { cursorStale: true } : {}),
          ...(observed ? { observed } : {}),
        },
        summary: docRes.summary,
        truncated: Boolean(docRes.nextCursor) || docRes.byteTruncated,
      });
    }

    const filePath = trimmed.startsWith('file:') ? trimmed.slice('file:'.length).trim() : trimmed;
    if (!isSafeCatalogPath(filePath)) {
      return finalizeLookResult({
        status: 'invalid',
        target,
        resolvedKind: 'file',
        ...(opts.view ? { view: opts.view } : {}),
        data: {},
        summary: `Invalid file path target: ${filePath}`,
        truncated: false,
      });
    }

    if (opts.view === 'trace') {
      return finalizeLookResult({
        status: 'invalid',
        target,
        resolvedKind: 'file',
        view: 'trace',
        data: {},
        summary: 'Trace view is only supported for trace:<flowId> or note:<flowId>',
        truncated: false,
      });
    }

    if (opts.view === 'tree') {
      const snapshot = await loadReadyFileGraphSnapshot(host, realRoot, repoKey, signal);
      const edgeNotes = listEdgeAnchoredNotes(host, repoKey, lineRef);
      const treeRes = renderTreeView({
        rootAnchor: `file:${filePath}`,
        isModuleRoot: false,
        catalog,
        snapshot,
        direction: opts.direction ?? 'downstream',
        depth,
        listNotesByAnchors: anchors => host.listNotesByAnchors(repoKey, lineRef, anchors),
        edgeNotes,
      });
      return finalizeLookResult({
        status: 'ready',
        target,
        resolvedKind: 'file',
        view: 'tree',
        data: {
          path: filePath,
          ...treeRes.data,
        },
        summary: treeRes.summary,
        truncated: treeRes.truncated,
      });
    }

    const ownership = pathOwnershipOf(
      filePath,
      catalog.modules.map(m => ({ value: m, paths: m.paths })),
    );
    const notes = await host.find(
      realRoot,
      filePath,
      { kind: 'note', limit: 10, lineRef, freshnessMode: 'cache_first' },
      signal,
    );
    const referencedByNotes = host.listNotesLinkedToFile(repoKey, lineRef, filePath);
    const fileScopeNotes = listSupersedesProjection(host, repoKey, lineRef);
    const refFolding = resolveSupersedesFolding(referencedByNotes, fileScopeNotes);
    const rankedRefNotes = [...refFolding.visibleNotes].sort((a, b) => {
      const ra = effectiveStatusRank(deriveEffectiveNoteStatus(a.trustState, a.verifyState, a.verifyReasons));
      const rb = effectiveStatusRank(deriveEffectiveNoteStatus(b.trustState, b.verifyState, b.verifyReasons));
      if (rb !== ra) return rb - ra;
      return compareAscii(a.noteId, b.noteId);
    });

    // depth=1 严禁调用 codeAnalysis；仅 depth>=2 时按需加载文件符号列表。
    const symbols: SymbolQueryResult | null =
      depth >= 2
        ? await host.getCodeAnalysis().querySymbols(
            realRoot,
            { path: filePath, limit: 30, freshnessMode: mode },
            signal,
          )
        : null;
    const symbolItems = symbols?.items ?? [];
    const symbolsLine =
      symbols !== null
        ? `- Symbols (${symbolItems.length}): ${symbolItems.slice(0, 12).map(s => s.name ?? s.expression ?? '').filter(Boolean).join(', ') || '(none)'}`
        : '- Symbols: _(skipped at depth=1; pass depth=2 to load)_';

    const ownerSummary =
      ownership.status === 'owner'
        ? `${ownership.owner.id} (via ${ownership.prefix})`
        : ownership.status === 'tie'
          ? `ambiguous (${ownership.owners.map(o => o.id).join(', ')})`
          : 'ungrouped';

    const lines = [
      `## File \`${filePath}\``,
      `- Module owner: ${ownerSummary}`,
      symbolsLine,
      `- Matching notes: ${notes.hits.length}`,
      `- Referenced by notes (basis/anchor): ${referencedByNotes.length}`,
    ];
    if (rankedRefNotes.length > 0) {
      lines.push('', '### Reverse-Referenced Notes');
      for (const n of rankedRefNotes.slice(0, 12)) {
        const badge = formatEffectiveStatusBadge(n.trustState, n.verifyState, n.verifyReason, n.verifyReasons);
        lines.push(
          `- \`note:${n.noteId}\` [${badge}] (${n.kind}) **${n.topic}**`,
          `  - 锚点: \`${n.anchorStr}\` · 结论: ${n.conclusion}`,
        );
      }
      if (rankedRefNotes.length > 12) {
        lines.push(`- _(+${rankedRefNotes.length - 12} more)_`);
      }
    }
    if (notes.hits.length > 0) {
      lines.push('', '### Matching Notes');
      for (const h of notes.hits.slice(0, 6)) {
        const badge = h.effectiveStatus ?? h.trustState ?? 'observed';
        lines.push(
          `- \`note:${h.id}\` [${badge}] **${h.title}**`,
          `  - ${h.subtitle}${h.snippet ? ` — ${h.snippet}` : ''}`,
        );
      }
      if (notes.hits.length > 6) {
        lines.push(`- _(+${notes.hits.length - 6} more)_`);
      }
    }
    const bounded = truncateMarkdown(lines.join('\n'));
    const referencedCards = rankedRefNotes.slice(0, 36).map(toRoutingCard);
    return finalizeLookResult({
      status: 'ready',
      target,
      resolvedKind: 'file',
      ...(opts.view ? { view: opts.view } : {}),
      data: {
        path: filePath,
        ownership:
          ownership.status === 'owner'
            ? { status: 'owner', moduleId: ownership.owner.id, prefix: ownership.prefix }
            : ownership.status === 'tie'
              ? { status: 'tie', moduleIds: ownership.owners.map(o => o.id), prefix: ownership.prefix }
              : { status: 'none' },
        symbols: symbolItems,
        notes: notes.hits,
        totalReferencedByNotes: referencedByNotes.length,
        referencedByNotes: referencedCards,
      },
      summary: bounded.text,
      truncated: bounded.truncated,
    });
  }

