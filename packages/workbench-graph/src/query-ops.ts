/** `@dsh-workbench/workbench-graph` FTS5 检索与只读图导航查询。 */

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
  anchorMatchesModuleId, buildNoteMeta, classifyFsReadError, compareAscii, computeBasisHashes, escapeSqlLike, extractTextSnippet,
  extractVerifyReasons, finalizeLookResult, formatFreshnessBadge, ftsTrigramPhrase, hasDecodeError, isPathDeletable,
  matchPositionMetrics, moduleGroupingForPath, noteBucketFromRelPath, parseMetaJson, projectVerifyState, readGitHeadOid,
  repoKeyFor, resolveContainment, sanitizeModuleId, slugify, toRoutingCard, truncateMarkdown, truncateUtf8,
  validateSafeRelativeSegment, writeFileAtomicUnderRoot,
} = helpers;


  /**
   * Search tracked `.workbench/` notes (hybrid FTS5 trigram + short-term filter + BM25/snippet),
   * SQLite-cached modules, and knowledge files with unified ranking and exact `total` / `hasMore`.
   */
export async function runFind(
  host: GraphServiceHost,
    workspaceRoot: string,
    query: string,
    opts: { kind?: 'module' | 'file' | 'note' | 'all'; limit?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {},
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
    const fullPhraseLower = trimmed.toLowerCase();
    const rawTerms = trimmed.length > 0 ? trimmed.split(/\s+/).filter(Boolean) : [];
    const termsLower = [...new Set(rawTerms.map(t => t.toLowerCase()))];
    const longTerms = rawTerms.filter(t => Array.from(t).length >= 3);
    const shortTermsLower = termsLower.filter(t => Array.from(t).length < 3);

    type RankedHit = {
      hit: GraphFindHit;
      matchTier: number;
      fieldTier: number;
      intraScore: number;
      kindOrder: number;
      pathKey: string;
      idKey: string;
    };

    const ranked: RankedHit[] = [];

    if (trimmed.length > 0 && (kind === 'note' || kind === 'all')) {
      type NoteCandidateRow = {
        path: string;
        verify_state: VerifyState;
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
      if (longTerms.length > 0) {
        const matchExpr = longTerms.map(t => ftsTrigramPhrase(t)).join(' AND ');
        rows = host.store.db
          .prepare(
            `SELECT kf.path, kf.verify_state, f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                    bm25(workbench_notes_fts, 0.0, 0.0, 4.0, 6.0, 2.0, 1.0) AS raw_bm25,
                    snippet(workbench_notes_fts, 5, '', '', '…', 24) AS body_snippet,
                    snippet(workbench_notes_fts, -1, '', '', '…', 24) AS auto_snippet
             FROM workbench_knowledge_files kf
             JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'
               AND workbench_notes_fts MATCH ?`,
          )
          .all(repoKey, lineRef, matchExpr) as NoteCandidateRow[];
      } else {
        rows = host.store.db
          .prepare(
            `SELECT kf.path, kf.verify_state, f.note_id, f.anchor, f.topic, f.conclusion, f.body,
                    0.0 AS raw_bm25, '' AS body_snippet, '' AS auto_snippet
             FROM workbench_knowledge_files kf
             JOIN workbench_notes_fts f ON f.rowid = kf.doc_id
             WHERE kf.repo_key = ? AND kf.line_ref = ? AND kf.kind = 'note'`,
          )
          .all(repoKey, lineRef) as NoteCandidateRow[];
      }

      for (const row of rows) {
        const fieldsByTier = [
          { tier: 3, values: [row.topic] },
          { tier: 2, values: [row.anchor, row.conclusion] },
          { tier: 1, values: [row.body] },
        ] as const;

        if (shortTermsLower.length > 0) {
          const allValuesLower = fieldsByTier.flatMap(g => g.values.map(v => v.toLowerCase()));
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

        ranked.push({
          hit: {
            kind: 'note',
            id: row.note_id,
            title: row.topic,
            subtitle: `${row.anchor} — ${row.conclusion}`,
            snippet: chosenSnippet,
            path: row.path,
            verifyState: row.verify_state,
          },
          matchTier: metrics.matchTier,
          fieldTier: metrics.fieldTier,
          intraScore,
          kindOrder: 0,
          pathKey: row.path,
          idKey: row.note_id,
        });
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
      if (b.intraScore !== a.intraScore) return b.intraScore - a.intraScore;
      if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
      if (a.pathKey !== b.pathKey) return a.pathKey < b.pathKey ? -1 : 1;
      return a.idKey < b.idKey ? -1 : a.idKey > b.idKey ? 1 : 0;
    });

    const total = ranked.length;
    const hasMore = total > limit;
    const bounded = ranked.slice(0, limit).map(entry => entry.hit);
    return {
      query,
      kind,
      total,
      hasMore,
      hits: bounded,
    };
  }

  /**
   * Inspect a knowledge target: `architecture` / `overview`, `module:<id>`, `note:<id>`, or a file path.
   */
export async function runLook(
  host: GraphServiceHost,
    workspaceRoot: string,
    target: string,
    opts: { depth?: number; lineRef?: string; freshnessMode?: FreshnessMode } = {},
    signal?: AbortSignal,
  ): Promise<GraphLookResult> {
    const realRoot = await realpath(resolve(workspaceRoot));
    const repoKey = repoKeyFor(realRoot);
    const lineRef = opts.lineRef ?? host.defaultLineRef;
    const mode: FreshnessMode = opts.freshnessMode ?? host.defaultFreshnessMode;
    await host.scheduler.ensureFresh(realRoot, repoKey, lineRef, mode, host.runReconcileBound, signal);
    const trimmed = target.trim();
    const depth = Math.max(1, Math.min(opts.depth ?? 1, 3));

    if (trimmed.startsWith('note:')) {
      const noteId = trimmed.slice('note:'.length).trim();
      const indexedRows = host.store.db
        .prepare(
          `SELECT path, verify_state, verify_reason, meta_json
           FROM workbench_knowledge_files
           WHERE repo_key = ? AND line_ref = ? AND kind = 'note' AND entity_id = ?
           ORDER BY path ASC`,
        )
        .all(repoKey, lineRef, noteId) as Array<{
          path: string;
          verify_state: VerifyState;
          verify_reason: VerifyReason;
          meta_json: string;
        }>;

      const formatNoteLookText = async (
        decoded: NoteFileV1,
        verifyState: VerifyState,
        verifyReason: VerifyReason,
        storedHashes: Record<string, string>,
      ): Promise<{
        text: string;
        effectiveFreshness: string;
        basisStatus: Record<string, 'ok' | 'changed' | 'missing' | 'unbaselined' | 'error'>;
      }> => {
        const effectiveHashes =
          Object.keys(storedHashes).length > 0 ? storedHashes : (decoded.basisHashes ?? {});
        const liveBasis = await computeBasisHashes(realRoot, decoded.basisFiles);
        const missingSet = new Set(liveBasis.missing);
        const errorMap = new Map(liveBasis.errors.map(e => [e.path, e.reason]));
        const basisStatus: Record<string, 'ok' | 'changed' | 'missing' | 'unbaselined' | 'error'> = {};
        let hasMissing = false;
        let hasChanged = false;
        let hasUnbaselined = false;
        let hasError = false;

        for (const bp of decoded.basisFiles) {
          if (missingSet.has(bp)) {
            basisStatus[bp] = 'missing';
            hasMissing = true;
          } else if (errorMap.has(bp)) {
            basisStatus[bp] = 'error';
            hasError = true;
          } else if (typeof effectiveHashes[bp] !== 'string') {
            basisStatus[bp] = 'unbaselined';
            hasUnbaselined = true;
          } else if (liveBasis.hashes[bp] !== undefined && liveBasis.hashes[bp] !== effectiveHashes[bp]) {
            basisStatus[bp] = 'changed';
            hasChanged = true;
          } else {
            basisStatus[bp] = 'ok';
          }
        }

        // 实时检测到的缺依据/漂移/访问异常优先于历史 verified 标签，防止同卡出现互相矛盾的结论。
        let effectiveFreshness: string;
        if (hasMissing) {
          effectiveFreshness = 'stale:basis_missing';
        } else if (hasChanged) {
          effectiveFreshness = 'stale:basis_changed';
        } else if (hasError) {
          effectiveFreshness = 'stale:basis_access_error';
        } else if (hasUnbaselined) {
          effectiveFreshness = 'stale:basis_unbaselined';
        } else {
          effectiveFreshness = formatFreshnessBadge(decoded.trustState, verifyState, verifyReason);
        }

        const extraStr =
          decoded.extraAnchors.length > 0
            ? decoded.extraAnchors.map(formatAnchorString).join(', ')
            : '(none)';
        const basisStr =
          decoded.basisFiles.length > 0
            ? decoded.basisFiles.map(bp => `${bp} [${basisStatus[bp]}]`).join(', ')
            : '(none)';
        const headerLines = [
          `# Note: ${decoded.topic}`,
          `- ID: ${decoded.id}`,
          `- Anchor: ${formatAnchorString(decoded.anchor)}`,
          `- Extra Anchors: ${extraStr}`,
          `- Kind: ${decoded.kind}`,
          `- Freshness: ${effectiveFreshness}`,
          ...(decoded.updatedBy || decoded.updatedAt
            ? [`- Updated: ${decoded.updatedBy ?? 'unknown'} @ ${decoded.updatedAt ?? 'unknown'}`]
            : []),
          ...(decoded.supersedes ? [`- Supersedes: note:${decoded.supersedes}`] : []),
          `- Basis Paths: ${basisStr}`,
          `- Conclusion: ${decoded.conclusion}`,
          '',
          decoded.body,
        ];
        return { text: headerLines.join('\n'), effectiveFreshness, basisStatus };
      };

      if (indexedRows.length > 0) {
        const boundary = await PathBoundary.create(realRoot, {
          deniedPrefixes: KNOWLEDGE_DENIED_PREFIXES,
          maxFileBytes: MAX_KNOWLEDGE_FILE_BYTES,
        });
        for (const row of indexedRows) {
          try {
            const buf = await boundary.readRaw(row.path, MAX_KNOWLEDGE_FILE_BYTES);
            const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            const decoded = decodeNoteFile(row.path, bytes);
            if (typeof decoded !== 'string') {
              const rowMeta = parseMetaJson(row.meta_json);
              const rawHashes = rowMeta['basisHashes'];
              const storedHashes =
                rawHashes && typeof rawHashes === 'object' && !Array.isArray(rawHashes)
                  ? (rawHashes as Record<string, string>)
                  : {};
              const rendered = await formatNoteLookText(
                decoded,
                row.verify_state,
                row.verify_reason,
                storedHashes,
              );
              const bounded = truncateMarkdown(rendered.text);
              return finalizeLookResult({
                status: 'ready',
                target,
                resolvedKind: 'note',
                data: {
                  path: row.path,
                  note: decoded,
                  verifyState: row.verify_state,
                  verifyReason: row.verify_reason,
                  effectiveFreshness: rendered.effectiveFreshness,
                  basisStatus: rendered.basisStatus,
                },
                summary: bounded.text,
                truncated: bounded.truncated,
              });
            }
          } catch {
            // Try next matching candidate or return not_found below.
          }
        }
        return finalizeLookResult({
          status: 'not_found',
          target,
          resolvedKind: 'note',
          data: {},
          summary: `Note not found: ${noteId}`,
          truncated: false,
        });
      }

      const hasAnyIndexedNote = host.store.db
        .prepare("SELECT 1 FROM workbench_knowledge_files WHERE repo_key = ? AND line_ref = ? AND kind = 'note' LIMIT 1")
        .get(repoKey, lineRef);

      if (!hasAnyIndexedNote) {
        const scanResult = await host.scanKnowledgeFiles(realRoot, { includeNotes: true }, signal);
        for (const file of scanResult.files) {
          if (file.kind !== 'note') continue;
          const decoded = decodeNoteFile(file.relPath, file.bytes);
          if (typeof decoded !== 'string' && decoded.id === noteId) {
            const rendered = await formatNoteLookText(decoded, null, null, decoded.basisHashes ?? {});
            const bounded = truncateMarkdown(rendered.text);
            return finalizeLookResult({
              status: 'ready',
              target,
              resolvedKind: 'note',
              data: {
                path: file.relPath,
                note: decoded,
                effectiveFreshness: rendered.effectiveFreshness,
                basisStatus: rendered.basisStatus,
              },
              summary: bounded.text,
              truncated: bounded.truncated,
            });
          }
        }
      }

      return finalizeLookResult({
        status: 'not_found',
        target,
        resolvedKind: 'note',
        data: {},
        summary: `Note not found: ${noteId}`,
        truncated: false,
      });
    }

    const catalog = await host.loadArchitecture(realRoot, signal);
    const staleRows = host.listStaleRows(repoKey, lineRef);

    if (trimmed === '' || trimmed === 'architecture' || trimmed === 'overview' || trimmed === '.') {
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
          data: {},
          summary: `Module not found: ${explicitModuleId}`,
          truncated: false,
        });
      }
      const relatedNotes = await host.find(realRoot, `module:${matchedModule.id}`, { kind: 'note', limit: 20, lineRef });
      const allIndexedNotes = host.listIndexedNotes(repoKey, lineRef);
      const linkedNotes = allIndexedNotes.filter(
        note =>
          anchorMatchesModuleId(note.anchorStr, matchedModule.id)
          || note.extraAnchors.some(extra => anchorMatchesModuleId(extra, matchedModule.id)),
      );

      const lines = [
        `## Module \`${matchedModule.id}\` (${matchedModule.name})`,
        `- Responsibility: ${matchedModule.responsibility}`,
        `- Paths: ${matchedModule.paths.join(', ') || '(none)'}`,
        `- DependsOn: ${matchedModule.dependsOn.map(d => `${d.to} (${d.reason})`).join('; ') || '(none)'}`,
        `- Interfaces: ${matchedModule.interfaces.map(i => `${i.id}: ${i.paths.join(', ')}`).join('; ') || '(none)'}`,
        `- Linked notes: ${linkedNotes.length}`,
      ];

      // 按三跳渐进路由卡形式分组渲染决策/老文档指针、动态调用链与一线笔记。
      const formatModuleNoteCard = (n: IndexedNoteSummary): string => {
        const viaExtra = !anchorMatchesModuleId(n.anchorStr, matchedModule.id) ? ' via extra_anchor' : '';
        const nextHops = [n.anchorStr, ...n.extraAnchors].filter(a => !anchorMatchesModuleId(a, matchedModule.id));
        const basisPart = n.basisFiles.length > 0 ? ` | basis: ${n.basisFiles.join(', ')}` : '';
        const nextPart = nextHops.length > 0 ? ` | next: ${nextHops.join(', ')}` : '';
        const badge = formatFreshnessBadge(n.trustState, n.verifyState, n.verifyReason);
        return `- \`note:${n.noteId}\` [${n.kind}${viaExtra}] ${n.topic}: ${n.conclusion}${basisPart}${nextPart} (${badge})`;
      };

      const decisions = linkedNotes.filter(n => n.kind === 'decision' || n.kind === 'tradeoff' || n.kind === 'preference');
      const flows = linkedNotes.filter(n => n.kind === 'flow' || n.kind === 'link');
      const others = linkedNotes.filter(
        n => n.kind !== 'decision' && n.kind !== 'tradeoff' && n.kind !== 'preference' && n.kind !== 'flow' && n.kind !== 'link',
      );
      if (decisions.length > 0) {
        lines.push('', '### Decisions & External Docs', ...decisions.slice(0, 12).map(formatModuleNoteCard));
      }
      if (flows.length > 0) {
        lines.push('', '### Dynamic Flows & Links', ...flows.slice(0, 12).map(formatModuleNoteCard));
      }
      if (others.length > 0) {
        lines.push('', '### Notes & Pitfalls', ...others.slice(0, 12).map(formatModuleNoteCard));
      }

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
      const bounded = truncateMarkdown(lines.join('\n'));
      const linkedCards = linkedNotes.slice(0, 36).map(toRoutingCard);
      return finalizeLookResult({
        status: 'ready',
        target,
        resolvedKind: 'module',
        data: {
          module: matchedModule,
          notes: relatedNotes.hits,
          totalLinkedNotes: linkedNotes.length,
          linkedNotes: linkedCards,
          ...(observed ? { observed } : {}),
        },
        summary: bounded.text,
        truncated: bounded.truncated,
      });
    }

    const filePath = trimmed.startsWith('file:') ? trimmed.slice('file:'.length).trim() : trimmed;
    if (!isSafeCatalogPath(filePath)) {
      return finalizeLookResult({
        status: 'invalid',
        target,
        resolvedKind: 'file',
        data: {},
        summary: `Invalid file path target: ${filePath}`,
        truncated: false,
      });
    }

    const ownership = pathOwnershipOf(
      filePath,
      catalog.modules.map(m => ({ value: m, paths: m.paths })),
    );
    const notes = await host.find(realRoot, filePath, { kind: 'note', limit: 10, lineRef });
    const fileAnchor = `file:${filePath}`;
    const referencedByNotes = host.listIndexedNotes(repoKey, lineRef).filter(
      note =>
        note.basisFiles.includes(filePath)
        || note.anchorStr === fileAnchor
        || note.extraAnchors.includes(fileAnchor),
    );
    const symbols = await host.getCodeAnalysis().querySymbols(
      realRoot,
      { path: filePath, limit: 30, freshnessMode: mode },
      signal,
    );

    const ownerSummary =
      ownership.status === 'owner'
        ? `${ownership.owner.id} (via ${ownership.prefix})`
        : ownership.status === 'tie'
          ? `ambiguous (${ownership.owners.map(o => o.id).join(', ')})`
          : 'ungrouped';

    const lines = [
      `## File \`${filePath}\``,
      `- Module owner: ${ownerSummary}`,
      `- Symbols (${symbols.items.length}): ${symbols.items.slice(0, 12).map(s => s.name ?? s.expression ?? '').filter(Boolean).join(', ') || '(none)'}`,
      `- Matching notes: ${notes.hits.length}`,
      `- Referenced by notes (basis/anchor): ${referencedByNotes.length}`,
    ];
    if (referencedByNotes.length > 0) {
      lines.push('', '### Reverse-Referenced Notes');
      for (const n of referencedByNotes.slice(0, 12)) {
        const badge = formatFreshnessBadge(n.trustState, n.verifyState, n.verifyReason);
        lines.push(`- \`note:${n.noteId}\` [${n.kind}] @ ${n.anchorStr}: ${n.conclusion} (${badge})`);
      }
    }
    const bounded = truncateMarkdown(lines.join('\n'));
    const referencedCards = referencedByNotes.slice(0, 36).map(toRoutingCard);
    return finalizeLookResult({
      status: 'ready',
      target,
      resolvedKind: 'file',
      data: {
        path: filePath,
        ownership:
          ownership.status === 'owner'
            ? { status: 'owner', moduleId: ownership.owner.id, prefix: ownership.prefix }
            : ownership.status === 'tie'
              ? { status: 'tie', moduleIds: ownership.owners.map(o => o.id), prefix: ownership.prefix }
              : { status: 'none' },
        symbols: symbols.items,
        notes: notes.hits,
        totalReferencedByNotes: referencedByNotes.length,
        referencedByNotes: referencedCards,
      },
      summary: bounded.text,
      truncated: bounded.truncated,
    });
  }

