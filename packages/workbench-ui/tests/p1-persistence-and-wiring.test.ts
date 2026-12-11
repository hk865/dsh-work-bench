import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { EpicDagService, type RolesEpicService } from '@dsh-workbench/roles-epic';
import { WorkbenchGraphService, ensureWorkbenchSchema, wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import { WorkbenchHostAdapter } from '../src/adapter.js';

const scope = { projectId: 'p', workspaceId: 'main' };
let root: string;
let host: WorkbenchHostAdapter;
function restart(options: ConstructorParameters<typeof WorkbenchHostAdapter>[0] = {}) {
  host = new WorkbenchHostAdapter({ workspaces: [{ ...scope, root }], persistUiState: true, ...options });
}
function post(route: string, input: unknown = {}, at = scope) {
  return host.handleCorePost(route, { scope: at, input });
}
async function value<T>(route: string, input: unknown = {}, at = scope): Promise<T> {
  const result = await post(route, input, at);
  expect(result.httpStatus).toBe(200);
  return (result.body as { value: T }).value;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'workbench-p1-'));
  restart();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('全局设置写入每个根目录，工作区权限与撤回记录分别恢复', async () => {
  const secondary = { projectId: 'other', workspaceId: 'main', root: join(root, 'other') };
  restart({ workspaces: [{ ...scope, root }, secondary] });
  const writes: Array<[string, unknown]> = [
    ['run-budget/save', { budget: 42000 }],
    ['automation/save', { autoReworkLimit: 7, resumeOnStartup: 'off' }],
    ['command-review/save', { lines: 36 }],
    ['structural-approval/save', { proposals: 'auto', repairs: 'ask' }],
    ['resource-caps/save', { memoryMaxMiB: 768, tasksMax: 3 }],
    ['workspaces/access', { scope, writeAllowed: false, commandsAllowed: false }],
    ['knowledge-local', { scope, localOnly: true }],
    ['checks/withdraw', { scope, checkId: 'chk-test' }],
  ];
  for (const [route, input] of writes) expect((await host.handleSettingsPost(route, input)).httpStatus).toBe(200);
  const snapshot = host.buildSettingsSnapshot();
  restart({ workspaces: [{ ...scope, root }, secondary] });
  expect(host.buildSettingsSnapshot()).toEqual(snapshot);
  expect(snapshot).toMatchObject({
    workRunTokenBudget: { saved: 42000 }, commandReviewLine: { saved: 36 },
    automation: { autoReworkLimit: 7, resumeOnStartup: 'off' },
    workspaces: [
      { writeAllowed: false, commandsAllowed: false, knowledgeLocalOnly: true, checks: [], withdrawnChecks: [{ checkId: 'chk-test' }] },
      { writeAllowed: true, commandsAllowed: true, knowledgeLocalOnly: false },
    ],
  });
  restart({ workspaces: [secondary] });
  expect(host.buildSettingsSnapshot().workRunTokenBudget.saved).toBe(42000);
});

it('角色配额、规则新增、修改和撤销逐次重建后仍可读取', async () => {
  const limits = await value('projects/role-limits/set', { open: { scribe: 9 }, running: { adviser: 2 } });
  expect(limits).toMatchObject({ revision: 2, open: { scribe: 9 }, running: { adviser: 2 } });
  const { ruleId } = await value<{ ruleId: string }>('autonomy-rules/create', {
    actions: ['approve_plan'], scope: [{ kind: 'project' }], limits: { open: { scribe: 2 } },
  });
  expect(ruleId).toBeTruthy();
  restart();
  expect(await value('projects/role-limits')).toEqual(limits);
  expect(await value('autonomy-rules')).toMatchObject({ rules: [{ ruleId, revision: 1, state: 'active', limits: { open: { scribe: 2 } } }] });
  const expiresAt = '2032-03-04T00:00:00.000Z';
  await value('autonomy-rules/update', { ruleId, expiresAt });
  restart();
  expect(await value('autonomy-rules')).toMatchObject({ rules: [{ ruleId, revision: 2, expiresAt, actions: ['approve_plan'] }] });
  for (const route of ['autonomy-rules/update', 'autonomy-rules/revoke']) {
    expect((await post(route, { ruleId: 'missing' })).httpStatus).toBe(404);
  }
  await value('autonomy-rules/revoke', { ruleRef: { ruleId } });
  restart();
  expect(await value('autonomy-rules')).toMatchObject({ rules: [{ ruleId, revision: 3, expiresAt, state: 'revoked' }] });
});

it('显式追问与方案选择只修改指定线程', async () => {
  expect((await post('requests/ask', { text: '空队列' })).httpStatus).toBe(404);
  type Submitted = { requestRoot: { queryJobId: string } };
  const a = await value<Submitted>('requests/submit', { text: '第一项' });
  const b = await value<Submitted>('requests/submit', { text: '第二项' });
  await value('requests/ask', { ...a, text: '追问甲' });
  await value('requests/ask', { threadId: b.requestRoot.queryJobId, text: '追问乙' });
  for (const route of ['requests/ask', 'requests/select-idea']) {
    expect((await post(route, { threadId: 'missing', ideaId: 'i' })).httpStatus).toBe(404);
  }
  await value('requests/select-idea', { ...a, ideaId: 'idea-A' });
  expect(await value('requests/read', a)).toMatchObject({ selectedIdeaId: 'idea-A',
    rounds: [{}, { answer: expect.stringContaining('追问甲') }] });
  expect(await value('requests/read', b)).toMatchObject({ selectedIdeaId: null,
    rounds: [{}, { answer: expect.stringContaining('追问乙') }] });
});

it('确认、放弃和采纳均反映真实 Epic 状态', async () => {
  expect((await post('goals/confirm-draft')).httpStatus).toBe(503);
  expect((await post('plans/apply')).httpStatus).toBe(503);
  const dag = new EpicDagService();
  try {
    const roles = {
      createEpic: dag.createEpic.bind(dag), getEpic: dag.getEpic.bind(dag), listEpics: dag.listEpics.bind(dag),
      cancelEpic: dag.cancelEpic.bind(dag), confirmEpic: dag.confirmEpic.bind(dag),
    } satisfies Pick<RolesEpicService, 'createEpic' | 'getEpic' | 'listEpics' | 'cancelEpic' | 'confirmEpic'>;
    restart({ rolesEpic: roles as RolesEpicService });
    expect((await post('goals/confirm-draft')).httpStatus).toBe(404);
    for (const route of ['plans/apply', 'plans/abandon']) {
      expect((await post(route, { goalRef: { goalId: 'missing' } })).httpStatus).toBe(404);
    }
    const { goalRef } = await value<{ goalRef: { goalId: string } }>('goals/confirm-draft', { title: '草案甲' });
    expect(await value('plans/abandon', { proposalRef: { proposalId: 'proposal-' + goalRef.goalId } }))
      .toEqual({ abandoned: true, goalId: goalRef.goalId });
    expect(dag.getEpic(goalRef.goalId)?.status).toBe('cancelled');
    const draft = dag.createEpic({ repoKey: root, title: '草案乙', nodes: [{ id: 't', title: '任务' }] });
    const target = { goalRef: { goalId: draft.id } };
    await value('plans/apply', target);
    expect(dag.getEpic(draft.id)?.status).toBe('active');
    expect(await value('plans/apply', target)).toMatchObject({ applied: true });
  } finally { dag.close(); }
});

it('归档、激活及交接记录跨重启保留，相同会话标识按作用域隔离', async () => {
  const other = { projectId: 'second', workspaceId: 'main' };
  const options = { workspaces: [{ ...scope, root }, { ...other, root }] };
  restart(options);
  const session = { sessionId: 's' };
  expect(await value('sessions/archive-continue', session)).toMatchObject({ state: 'archived', session: { lifecycle: 'archived', revision: 2 } });
  expect(await value('sessions/read', session)).toMatchObject({ lifecycle: 'archived', revision: 2 });
  expect(await value('sessions/reactivate', session)).toMatchObject({ state: 'active', session: { lifecycle: 'active', revision: 3 } });
  await value('sessions/archive-continue', session, other);
  restart(options);
  expect(await value('sessions/read', session)).toMatchObject({ lifecycle: 'active', revision: 3 });
  expect(await value('sessions/read', session, other)).toMatchObject({ lifecycle: 'archived', revision: 2 });
  expect((await post('secretaries/handoff', session)).httpStatus).toBe(400);
  await value('secretaries/handoff', { ...session, targetSessionId: 'next' });
  restart(options);
  expect(await value('sessions/read', session)).toMatchObject({ revision: 4, handedOffTo: 'next', handoffs: [{ to: 'next' }] });
});

it('真实笔记的漂移、损坏、对账与归档反映在文件和路由读回值中', async () => {
  const db = new DatabaseSync(':memory:');
  const store = wrapDatabaseSync(db);
  ensureWorkbenchSchema(store);
  const graph = new WorkbenchGraphService({ store, knowledgeMode: 'repo' });
  try {
    restart({ workbenchGraph: graph });
    await writeFile(join(root, 'basis.ts'), 'export const a = 1;');
    const note = await graph.recordNote(root, { noteId: 'p1-note', bucket: 'decision', kind: 'decision',
      anchor: { kind: 'file', path: 'basis.ts' }, basisPaths: ['basis.ts'], topic: '依据', conclusion: '待核验', body: '正文' });
    expect(note.status).toBe('recorded');
    await writeFile(join(root, 'basis.ts'), 'export const b = 2;');
    const broken = '.workbench/notes/decision/broken.md';
    await mkdir(join(root, '.workbench/notes/decision'), { recursive: true });
    await writeFile(join(root, broken), '--- knowledge-note@1\n{broken\n---\n正文');
    expect(await value('knowledge/recovery-items')).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ path: broken, reason: expect.stringContaining('JSON') }),
    ]) });
    expect(await value('architecture/proposal-batch-files')).toMatchObject({ files: expect.arrayContaining([
      expect.objectContaining({ path: 'basis.ts', workspaceId: scope.workspaceId }),
    ]) });
    const answer = { source: { kind: 'note_review', key: 'note-review:p1-note' }, selection: { optionId: 'archive_note' } };
    expect((await post('decisions/answer', answer)).httpStatus).toBeGreaterThanOrEqual(400);
    expect(await readFile(join(root, note.path!), 'utf8')).toContain('正文');
    expect(await value('decisions/queue')).toMatchObject({ waitingAnswer: expect.arrayContaining([
      expect.objectContaining({ cardKey: 'note-stale:p1-note' }),
    ]) });
    await rm(join(root, broken));
    expect(await value('knowledge/recover')).toMatchObject({ trigger: 'manual' });
    expect(await value('knowledge/recovery-items')).toMatchObject({ items: [] });
    await value('decisions/answer', answer);
    await expect(access(join(root, note.path!))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await graph.close();
    db.close();
  }
});
