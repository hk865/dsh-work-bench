import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { QualityGateService } from '@dsh-workbench/quality-gate';
import { apply as applyRolesEpic, registerWorkbenchSkillProvider, type RolesEpicService } from '@dsh-workbench/roles-epic';
import { WorkbenchGraphService, ensureWorkbenchSchema, wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import {
  WorkbenchHostAdapter,
  createDshArchivedSessionsSource,
  writeWorkspaceSkillOverrideSafe,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', [...args], {
    cwd,
    env: { ...process.env, LC_ALL: 'C' },
  });
}

describe('Eval-to-Skill Decide 审批落盘 + DSH 历史归档会话源联调测试', () => {
  let repo: string;
  let dshHome: string;
  let db: DatabaseSync;
  let ctx: Context;
  let graph: WorkbenchGraphService;
  let roles: RolesEpicService;
  let gate: QualityGateService;
  let adapter: WorkbenchHostAdapter;
  const scope = { projectId: 'proj-t4', workspaceId: 'main' };

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-ui-t4-repo-'));
    dshHome = await mkdtemp(join(tmpdir(), 'dsh-ui-t4-home-'));
    await runGit(repo, ['init']);
    await runGit(repo, ['config', 'user.name', 'UI Track4']);
    await runGit(repo, ['config', 'user.email', 'ui-t4@example.com']);
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src/main.ts'), 'export const v = 1;\n', 'utf8');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    db = new DatabaseSync(':memory:');
    const dbStore = wrapDatabaseSync(db);
    ensureWorkbenchSchema(dbStore);
    graph = new WorkbenchGraphService({ store: dbStore });
    ctx = new Context();
    (ctx as unknown as { provide: (k: string, v: unknown) => void }).provide('orchestrator', { store: dbStore });
    (ctx as unknown as { provide: (k: string, v: unknown) => void }).provide('workbenchGraph', graph);
    await ctx.plugin({ apply: applyRolesEpic }, { defaultWorkspaceRoot: repo });
    roles = (ctx as unknown as { get: (k: string) => RolesEpicService }).get('rolesEpic');
    gate = new QualityGateService({ store: dbStore });
  });

  afterEach(async () => {
    await (ctx as unknown as { root?: { scope?: { dispose?: () => Promise<void> } } }).root?.scope?.dispose?.();
    await graph.close();
    db.close();
    await rm(repo, { recursive: true, force: true });
    await rm(dshHome, { recursive: true, force: true });
  });

  it('从 Eval 候选生成 Decide 审批卡，采纳后写入 .workbench/skills/ 并在下一轮以 rank 180 仅向非 Reviewer 生效', async () => {
    const epic = roles.createEpic({
      repoKey: repo,
      title: 'T4 Skill 闭环测试',
      mode: 'execute',
      nodes: [
        { id: 'n1', title: '修复鉴权回归', moduleId: 'auth', claimPaths: ['src/main.ts'] },
      ],
    });
    // 使用真实 dispatcher 派发两轮并结算（第 1 轮失败触发返工候选，第 2 轮通过触发 epic_completed 自动反思笔记）。
    let launchIdx = 0;
    roles.dispatcher.setLauncher({
      launch: async () => ({ sessionId: `sess-${++launchIdx}` }),
    });
    const d1 = await roles.dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo });
    expect(d1.launched).toHaveLength(1);
    await roles.dispatcher.handleNodeOutcome(epic.id, 'n1', d1.launched[0]!.runId, {
      outcome: 'failed',
      summary: 'sk-testsecret1234567890abcd leaked',
      workspaceRoot: repo,
    });
    roles.updateNodeStatus(epic.id, 'n1', 'pending');
    const d2 = await roles.dispatcher.dispatchRunnable(epic.id, { workspaceRoot: repo });
    expect(d2.launched).toHaveLength(1);
    await roles.dispatcher.handleNodeOutcome(epic.id, 'n1', d2.launched[0]!.runId, {
      outcome: 'passed',
      summary: 'verified cleanly',
      workspaceRoot: repo,
    });

    // 验证 Epic 完成已自动触发 `kind: 'reflection'` 周期反思笔记落盘。
    const reflDir = join(repo, '.workbench/notes/reflections');
    expect(existsSync(reflDir)).toBe(true);
    const reflFiles = await readdir(reflDir);
    expect(reflFiles.some(f => f.startsWith('reflection-') && f.endsWith('.md'))).toBe(true);
    const reflContent = await readFile(join(reflDir, reflFiles[0]!), 'utf8');
    expect(reflContent).toContain('"kind": "reflection"');
    expect(reflContent).toContain(epic.id);

    await gate.evaluatePrePrGate({
      ticketId: `${epic.id.slice(0, 12)}-n1`,
      workspaceRoot: repo,
      epicId: epic.id,
      nodeId: 'n1',
      runFormalDiff: false,
      runDuplicateCheck: false,
      k3Facts: {
        status: 'counted',
        window: { turnTerminal: false, unresolvedCalls: 1 },
        changedFiles: { definite: [], possible: ['src/main.ts'] },
      },
    });

    adapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: scope.projectId, workspaceId: scope.workspaceId, root: repo }],
      workbenchGraph: graph,
      rolesEpic: roles,
      qualityGate: gate,
    });

    const queueRes = await adapter.handleCorePost('decisions/queue', { scope, input: {} });
    expect(queueRes.httpStatus).toBe(200);
    const queueBody = (queueRes.body as { value: { waitingAnswer: Array<{ source: { kind: string; key: string } }> } }).value;
    const skillCards = queueBody.waitingAnswer.filter(c => c.source.kind === 'skill_candidate');
    expect(skillCards.length).toBeGreaterThanOrEqual(2);

    const reworkCard = skillCards.find(c => c.source.key.includes('cand-rework-'))!;
    expect(reworkCard).toBeDefined();

    // 批准写入工作区 Skill。
    const answerRes = await adapter.handleCorePost('decisions/answer', {
      scope,
      input: {
        source: reworkCard.source,
        selection: { optionId: 'approve_skill' },
        text: '请同步校验 sk-another1234567890abcd 脱敏',
      },
    });
    expect(answerRes.httpStatus).toBe(200);
    const committed = answerRes.body as { status: string; value: { skillSlug: string; skillPath: string } };
    expect(committed.status).toBe('committed');
    expect(committed.value.skillPath).toMatch(/^\.workbench\/skills\/eval-rework-.*\.md$/);

    const fullSkillPath = join(repo, committed.value.skillPath);
    expect(existsSync(fullSkillPath)).toBe(true);
    const mdText = await readFile(fullSkillPath, 'utf8');
    expect(mdText).toContain('[REDACTED_TOKEN]');
    expect(mdText).not.toContain('another1234567890abcd');

    // 端到端验证 `registerWorkbenchSkillProvider`：Worker 可在 rank 180 发现，Reviewer 严格隔离。
    const workerProviders: Array<() => { list: (o?: { cwd?: string }) => Promise<Array<{ name: string; rank?: number }>> }> = [];
    registerWorkbenchSkillProvider(
      { get: k => (k === 'skills' ? { registerProvider: (f: (typeof workerProviders)[number]) => workerProviders.push(f) } : undefined) },
      { defaultWorkspaceRoot: repo, roleKind: 'worker' },
    );
    const workerSkills = await workerProviders[0]!().list({ cwd: repo });
    expect(workerSkills.find(s => s.name === committed.value.skillSlug)).toMatchObject({ rank: 180 });

    const reviewerProviders: Array<() => { list: (o?: { cwd?: string }) => Promise<Array<{ name: string; rank?: number }>> }> = [];
    registerWorkbenchSkillProvider(
      { get: k => (k === 'skills' ? { registerProvider: (f: (typeof reviewerProviders)[number]) => reviewerProviders.push(f) } : undefined) },
      { defaultWorkspaceRoot: repo, roleKind: 'reviewer' },
    );
    const reviewerSkills = await reviewerProviders[0]!().list({ cwd: repo });
    expect(reviewerSkills.some(s => s.name === committed.value.skillSlug)).toBe(false);

    // 拒绝符号链接越界写入与非法 slug 穿越。
    await expect(writeWorkspaceSkillOverrideSafe(repo, '../evil', '# bad')).rejects.toThrow(/slug/);
    const outsideTarget = join(dshHome, 'outside.md');
    await writeFile(outsideTarget, '# outside', 'utf8');
    await symlink(outsideTarget, join(repo, '.workbench/skills/symlink-trap.md'));
    await expect(writeWorkspaceSkillOverrideSafe(repo, 'symlink-trap', '# overwrite')).rejects.toThrow(/符号链接/);
  });

  it('lines/archived 接入真实 DSH sessions 归档源后合并分页并返回 withoutArchivedAt exact 计数；无源时保持 unavailable', async () => {
    // 1) 无归档源时保持诚实态 unavailable。
    const bareAdapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: scope.projectId, workspaceId: scope.workspaceId, root: repo }],
      rolesEpic: roles,
    });
    const bareArchived = await bareAdapter.handleCorePost('lines/archived', { scope, input: {} });
    expect(bareArchived.httpStatus).toBe(200);
    expect((bareArchived.body as { value: { withoutArchivedAt: { status: string } } }).value.withoutArchivedAt.status).toBe('unavailable');

    // 2) 在隔离 dshHome 构造真实 DSH sessions 目录（2 条带 archivedAt，1 条缺 archivedAt，1 条其他工作区应隔离过滤）。
    await mkdir(join(dshHome, 'sessions/s-old'), { recursive: true });
    await mkdir(join(dshHome, 'sessions/s-new'), { recursive: true });
    await mkdir(join(dshHome, 'sessions/s-no-ts'), { recursive: true });
    await mkdir(join(dshHome, 'sessions/s-other-repo'), { recursive: true });

    await writeFile(
      join(dshHome, 'sessions/s-old/session.v4.jsonl'),
      JSON.stringify({ type: 'session', sessionId: 'sess-arch-old', cwd: repo, archivedAt: '2026-12-01T10:00:00Z', title: '早期构建' }) + '\n',
      'utf8',
    );
    await writeFile(
      join(dshHome, 'sessions/s-new/session.v4.jsonl'),
      JSON.stringify({ type: 'session', sessionId: 'sess-arch-new', cwd: repo, archivedAt: '2026-12-04T18:00:00Z', title: '最新验收' }) + '\n',
      'utf8',
    );
    await writeFile(
      join(dshHome, 'sessions/s-no-ts/meta.json'),
      JSON.stringify({ sessionId: 'sess-arch-missing-ts', cwd: repo, lifecycle: 'archived', createdAt: '2026-12-02T00:00:00Z' }),
      'utf8',
    );
    await writeFile(
      join(dshHome, 'sessions/s-other-repo/meta.json'),
      JSON.stringify({ sessionId: 'sess-other', cwd: dshHome, archivedAt: '2026-12-05T00:00:00Z' }),
      'utf8',
    );

    adapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: scope.projectId, workspaceId: scope.workspaceId, root: repo }],
      rolesEpic: roles,
      archivedSessionsSource: createDshArchivedSessionsSource({ dshHome }),
    });

    const page1 = await adapter.handleCorePost('lines/archived', { scope, input: { page: { limit: 1 } } });
    expect(page1.httpStatus).toBe(200);
    const val1 = (page1.body as {
      value: {
        rows: Array<{ key: { sessionId: string } }>;
        nextCursor: string | null;
        withoutArchivedAt: { status: string; value?: number };
      };
    }).value;
    expect(val1.rows.map(r => r.key.sessionId)).toEqual(['sess-arch-new']);
    expect(val1.nextCursor).toBe('1');
    expect(val1.withoutArchivedAt).toEqual({ status: 'exact', value: 1 });

    const page2 = await adapter.handleCorePost('lines/archived', {
      scope,
      input: { page: { cursor: val1.nextCursor, limit: 10 } },
    });
    const val2 = (page2.body as { value: { rows: Array<{ key: { sessionId: string } }>; nextCursor: string | null } }).value;
    expect(val2.rows.map(r => r.key.sessionId)).toEqual(['sess-arch-old']);
    expect(val2.nextCursor).toBeNull();

    // 3) 扫描目录数量触及 maxScanDirs 上限时，必须诚实降级为 `partial`，严禁谎报 `exact`。
    const partialAdapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: scope.projectId, workspaceId: scope.workspaceId, root: repo }],
      rolesEpic: roles,
      archivedSessionsSource: createDshArchivedSessionsSource({ dshHome, maxScanDirs: 2 }),
    });
    const partialArchived = await partialAdapter.handleCorePost('lines/archived', { scope, input: {} });
    expect((partialArchived.body as { value: { withoutArchivedAt: { status: string } } }).value.withoutArchivedAt.status).toBe('partial');
  });
});
