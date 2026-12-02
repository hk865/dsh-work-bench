import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CodeAnalysisService, CodeLanguage, SymbolOperation } from '@dsh-workbench/code-analysis';
import type { QualityGateService } from '@dsh-workbench/quality-gate';
import type { CreateEpicInput, EpicNodeStatus, RolesEpicService } from '@dsh-workbench/roles-epic';
import type { NoteKindV1, WorkbenchGraphService } from '@dsh-workbench/workbench-graph';
import { NOTE_KINDS } from '@dsh-workbench/workbench-graph';
import {
  checkWorkbenchRequestSecurity,
  readJsonBody,
  resolveStaticAssetPath,
  sendJson,
  type RequestSecurityOptions,
} from './security.js';
import type { WorkbenchEventBus } from './sse.js';

export interface WorkbenchHttpDependencies {
  routePrefix?: string;
  resolveWorkspaceRoot: () => string;
  getCodeAnalysis: () => CodeAnalysisService | undefined;
  getWorkbenchGraph: () => WorkbenchGraphService | undefined;
  getRolesEpic: () => RolesEpicService | undefined;
  getQualityGate: () => QualityGateService | undefined;
  eventBus: WorkbenchEventBus;
  clientDir?: string;
  security?: RequestSecurityOptions;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function defaultClientDistDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const prod = resolve(here, 'client');
  if (existsSync(resolve(prod, 'index.html'))) return prod;
  const fromSrc = resolve(here, '../dist/client');
  if (existsSync(resolve(fromSrc, 'index.html'))) return fromSrc;
  return prod;
}

function listRecentGateRuns(graph: WorkbenchGraphService | undefined, gate: QualityGateService | undefined, ticketId?: string) {
  if (ticketId && gate) {
    return gate.listGateRuns(ticketId);
  }
  const store = graph?.getSqlStore();
  if (!store) return [];
  const rows = store.db
    .prepare(
      `SELECT id, ticket_id, pr_number, attempt, verdict, k3_effects, reviewer_session_id, evidence_json, created_at
       FROM workbench_gate_runs
       ORDER BY created_at DESC
       LIMIT 30`,
    )
    .all() as Array<{
      id: string;
      ticket_id: string;
      pr_number: number | null;
      attempt: number;
      verdict: string;
      k3_effects: string;
      reviewer_session_id: string | null;
      evidence_json: string;
      created_at: string;
    }>;
  return rows.map(row => {
    let evidence: Record<string, unknown> = {};
    try {
      evidence = JSON.parse(row.evidence_json) as Record<string, unknown>;
    } catch {
      evidence = {};
    }
    return {
      id: row.id,
      ticketId: row.ticket_id,
      prNumber: row.pr_number,
      attempt: row.attempt,
      verdict: row.verdict,
      k3Effects: row.k3_effects,
      reviewerSessionId: row.reviewer_session_id,
      evidence,
      createdAt: row.created_at,
    };
  });
}

function listTrackedKnowledgeSummary(graph: WorkbenchGraphService | undefined) {
  const store = graph?.getSqlStore();
  if (!store) return { staleFiles: [], totalFiles: 0, noteCount: 0 };
  const totalRow = store.db.prepare('SELECT COUNT(*) AS cnt FROM workbench_knowledge_files').get() as { cnt: number };
  const noteRow = store.db.prepare('SELECT COUNT(*) AS cnt FROM workbench_notes_fts').get() as { cnt: number };
  const staleRows = store.db
    .prepare(
      `SELECT path, kind, verify_reason, updated_at
       FROM workbench_knowledge_files
       WHERE verify_state = 'needs_verification'
       ORDER BY updated_at DESC
       LIMIT 25`,
    )
    .all() as Array<{ path: string; kind: string; verify_reason: string | null; updated_at: string }>;
  return {
    staleFiles: staleRows.map(r => ({
      path: r.path,
      kind: r.kind,
      verifyReason: r.verify_reason,
      updatedAt: r.updated_at,
    })),
    totalFiles: totalRow.cnt,
    noteCount: noteRow.cnt,
  };
}

/**
 * Create the `/workbench` prefix HTTP + SSE request handler backed by live M1–M3 services.
 */
export function createWorkbenchHttpHandler(
  deps: WorkbenchHttpDependencies,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const prefix = (deps.routePrefix ?? '/workbench').replace(/\/+$/, '') || '/workbench';
  const clientDir = deps.clientDir ?? defaultClientDistDir();

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const sec = checkWorkbenchRequestSecurity(req, deps.security);
    if (!sec.allowed) {
      sendJson(res, sec.statusCode, { error: sec.reason ?? 'forbidden' });
      return;
    }

    const reqUrl = new URL(req.url ?? prefix, 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    const subPath = pathname.slice(prefix.length) || '/';
    const method = (req.method ?? 'GET').toUpperCase();
    const root = deps.resolveWorkspaceRoot();

    try {
      // Static SPA & assets
      if (method === 'GET' && !subPath.startsWith('/api/') && subPath !== '/api') {
        const assetRel = subPath === '/' || subPath === '/index.html' ? 'index.html' : subPath;
        const resolved =
          (await resolveStaticAssetPath(clientDir, assetRel))
          ?? (await resolveStaticAssetPath(clientDir, 'index.html'));
        if (!resolved) {
          const fallbackHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>DSH Workbench</title></head><body style="background:#1F1F1F;color:#CCCCCC;font-family:system-ui,sans-serif;padding:24px;"><h1>DSH Workbench</h1><p>UI bundle not built yet; API active under <code>${prefix}/api/*</code>.</p></body></html>`;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(fallbackHtml);
          return;
        }
        const bytes = await readFile(resolved);
        const contentType = MIME_BY_EXT[extname(resolved)] ?? 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': resolved.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
        });
        res.end(bytes);
        return;
      }

      if (method === 'GET' && subPath === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          routePrefix: prefix,
          workspaceRoot: root,
          services: {
            codeAnalysis: Boolean(deps.getCodeAnalysis()),
            workbenchGraph: Boolean(deps.getWorkbenchGraph()),
            rolesEpic: Boolean(deps.getRolesEpic()),
            qualityGate: Boolean(deps.getQualityGate()),
          },
          sseClients: deps.eventBus.clientCount,
        });
        return;
      }

      if (method === 'GET' && subPath === '/api/events') {
        deps.eventBus.attach(req, res);
        return;
      }

      if (method === 'GET' && subPath === '/api/overview') {
        const graph = deps.getWorkbenchGraph();
        const roles = deps.getRolesEpic();
        const gate = deps.getQualityGate();
        const arch = graph ? await graph.loadArchitecture(root) : null;
        const tracked = listTrackedKnowledgeSummary(graph);
        const epics = roles ? roles.listEpics() : [];
        const gateRuns = listRecentGateRuns(graph, gate);
        const presets = roles
          ? roles.presets.map(p => ({
              id: p.id,
              name: p.name,
              title: p.name,
              order: p.order,
              toolCount: p.allowTools.length,
              hideKnowledgeDir: p.hideKnowledgeDir === true,
            }))
          : [];

        sendJson(res, 200, {
          workspaceRoot: root,
          architecture: arch
            ? {
                status: arch.status,
                modules: arch.modules,
                dependencies: arch.adopted?.dependencies ?? [],
                conflicts: arch.conflicts,
                issues: arch.issues,
              }
            : null,
          knowledge: tracked,
          epics,
          gateRuns,
          presets,
        });
        return;
      }

      if (method === 'GET' && subPath === '/api/architecture') {
        const graph = deps.getWorkbenchGraph();
        if (!graph) {
          sendJson(res, 503, { error: 'workbenchGraph service unavailable' });
          return;
        }
        const compare = reqUrl.searchParams.get('compare') === '1';
        const catalog = await graph.loadArchitecture(root);
        const diff = compare ? await graph.compareArchitecture(root, { persistSnapshot: false }) : null;
        sendJson(res, 200, { catalog, diff });
        return;
      }

      if (method === 'POST' && subPath === '/api/architecture/bootstrap') {
        const graph = deps.getWorkbenchGraph();
        if (!graph) {
          sendJson(res, 503, { error: 'workbenchGraph service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const maxModules = typeof body['maxModules'] === 'number' ? body['maxModules'] : undefined;
        const result = await graph.bootstrapArchitecture(root, maxModules ? { maxModules } : {});
        deps.eventBus.publish('architecture.updated', {
          modules: result.modules,
          dependencies: result.dependencies,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subPath === '/api/reconcile') {
        const graph = deps.getWorkbenchGraph();
        if (!graph) {
          sendJson(res, 503, { error: 'workbenchGraph service unavailable' });
          return;
        }
        const report = await graph.reconcile(root, { trigger: 'manual' });
        deps.eventBus.publish('knowledge.reconciled', {
          scanned: report.scanned,
          changed: report.changed,
          staleCount: report.staleCount,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && subPath === '/api/graph/look') {
        const graph = deps.getWorkbenchGraph();
        if (!graph) {
          sendJson(res, 503, { error: 'workbenchGraph service unavailable' });
          return;
        }
        const target = reqUrl.searchParams.get('target') ?? 'architecture';
        const depth = Number(reqUrl.searchParams.get('depth') ?? '1');
        const looked = await graph.look(root, target, {
          depth: Number.isFinite(depth) && depth >= 1 ? depth : 1,
        });
        sendJson(res, 200, looked);
        return;
      }

      if (method === 'GET' && subPath === '/api/graph/find') {
        const graph = deps.getWorkbenchGraph();
        if (!graph) {
          sendJson(res, 503, { error: 'workbenchGraph service unavailable' });
          return;
        }
        const query = reqUrl.searchParams.get('q') ?? '';
        const rawKind = reqUrl.searchParams.get('kind');
        const kind =
          rawKind === 'module' || rawKind === 'file' || rawKind === 'note' || rawKind === 'all' ? rawKind : 'all';
        const limitRaw = Number(reqUrl.searchParams.get('limit') ?? '20');
        const result = await graph.find(root, query, {
          kind,
          limit: Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 50) : 20,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subPath === '/api/notes') {
        const graph = deps.getWorkbenchGraph();
        if (!graph) {
          sendJson(res, 503, { error: 'workbenchGraph service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const rawKind = body['kind'];
        const kind: NoteKindV1 =
          typeof rawKind === 'string' && (NOTE_KINDS as readonly string[]).includes(rawKind)
            ? (rawKind as NoteKindV1)
            : 'understanding';
        const result = await graph.recordNote(root, {
          anchor: typeof body['anchor'] === 'string' ? body['anchor'] : '',
          kind,
          topic: typeof body['topic'] === 'string' ? body['topic'] : '',
          conclusion: typeof body['conclusion'] === 'string' ? body['conclusion'] : '',
          body: typeof body['body'] === 'string' ? body['body'] : '',
          basisPaths: Array.isArray(body['basisPaths'])
            ? body['basisPaths'].filter((p): p is string => typeof p === 'string')
            : [],
        });
        if (result.status === 'recorded') {
          deps.eventBus.publish('note.recorded', { noteId: result.noteId, path: result.path });
        }
        sendJson(res, result.status === 'recorded' ? 200 : 400, result);
        return;
      }

      if (method === 'GET' && subPath === '/api/diff') {
        const analysis = deps.getCodeAnalysis();
        if (!analysis) {
          sendJson(res, 503, { error: 'codeAnalysis service unavailable' });
          return;
        }
        const baseCommit = reqUrl.searchParams.get('baseCommit') ?? undefined;
        const includeDuplicates = reqUrl.searchParams.get('duplicates') !== '0';
        const diff = await analysis.analyzeWorkspaceDiff(root, {
          ...(baseCommit ? { baseCommit } : {}),
          includeDuplicates,
        });
        sendJson(res, 200, diff);
        return;
      }

      if (method === 'GET' && subPath === '/api/symbols') {
        const analysis = deps.getCodeAnalysis();
        if (!analysis) {
          sendJson(res, 503, { error: 'codeAnalysis service unavailable' });
          return;
        }
        const path = reqUrl.searchParams.get('path') ?? undefined;
        const prefixParam = reqUrl.searchParams.get('prefix') ?? undefined;
        const query = reqUrl.searchParams.get('q') ?? undefined;
        const rawLang = reqUrl.searchParams.get('language');
        const language =
          rawLang === 'typescript' || rawLang === 'python' || rawLang === 'cpp'
            ? (rawLang as CodeLanguage)
            : undefined;
        const rawOp = reqUrl.searchParams.get('operation');
        const operation: SymbolOperation =
          rawOp === 'symbols' || rawOp === 'definitions' || rawOp === 'references' || rawOp === 'imports' || rawOp === 'calls'
            ? rawOp
            : 'symbols';
        const result = await analysis.querySymbols(root, {
          ...(path ? { path } : {}),
          ...(prefixParam ? { prefix: prefixParam } : {}),
          ...(query ? { query } : {}),
          ...(language ? { language } : {}),
          operation,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && subPath === '/api/epics') {
        const roles = deps.getRolesEpic();
        if (!roles) {
          sendJson(res, 503, { error: 'rolesEpic service unavailable' });
          return;
        }
        const repoKey = reqUrl.searchParams.get('repoKey') ?? undefined;
        sendJson(res, 200, { epics: roles.listEpics(repoKey) });
        return;
      }

      if (method === 'POST' && subPath === '/api/epics') {
        const roles = deps.getRolesEpic();
        if (!roles) {
          sendJson(res, 503, { error: 'rolesEpic service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const input: CreateEpicInput = {
          repoKey: typeof body['repoKey'] === 'string' && body['repoKey'].length > 0 ? body['repoKey'] : 'local',
          title: typeof body['title'] === 'string' ? body['title'] : '',
          nodes: Array.isArray(body['nodes']) ? (body['nodes'] as CreateEpicInput['nodes']) : [],
          ...(Array.isArray(body['contracts']) ? { contracts: body['contracts'] as CreateEpicInput['contracts'] } : {}),
          ...(body['mode'] === 'plan_only' || body['mode'] === 'execute' ? { mode: body['mode'] } : {}),
        };
        const created = roles.createEpic(input);
        deps.eventBus.publish('epic.updated', { epicId: created.id, status: created.status });
        sendJson(res, 201, { epic: created });
        return;
      }

      const confirmMatch = /^\/api\/epics\/([^/]+)\/confirm$/.exec(subPath);
      if (method === 'POST' && confirmMatch?.[1]) {
        const roles = deps.getRolesEpic();
        if (!roles) {
          sendJson(res, 503, { error: 'rolesEpic service unavailable' });
          return;
        }
        const updated = roles.confirmEpic(decodeURIComponent(confirmMatch[1]));
        deps.eventBus.publish('epic.updated', { epicId: updated.id, status: updated.status });
        sendJson(res, 200, { epic: updated });
        return;
      }

      const nodeMatch = /^\/api\/epics\/([^/]+)\/nodes\/([^/]+)$/.exec(subPath);
      if (method === 'POST' && nodeMatch?.[1] && nodeMatch[2]) {
        const roles = deps.getRolesEpic();
        if (!roles) {
          sendJson(res, 503, { error: 'rolesEpic service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const status = body['status'];
        if (
          status !== 'pending'
          && status !== 'ready'
          && status !== 'active'
          && status !== 'done'
          && status !== 'failed'
          && status !== 'blocked'
        ) {
          sendJson(res, 400, { error: 'invalid epic node status' });
          return;
        }
        const ticketId = typeof body['ticketId'] === 'string' ? body['ticketId'] : undefined;
        const updated = roles.updateNodeStatus(
          decodeURIComponent(nodeMatch[1]),
          decodeURIComponent(nodeMatch[2]),
          status as EpicNodeStatus,
          ticketId,
        );
        deps.eventBus.publish('epic.updated', { epicId: updated.id, status: updated.status });
        sendJson(res, 200, { epic: updated });
        return;
      }

      if (method === 'POST' && subPath === '/api/ask') {
        const roles = deps.getRolesEpic();
        if (!roles) {
          sendJson(res, 503, { error: 'rolesEpic service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await roles.askReadOnly({
          sessionId: typeof body['sessionId'] === 'string' ? body['sessionId'] : '',
          question: typeof body['question'] === 'string' ? body['question'] : '',
          workspaceRoot: root,
          ...(typeof body['seq'] === 'number' ? { seq: body['seq'] } : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && subPath === '/api/intervene') {
        const roles = deps.getRolesEpic();
        if (!roles) {
          sendJson(res, 503, { error: 'rolesEpic service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await roles.interveneSafepoint({
          agentId: typeof body['agentId'] === 'string' ? body['agentId'] : '',
          instruction: typeof body['instruction'] === 'string' ? body['instruction'] : '',
          ...(typeof body['cancelActive'] === 'boolean' ? { cancelActive: body['cancelActive'] } : {}),
        });
        deps.eventBus.publish('intervention.requested', {
          agentId: body['agentId'] ?? '',
          status: result.status,
          requiresK3Check: result.requiresK3Check,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && subPath === '/api/gates') {
        const graph = deps.getWorkbenchGraph();
        const gate = deps.getQualityGate();
        const ticketId = reqUrl.searchParams.get('ticketId') ?? undefined;
        sendJson(res, 200, { runs: listRecentGateRuns(graph, gate, ticketId) });
        return;
      }

      if (method === 'POST' && subPath === '/api/gates/evaluate') {
        const gate = deps.getQualityGate();
        if (!gate) {
          sendJson(res, 503, { error: 'qualityGate service unavailable' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await gate.evaluatePrePrGate({
          ticketId: typeof body['ticketId'] === 'string' && body['ticketId'].length > 0 ? body['ticketId'] : 'manual-check',
          workspaceRoot: root,
          ...(Array.isArray(body['commands'])
            ? { commands: body['commands'].filter((c): c is string => typeof c === 'string') }
            : {}),
          runFormalDiff: body['runFormalDiff'] === true,
          runDuplicateCheck: body['runDuplicateCheck'] === true,
        });
        deps.eventBus.publish('gate.evaluated', {
          ticketId: result.ticketId,
          verdict: result.verdict,
          attempt: result.attempt,
        });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: `unknown endpoint: ${method} ${pathname}` });
    } catch (error) {
      const statusCode =
        error && typeof error === 'object' && typeof (error as { statusCode?: unknown }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : 400;
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, statusCode, { error: message });
    }
  };
}
