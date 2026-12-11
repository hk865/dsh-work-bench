/**
 * `@dsh-workbench/workbench-ui` Architecture / Knowledge / Workspaces 路由处理器。
 */
import type { CoreScope } from '../contracts/host-http.js';
import {
  buildArchitectureFindResult,
  buildArchitectureWorkScope,
  projectCatalogToAdopted,
  projectFileGraphToObserved,
  projectSemanticFlowToDto,
  projectSemanticLinkToDto,
  projectSemanticLinkVerification,
  readWorktreeOverlaySnapshot,
} from './project-architecture.js';
import type { AdapterRouteContext } from './route-context.js';
import {
  asRec,
  asStr,
  makeGoalRef,
  okCommitted,
  okReady,
  reject,
  type AdapterResponse,
  type WorkspaceRegistration,
} from './shared.js';
import { collectKnowledgeGitStatus, execGit } from './workspace-io.js';

export async function handleArchitectureRoute(
  ctx: AdapterRouteContext,
  scope: CoreScope,
  ws: WorkspaceRegistration,
  route: string,
  input: Record<string, unknown>,
  _meta: Record<string, unknown> = {},
): Promise<AdapterResponse | null> {
  switch (route) {
      // Architecture & Knowledge
      // -------------------------------------------------------------------
      case 'architecture/read': {
        const loaded = await ctx.loadCatalogSafe(ws);
        if (!loaded) {
          return reject(404, 'not_found', '当前工作区未启用知识库图谱');
        }
        const projected = projectCatalogToAdopted(scope.projectId, loaded);
        if (!projected) {
          return reject(404, 'not_found', '当前工作区尚未建立 .workbench/architecture.json');
        }
        return okReady(projected);
      }

      case 'architecture/observation-state': {
        const cachedGraph = await ctx.getOrCaptureFileGraph(ws);
        const loaded = await ctx.loadCatalogSafe(ws);
        const projected = projectFileGraphToObserved(scope, cachedGraph, loaded);
        if (!projected) {
          return reject(404, 'not_found', '尚未采集文件依赖观测图');
        }
        return okReady(projected.observation);
      }

      case 'architecture/query': {
        const cachedGraph = await ctx.getOrCaptureFileGraph(ws);
        const loaded = await ctx.loadCatalogSafe(ws);
        const projected = projectFileGraphToObserved(scope, cachedGraph, loaded);
        if (!projected) {
          return okReady({ nodes: [], edges: [], unresolved: [], nextCursor: null });
        }
        return okReady(projected.observed);
      }

      case 'architecture/find': {
        const needle = asStr(input.needle);
        const loaded = await ctx.loadCatalogSafe(ws);
        const cachedGraph = await ctx.getOrCaptureFileGraph(ws);
        return okReady(buildArchitectureFindResult(scope, needle, loaded, cachedGraph));
      }

      case 'architecture/work-scope': {
        const epics = ctx.listEpicsForWorkspace(ws);
        const loaded = await ctx.loadCatalogSafe(ws);
        const overlaySnapshot = await readWorktreeOverlaySnapshot(ctx.workbenchGraph, ws.root);
        return okReady(
          buildArchitectureWorkScope(scope, epics, loaded, {
            overlays: overlaySnapshot.overlays,
            collisions: overlaySnapshot.collisions,
            overlayAvailability: overlaySnapshot.availability,
          }),
        );
      }

      case 'architecture/overlays': {
        // 只读查询当前工作区的活跃 Worktree Overlays 与碰撞检测报告；底层能力缺失时诚实返回 unavailable。
        const epicId = asStr(input.epicId) || asStr(input.goalId) || asStr(asRec(input.goalRef).goalId) || undefined;
        const overlaySnapshot = await readWorktreeOverlaySnapshot(
          ctx.workbenchGraph,
          ws.root,
          epicId ? { epicId } : undefined,
        );
        return okReady({
          availability: overlaySnapshot.availability,
          overlays: overlaySnapshot.overlays,
          collisions: overlaySnapshot.collisions,
          detectedAt: overlaySnapshot.detectedAt,
        });
      }

      case 'architecture/change-scope': {
        const gid = asStr(asRec(input.goalRef).goalId);
        const { epic } = ctx.getEpicAndGates(ws, gid);
        const loaded = await ctx.loadCatalogSafe(ws);
        const pathSet = new Set<string>();
        for (const node of epic?.nodes ?? []) {
          for (const p of node.claimPaths ?? []) {
            if (p) pathSet.add(p);
          }
        }
        const modCounts = new Map<string, number>();
        const files = [...pathSet].map((p) => {
          const matchedMod = loaded?.modules.find((m) =>
            m.paths.some((mp) => p === mp.replace(/\/+$/, '') || p.startsWith(`${mp.replace(/\/+$/, '')}/`)),
          )?.id;
          if (matchedMod) {
            modCounts.set(matchedMod, (modCounts.get(matchedMod) ?? 0) + 1);
          }
          return {
            path: p,
            moduleRef: matchedMod ? { projectId: scope.projectId, moduleId: matchedMod } : null,
            interfaceId: null,
            certainty: 'definite' as const,
          };
        });
        const modules = [...modCounts.entries()].map(([moduleId, changed]) => ({
          moduleRef: { projectId: scope.projectId, moduleId },
          changed,
          possible: 0,
        }));
        return okReady({
          goalRef: makeGoalRef(scope.projectId, gid),
          files,
          modules,
          counts: { files: files.length, changed: files.length, possible: 0 },
          complete: true,
          sourceCursor: null,
        });
      }

      case 'architecture/proposal-batch-files': {
        const paths = new Set<string>();
        const epicId = asStr(input.epicId) || asStr(asRec(input.batchRef).epicId) || asStr(asRec(input.goalRef).goalId);
        const epics = epicId ? [ctx.getEpicAndGates(ws, epicId).epic].filter(epic => epic !== null)
          : input.batchRef === undefined && ctx.rolesEpic?.dispatcher ? ctx.listEpicsForWorkspace(ws) : [];
        if (epicId && !epics.length) return reject(404, 'not_found', '目标不在当前工作区');
        for (const epic of epics) {
          for (const { batch } of ctx.rolesEpic?.dispatcher?.listScribeBatches?.(epic.id) ?? []) {
            for (const value of [...(batch.suspectNotes ?? []), ...(batch.observedDrafts ?? []), ...(batch.symbolSignatureDeltas ?? [])]) {
              const item = asRec(value);
              for (const file of [item.path, item.filePath, ...(Array.isArray(item.changedPaths) ? item.changedPaths : []),
                ...(Array.isArray(item.basisPaths) ? item.basisPaths : [])]) {
                if (typeof file === 'string' && file) paths.add(file);
              }
            }
          }
        }
        if (!paths.size) {
          const report = await ctx.lintSafe(ws);
          if (!report) return reject(503, 'unavailable', '无法读取批整理文件清单');
          for (const note of report.p1Drift.changedBasisNotes ?? []) {
            for (const file of note.changedPaths) paths.add(file);
          }
          for (const note of report.p1Drift.unbaselinedBasisNotes ?? []) {
            for (const file of note.basisPaths) paths.add(file);
          }
        }
        return okReady({ files: [...paths].sort().map(path => ({
          workspaceId: ws.workspaceId, path, moduleId: null, action: 'modify', source: null, willRevert: false,
        })) });
      }

      case 'architecture/semantic-flows': {
        if (!ctx.workbenchGraph) return okReady({ items: [], next: null, catalogRevision: 1 });
        const flowsRes = await ctx.workbenchGraph.listSemanticFlows(ws.root);
        return okReady({
          items: flowsRes.items.map(projectSemanticFlowToDto),
          next: null,
          catalogRevision: flowsRes.catalogRevision,
        });
      }

      case 'architecture/semantic-links': {
        if (!ctx.workbenchGraph) return okReady({ items: [], next: null, catalogRevision: 1 });
        const linksRes = await ctx.workbenchGraph.listSemanticLinks(ws.root);
        return okReady({
          items: linksRes.items.map(projectSemanticLinkToDto),
          next: null,
          catalogRevision: linksRes.catalogRevision,
        });
      }

      case 'architecture/semantic-links/check': {
        if (!ctx.workbenchGraph) return okReady({ items: [] });
        const rawItems = Array.isArray(input.items) ? input.items : [];
        const requests = rawItems
          .map((entry) => {
            const rec = asRec(entry);
            const noteId = asStr(rec.noteId);
            const version = typeof rec.version === 'number' ? rec.version : undefined;
            return noteId ? { noteId, version } : null;
          })
          .filter((x): x is { noteId: string; version: number | undefined } => x !== null);
        const results = await ctx.workbenchGraph.checkSemanticLinks(ws.root, requests);
        ctx.emitChange(scope.projectId, ['architecture']);
        return okReady({
          items: results.map((r) => ({
            noteId: r.noteId,
            version: r.version,
            verification:
              r.verification.status === 'broken' && r.verification.reason?.startsWith('未找到语义联系笔记')
                ? null
                : projectSemanticLinkVerification(r.verification),
          })),
        });
      }

      case 'notes/list': {
        if (!ctx.workbenchGraph) return okReady({ items: [] });
        const anchor = asRec(input.anchor);
        const target =
          asStr(anchor.kind) === 'module'
            ? `module:${asStr(anchor.moduleId)}`
            : asStr(anchor.kind) === 'file'
              ? asStr(anchor.path)
              : 'architecture';
        try {
          const found = await ctx.workbenchGraph.find(ws.root, target === 'architecture' ? '' : asStr(anchor.moduleId) || asStr(anchor.path), {
            kind: 'note',
            limit: 10,
          });
          const items = [];
          for (const h of found.hits) {
            const decoded = await ctx.readDecodedNoteSafe(ws.root, h.path);
            const conclusion = decoded?.conclusion || h.snippet || h.subtitle || '无摘要';
            const detailText = decoded?.body?.trim() ? decoded.body.trim().slice(0, 800) : conclusion;
            items.push({
              noteId: h.id,
              label: `${h.title}${h.verifyState ? ` · ${h.verifyState}` : ''}`,
              sections: {
                status: h.verifyState ?? 'verified',
                conclusion,
                detail: detailText,
              },
            });
          }
          return okReady({ items });
        } catch {
          return okReady({ items: [] });
        }
      }

      case 'knowledge/status': {
        const status = await collectKnowledgeGitStatus(ws.root, ws.knowledgeLocalOnly);
        return okReady(status);
      }

      case 'knowledge/problems': {
        const report = await ctx.lintSafe(ws);
        if (!report) return okReady({ problems: [] });
        const problems: Array<Record<string, unknown>> = [];
        let itemNo = 1;
        for (const cb of report.p1Drift.changedBasisNotes) {
          problems.push({
            itemNo: itemNo++,
            kind: 'other',
            files: [{ path: cb.path, source: 'committed' }],
            moduleIds: [],
            reason: `笔记「${cb.noteId}」所依据的文件已改动：${cb.changedPaths.join(', ')}`,
          });
        }
        return okReady({ problems });
      }

      case 'knowledge/recovery-items': {
        const report = await ctx.lintSafe(ws);
        if (!report) return reject(503, 'unavailable', '无法读取知识库体检结果');
        const issues = [...(report.p0Broken.decodeErrors ?? []), ...(report.p0Broken.brokenAnchors ?? [])];
        return okReady({ items: issues.map((issue, index) => ({ ...issue, itemNo: index + 1, kind: 'unreadable' })) });
      }

      case 'knowledge/recover': {
        const graph = ctx.workbenchGraph;
        if (!graph) return reject(503, 'unavailable', '知识库服务不可用');
        try {
          const report = await graph.reconcile(ws.root, { trigger: 'manual' });
          ctx.emitChange(scope.projectId, ['architecture']);
          return okCommitted(report);
        } catch (error) {
          return reject(500, 'reconcile_failed', error instanceof Error ? error.message : '知识库对账失败');
        }
      }

      case 'knowledge/commit': {
        const msg = asStr(input.message).trim() || 'chore(workbench): commit .workbench knowledge updates';
        await execGit(ws.root, ['add', '--', '.workbench']);
        const res = await execGit(ws.root, ['commit', '-m', msg]);
        const head = (await execGit(ws.root, ['rev-parse', 'HEAD'])).stdout.trim();
        const branch = (await execGit(ws.root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
        if (!res.ok && !res.stdout.includes('nothing to commit')) {
          return reject(409, 'git_error', res.stderr || '提交知识目录失败');
        }
        ctx.emitChange(scope.projectId, ['architecture']);
        return okReady({ commit: head || 'HEAD', branch: branch || 'main', files: 1 });
      }

      case 'workspaces/exploration/deepen': {
        if (ctx.workbenchGraph) {
          const nestedInput = asRec(input.input);
          const modObj = asRec(nestedInput.module);
          const moduleId = asStr(modObj.moduleId) || asStr(input.moduleId) || undefined;
          await ctx.workbenchGraph.deepenArchitecture(ws.root, {
            ...(moduleId ? { moduleId } : {}),
          });
          ctx.fileGraphCache.delete(ws.root);
          await ctx.getOrCaptureFileGraph(ws);
          ctx.emitChange(scope.projectId, ['architecture']);
        }
        return okCommitted({ explored: true, deepened: true });
      }

      case 'workspaces/exploration/continue': {
        if (ctx.workbenchGraph) {
          await ctx.workbenchGraph.bootstrapArchitecture(ws.root, {});
          ctx.fileGraphCache.delete(ws.root);
          await ctx.getOrCaptureFileGraph(ws);
          ctx.emitChange(scope.projectId, ['architecture']);
        }
        return okCommitted({ explored: true });
      }

      case 'workspaces/exploration/stop':
        return okCommitted({ stopped: true });

      case 'workspaces/registration':
        return okReady({
          workspace: {
            ref: { aggregateType: 'Workspace', projectId: ws.projectId, workspaceId: ws.workspaceId },
            revision: ws.revision,
            name: ws.name,
          },
        });

      // -------------------------------------------------------------------
    default:
      return null;
  }
}
