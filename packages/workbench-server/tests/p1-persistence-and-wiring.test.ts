import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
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

it('提交回执跨重启恢复，同根目录下按项目和工作区隔离', async () => {
  const peer = { projectId: 'p', workspaceId: 'other' };
  const foreign = { projectId: 'other', workspaceId: 'main' };
  const options = { workspaces: [scope, peer, foreign].map(at => ({ ...at, root })) };
  restart(options);
  const first = host['asRouteContext']();
  const registrations = first.listWorkspaces();
  const second = host['asRouteContext'](registrations[1]!);
  const third = host['asRouteContext'](registrations[2]!);
  type Receipt = Parameters<typeof first.nodeCommitReceipts.set>[1];
  const receipt = { commit: 'abc123', nodeId: 'node-a' } as unknown as Receipt;
  const otherReceipt = { commit: 'def456', nodeId: 'node-b' } as unknown as Receipt;
  first.nodeCommitReceipts.set('same-key', receipt);
  second.nodeCommitReceipts.set('same-key', otherReceipt);
  expect(third.nodeCommitReceipts.has('same-key')).toBe(false);
  await Promise.all([
    value('sessions/read', { sessionId: 'read-a' }),
    value('sessions/read', { sessionId: 'read-b' }, peer),
    value('sessions/archive-line', { sessionId: 'foreign' }, foreign),
  ]);
  restart({ workspaces: [...options.workspaces].reverse() });
  const restored = host['asRouteContext']();
  const workspaces = restored.listWorkspaces();
  expect(restored.nodeCommitReceipts.has('same-key')).toBe(false);
  expect(host['asRouteContext'](workspaces[1]!).nodeCommitReceipts.get('same-key')).toEqual(otherReceipt);
  expect(host['asRouteContext'](workspaces[2]!).nodeCommitReceipts.get('same-key')).toEqual(receipt);
  const file = join(root, '.workbench/local/ui-state.json');
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it('禁用持久化时不读取或写入回执和会话状态', async () => {
  restart({ persistUiState: false });
  const ctx = host['asRouteContext']();
  type Receipt = Parameters<typeof ctx.nodeCommitReceipts.set>[1];
  ctx.nodeCommitReceipts.set('temporary', { commit: 'local' } as unknown as Receipt);
  await value('sessions/archive-line', { sessionId: 'temporary' });
  await expect(access(join(root, '.workbench/local/ui-state.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  restart({ persistUiState: false });
  expect(host['asRouteContext']().nodeCommitReceipts.size).toBe(0);
  expect(await value('sessions/read', { sessionId: 'temporary' })).toMatchObject({ lifecycle: 'active' });
});

it('损坏 JSON 可恢复且保留原始内容，异常字段不会阻断启动', async () => {
  const dir = join(root, '.workbench/local');
  const file = join(dir, 'ui-state.json');
  await mkdir(dir, { recursive: true });
  await writeFile(file, '{broken');
  restart();
  await value('sessions/archive-line', { sessionId: 'restored' });
  const backup = (await readdir(dir)).find(name => name.startsWith('ui-state-corrupt-'));
  expect(backup).toBeTruthy();
  expect(await readFile(join(dir, backup!), 'utf8')).toBe('{broken');
  const doc = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({
    ...doc, answeredCards: [null, 4, ['x', null]], goalOrderOverride: {}, goalAutonomy: 'bad',
    requestThreads: [null, { rounds: {} }], pinnedSessions: [null, 'valid'],
    nodeCommitReceipts: [null, ['invalid', false]], siblings: 42, rules: [null, {}],
    settingsState: { automation: null, structuralApproval: 42, resourceCaps: [] },
    workspaceSettings: { main: { revision: 'bad', writeAllowed: false, commandsAllowed: false, withdrawnChecks: {} } },
  }));
  restart();
  expect(await value('sessions/read', { sessionId: 'restored' })).toMatchObject({ lifecycle: 'archived' });
  expect(host['asRouteContext']().nodeCommitReceipts.size).toBe(0);
  expect(host.buildSettingsSnapshot()).toMatchObject({ workspaces: [{ writeAllowed: false, commandsAllowed: false }] });
  expect((await host.handleSettingsPost('run-budget/save', { budget: 1000 })).httpStatus).toBe(200);
  restart();
  expect(host.buildSettingsSnapshot().workRunTokenBudget.saved).toBe(1000);
});

it('旧格式只归属首个注册工作区，其他工作区先保存也不会夺取归属', async () => {
  const other = { projectId: 'other', workspaceId: 'main' };
  const dir = join(root, '.workbench/local');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'ui-state.json'), JSON.stringify({
    answeredCards: [['legacy', { optionId: 'yes', text: '', respondedAt: new Date().toISOString() }]],
    seenThrough: {},
  }));
  const options = { workspaces: [{ ...scope, root }, { ...other, root }] };
  restart(options);
  const first = host['asRouteContext']();
  expect(first.answeredCards.has('legacy')).toBe(true);
  expect(host['asRouteContext'](first.listWorkspaces()[1]!).answeredCards.has('legacy')).toBe(false);
  await value('sessions/archive-line', { sessionId: 'other' }, other);
  restart(options);
  const restored = host['asRouteContext']();
  expect(restored.answeredCards.has('legacy')).toBe(true);
  expect(host['asRouteContext'](restored.listWorkspaces()[1]!).answeredCards.has('legacy')).toBe(false);
});

it('同进程不同适配器并发保存同根目录的独立作用域', async () => {
  const peer = { projectId: 'peer', workspaceId: 'main' };
  const another = new WorkbenchHostAdapter({ workspaces: [{ ...peer, root }], persistUiState: true });
  const results = await Promise.all([
    post('sessions/archive-line', { sessionId: 'a' }),
    another.handleCorePost('sessions/archive-line', { scope: peer, input: { sessionId: 'b' } }),
  ]);
  expect(results.map(result => result.httpStatus)).toEqual([200, 200]);
  restart({ workspaces: [{ ...scope, root }, { ...peer, root }] });
  expect(await value('sessions/read', { sessionId: 'a' })).toMatchObject({ lifecycle: 'archived' });
  expect(await value('sessions/read', { sessionId: 'b' }, peer)).toMatchObject({ lifecycle: 'archived' });
  expect(await value('sessions/read', { sessionId: 'b' })).toMatchObject({ lifecycle: 'active' });
});

it('拒绝通过符号链接读取工作区外的状态文件', async () => {
  if (process.platform === 'win32') return;
  const dir = join(root, '.workbench/local');
  const outside = join(root, 'outside.json');
  await mkdir(dir, { recursive: true });
  await writeFile(outside, '{"private":true}');
  await symlink(outside, join(dir, 'ui-state.json'));
  expect(() => restart()).toThrow(/本地状态路径/);
  expect(await readFile(outside, 'utf8')).toBe('{"private":true}');
});

it('请求线程、追问和方案选择跨重启保留并拒绝越域引用', async () => {
  type Root = { requestRoot: { queryJobId: string } };
  const submitted = await value<Root>('requests/submit', { text: '持久化请求' });
  const requestRoot = submitted.requestRoot;
  expect((await post('requests/ask', { requestRoot, text: '   ' })).httpStatus).toBe(400);
  await value('requests/ask', { requestRoot, text: '持久化追问' });
  await value('requests/select-idea', { requestRoot, ideaId: 'idea-1' });
  restart();
  expect(await value('requests/read', { requestRoot })).toMatchObject({
    selectedIdeaId: 'idea-1', rounds: [{}, { answer: expect.stringContaining('持久化追问') }],
  });
  for (const route of ['requests/read', 'requests/ask', 'requests/select-idea']) {
    expect((await post(route, { requestRoot: { ...requestRoot, projectId: 'foreign' }, text: '越域', ideaId: 'x' })).httpStatus).toBe(404);
  }
  expect((await post('requests/select-idea', { requestRoot, index: -1 })).httpStatus).toBe(400);
});

it('会话交接校验版本与目标，重新激活只保留交接历史', async () => {
  const sessionRef = { ...scope, sessionId: 'source' };
  const toSessionRef = { ...scope, sessionId: 'successor' };
  expect((await post('secretaries/handoff', { sessionRef, toSessionRef, expectedRevision: 99 })).httpStatus).toBe(409);
  expect((await post('secretaries/handoff', { sessionRef, toSessionRef: { ...toSessionRef, workspaceId: 'other' } })).httpStatus).toBe(400);
  await value('secretaries/handoff', { sessionRef, toSessionRef, expectedRevision: 1 });
  restart();
  expect(await value('sessions/history', { sessionRef })).toMatchObject({ items: [{ to: 'successor' }] });
  expect(await value('sessions/read', { sessionRef: toSessionRef })).toMatchObject({ lifecycle: 'active' });
  await value('sessions/reactivate', { sessionRef, expectedRevision: 2 });
  restart();
  const current = await value<Record<string, unknown>>('sessions/read', { sessionRef });
  expect(current.lifecycle).toBe('active');
  expect(current.handedOffTo).toBeUndefined();
  expect(current.handoffs).toMatchObject([{ to: 'successor' }]);
});

it('自治规则拒绝空动作、错误限额和跨项目引用，撤销具有幂等性', async () => {
  expect((await post('autonomy-rules/create', { actions: [] })).httpStatus).toBe(400);
  expect((await post('autonomy-rules/create', { actions: ['approve_plan'], limits: { open: 'bad' } })).httpStatus).toBe(400);
  const created = await value<{ ruleId: string }>('autonomy-rules/create', { actions: ['approve_plan'] });
  const ruleId = created.ruleId;
  expect((await post('autonomy-rules/update', { ruleRef: { ruleId, projectId: 'foreign' } })).httpStatus).toBe(404);
  expect((await post('autonomy-rules/update', { ruleId, expectedRevision: 9 })).httpStatus).toBe(409);
  await value('autonomy-rules/revoke', { ruleId });
  const revoked = await value('autonomy-rules/revoke', { ruleId });
  expect(revoked).toMatchObject({ revoked: true, rules: [{ revision: 2, state: 'revoked' }] });
  expect((await post('autonomy-rules/update', { ruleId, actions: ['approve_plan'] })).httpStatus).toBe(409);
});

it('未配置图服务时不伪造探索、知识恢复或活动回填成功', async () => {
  for (const route of ['workspaces/exploration/continue', 'workspaces/exploration/deepen', 'knowledge/recover', 'knowledge/recovery-items']) {
    expect((await post(route)).httpStatus).toBe(503);
  }
  expect(await value('workspaces/exploration/stop')).toMatchObject({ stopped: false, active: false });
  expect(await value('activity/backfill')).toMatchObject({
    backfilled: false, supported: false, count: 0, epicCount: 0, gateCount: 0, reason: expect.any(String),
  });
});

it('活动统计只包含当前工作区的真实目标，计划和草稿拒绝冲突引用', async () => {
  const dag = new EpicDagService();
  try {
    const roles = {
      createEpic: dag.createEpic.bind(dag), getEpic: dag.getEpic.bind(dag), listEpics: dag.listEpics.bind(dag),
      cancelEpic: dag.cancelEpic.bind(dag), confirmEpic: dag.confirmEpic.bind(dag),
    } satisfies Pick<RolesEpicService, 'createEpic' | 'getEpic' | 'listEpics' | 'cancelEpic' | 'confirmEpic'>;
    restart({ rolesEpic: roles as RolesEpicService });
    const epic = dag.createEpic({ repoKey: root, title: '本地目标', nodes: [{ id: 'local', title: '本地任务' }] });
    dag.createEpic({ repoKey: join(root, 'other'), title: '其他目标', nodes: [{ id: 'other', title: '其他任务' }] });
    expect(await value('activity/backfill')).toMatchObject({
      backfilled: false, supported: false, epicCount: 1, gateCount: 0, count: 1,
    });
    for (const route of ['plans/apply', 'plans/abandon']) {
      expect((await post(route, { proposalRef: { proposalId: epic.id } })).httpStatus).toBe(404);
      expect((await post(route, { goalRef: { goalId: epic.id }, goalId: 'different' })).httpStatus).toBe(400);
      expect((await post(route, { goalRef: { goalId: epic.id, workspaceId: 'foreign' } })).httpStatus).toBe(404);
    }
    expect((await post('goals/confirm-draft', { goalRef: {} })).httpStatus).toBe(400);
    expect((await post('goals/confirm-draft', { goalId: epic.id, round: { queryJobId: 'other' } })).httpStatus).toBe(400);
    expect(dag.getEpic(epic.id)?.status).toBe(epic.status);
    expect(await value('architecture/proposal-batch-files', { goalRef: { goalId: epic.id } })).toEqual({ files: [] });
  } finally { dag.close(); }
});

it('运行中的探索可以标记取消，重复停止和并发启动均返回真实状态', async () => {
  let finish!: () => void;
  let started!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const graph = {
    bootstrapArchitecture: async () => { started(); await pending; },
  } as unknown as WorkbenchGraphService;
  restart({ workbenchGraph: graph });
  const running = post('workspaces/exploration/continue');
  await entered;
  try {
    expect((await post('workspaces/exploration/continue')).httpStatus).toBe(409);
    expect(await value('workspaces/exploration/stop')).toMatchObject({ stopped: true, active: false });
    expect(await value('workspaces/exploration/stop')).toMatchObject({ stopped: false, active: false });
  } finally { finish(); }
  const result = await running;
  expect(result.httpStatus).toBe(200);
  expect(result.body).toMatchObject({ value: { explored: false, cancelled: true } });
  expect(await value('workspaces/exploration/stop')).toMatchObject({ stopped: false, active: false });
});

it('关闭工作区写权限后知识库和架构写入均被拒绝', async () => {
  let writes = 0;
  const graph = {
    bootstrapArchitecture: async () => { writes += 1; },
    deepenArchitecture: async () => { writes += 1; },
    reconcile: async () => { writes += 1; },
    archiveNote: async () => { writes += 1; return { status: 'archived' }; },
  } as unknown as WorkbenchGraphService;
  restart({ workbenchGraph: graph });
  expect((await host.handleSettingsPost('workspaces/access', { scope, writeAllowed: false })).httpStatus).toBe(200);
  restart({ workbenchGraph: graph });
  for (const route of ['knowledge/recover', 'knowledge/commit', 'workspaces/exploration/continue', 'workspaces/exploration/deepen']) {
    expect((await post(route)).httpStatus).toBe(403);
  }
  const answer = { source: { kind: 'note_review', key: 'note-review:protected' }, selection: { optionId: 'archive_note' } };
  expect((await post('decisions/answer', answer)).httpStatus).toBe(403);
  expect(writes).toBe(0);
});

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

it('失败态目标下秘书摘要、异常锚点与悬停负责人口径一致', async () => {
  const dag = new EpicDagService();
  try {
    const epic = dag.createEpic({
      repoKey: root,
      title: '探索失败态回归',
      nodes: [
        { id: 't1', title: '第 1 轮（阶段 1）', assigneeRole: 'executor', dependsOn: [] },
        { id: 't2', title: '第 2 轮（阶段 2）', assigneeRole: 'executor', dependsOn: ['t1'] },
      ],
    });
    dag.confirmEpic(epic.id);
    dag.updateNodeStatus(epic.id, 't1', 'done');
    dag.updateNodeStatus(epic.id, 't2', 'failed', {
      statusReason: 'failed_redline\n{"failureCategory":"compile_or_crash","reuseVerdict":"discard","watchdogActions":["steer:wrap_up"]}',
    });
    restart({ rolesEpic: dag as unknown as RolesEpicService });

    const submitted = await value<{ requestRoot: { queryJobId: string } }>('requests/submit', {
      text: '总结当前目标进度',
      goalId: epic.id,
    });
    const readBack = await value<{ rounds: Array<{ answer: string }> }>('requests/read', submitted);
    expect(readBack.rounds[0]?.answer).toContain('（失败）');
    expect(readBack.rounds[0]?.answer).not.toContain('（进行中）');

    const anomalies = await value<{
      items: Array<{ line: { name: { primary: string } }; problem: string | null }>;
    }>('graph/detail', {
      goalRef: { projectId: scope.projectId, goalId: epic.id },
      node: { kind: 'task', ref: { taskId: 't2' } },
      section: 'anomalies',
    });
    expect(anomalies.items).toHaveLength(1);
    const problem = anomalies.items[0]!.problem ?? '';
    const linePrimary = anomalies.items[0]!.line.name.primary;
    expect(problem).toContain('触发红线失败');
    expect(problem).toContain('编译或运行崩溃');
    expect(problem).toContain('巡检动作 1 项');
    expect(problem).not.toContain('failed_redline');
    expect(problem).not.toMatch(/[{}]/);
    expect(linePrimary).not.toContain('failed_redline');
    expect(linePrimary).not.toMatch(/[{}]/);

    const hover = await value<{
      tasks: Array<{ task: { taskId: string }; owners: Array<{ duty: string; name: { source: string; primary: string } }> }>;
    }>('graph/hover', {
      goalRef: { projectId: scope.projectId, goalId: epic.id },
    });
    const t2Hover = hover.tasks.find((t) => t.task.taskId === 't2');
    expect(t2Hover?.owners).toEqual([
      expect.objectContaining({
        duty: 'executor',
        name: expect.objectContaining({ source: 'duty_only', primary: 'executor' }),
      }),
    ]);
  } finally {
    dag.close();
  }
});
