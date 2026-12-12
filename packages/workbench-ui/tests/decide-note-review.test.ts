/**
 * D01：`note_review` 决策卡的身份与稳定时间戳（中文用例名）。
 *
 * 覆盖三层：
 * 1. 真实 adapter 队列链路（`WorkbenchHostAdapter.handleCorePost('decisions/queue')` + 真实笔记文件）：
 *    乱序 3 条笔记（其中一条没有 `updatedAt`）两次请求的 `openedAt` 完全一致，且来自笔记/文件存储时间；
 *    队列顺序、标题、noteId 严格一一对应；
 * 2. view-model：旧格式 label / 特殊字符 noteId 仍用结构化 noteId 构造标题，互不撞车、不截断；
 * 3. 辅助函数：时间回退顺序 updatedAt > 文件 mtime > birthtime > nowIso。
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  encodeNoteFile,
  type KnowledgeDriftReport,
  type NoteFileV1,
  type WorkbenchGraphService,
} from '@dsh-workbench/workbench-graph';
import { WorkbenchHostAdapter } from '../src/index.js';
import {
  loadNoteReviewMeta,
  noteReviewOpenedAtOf,
  noteReviewSummaryOf,
  projectDecisionQueue,
  type NoteReviewMeta,
  type NoteReviewSourceRead,
} from '@dsh-workbench/workbench-server/adapter/project-decisions';
import {
  adaptDecide,
  noteReviewNoteIdOf,
  noteReviewSummaryFromLabel,
  noteReviewTitleOf,
  type DecideSource,
  type DecideUi,
  type DecisionCardV1,
  type DecisionQueueReadV1,
} from '../src/web/view-model/decide.js';
import { adaptNav } from '../src/web/view-model/nav.js';
import { localShortAt } from '../src/web/view-model/task-map.js';

const NOTE_A = {
  noteId: 'note-alpha',
  path: '.workbench/notes/understanding/note-alpha.md',
  bucket: 'understanding',
  kind: 'understanding',
  changedPaths: ['src/core/alpha.ts', 'src/api/alpha-handler.ts'],
  conclusion: '阿尔法用显式依赖注入，避免循环引用。',
  topic: '阿尔法模块的依赖装配',
  updatedAt: '2026-03-01T02:03:00.000Z',
} as const;
const NOTE_B = {
  noteId: 'note-beta',
  path: '.workbench/notes/decision/note-beta.md',
  bucket: 'decision',
  kind: 'decision',
  changedPaths: ['src/core/beta.ts'],
  conclusion: '贝塔的缓存失效必须走版本号。',
  topic: '贝塔缓存策略',
  updatedAt: '2026-03-02T03:04:00.000Z',
} as const;
/** 旧笔记：正文头里没有 `updatedAt`，只能回退到真实文件存储时间。 */
const NOTE_C = {
  noteId: 'note-gamma',
  path: '.workbench/notes/pitfall/note-gamma.md',
  bucket: 'pitfall',
  kind: 'pitfall',
  changedPaths: ['src/api/gamma-route.ts'],
  conclusion: '伽马路由的鉴权放在入口统一做。',
  topic: '伽马路由鉴权',
  fileMtime: '2020-05-06T07:08:09.000Z',
} as const;
/** 队列里刻意非单调乱序（2026-03-02, 2020-05-06, 2026-03-01），防止被意外按时间重排时测试假通过。 */
const UNORDERED = [NOTE_B, NOTE_C, NOTE_A] as const;

function noteFileOf(note: (typeof NOTE_A) | (typeof NOTE_B)): NoteFileV1 {
  return {
    id: note.noteId,
    bucket: note.bucket,
    body: '正文用于记录该笔记的完整结论。',
    anchor: { kind: 'file', path: note.changedPaths[0]! },
    extraAnchors: [],
    kind: note.kind,
    topic: note.topic,
    conclusion: note.conclusion,
    basisFiles: [...note.changedPaths],
    trustState: 'verified',
    updatedAt: note.updatedAt,
  };
}

/** 只构造队列投影真正读取的两个分支，其余字段与该用例无关。 */
function driftReportOf(notes: readonly (typeof UNORDERED)[number][]): KnowledgeDriftReport {
  return {
    p1Drift: {
      changedBasisNotes: notes.map((note) => ({
        noteId: note.noteId,
        path: note.path,
        kind: note.kind,
        changedPaths: [...note.changedPaths],
      })),
    },
    p0Broken: { brokenAnchors: [] },
  } as unknown as KnowledgeDriftReport;
}

/** 用真实笔记文件元数据装载 adapter 需要的 noteMeta 映射。 */
async function noteMetaOf(notes: readonly (typeof UNORDERED)[number][]): Promise<Map<string, NoteReviewMeta>> {
  const reads = new Map<string, NoteReviewSourceRead>();
  for (const note of notes) {
    const file = 'updatedAt' in note ? noteFileOf(note) : null;
    reads.set(note.path, {
      note: file ?? { id: note.noteId, bucket: note.bucket, body: '', anchor: { kind: 'file', path: note.changedPaths[0]! },
        extraAnchors: [], kind: note.kind, topic: note.topic, conclusion: note.conclusion, basisFiles: [...note.changedPaths] },
      fileMtimeAt: 'fileMtime' in note ? note.fileMtime : note.updatedAt,
      fileCreatedAt: '2020-01-01T00:00:00.000Z',
    });
  }
  return loadNoteReviewMeta(driftReportOf(notes), async (relPath) => reads.get(relPath) ?? null);
}

function queuePageOf(waitingAnswer: readonly DecisionCardV1[]): DecisionQueueReadV1 {
  return {
    waitingAnswer: [...waitingAnswer],
    answeredPendingApplication: [],
    history: [],
    notices: [],
    counts: { waitingAnswer: waitingAnswer.length, answeredPendingApplication: 0, notices: {} },
    countsComplete: true,
    nextCursor: null,
    sourceCursor: null,
    seenThrough: {},
    displayToken: null,
    capabilities: [],
  } as unknown as DecisionQueueReadV1;
}

function decideRowsOf(waitingAnswer: readonly DecisionCardV1[]) {
  const scope = { projectId: 'p1', workspaceId: 'w1' };
  const nav = adaptNav({ goals: { goals: [] }, lines: { lines: [] } }, null, scope);
  const source: DecideSource = {
    nav,
    scope,
    workspaceRevision: 1,
    queue: [queuePageOf(waitingAnswer)],
    tasks: {},
    selectedGoalId: null,
  };
  const ui: DecideUi = {
    tab: 'open', goalFilter: null, selectedCardKey: null, factsOpen: false, step: null, form: {}, lineKey: null,
  };
  const data = adaptDecide(source, ui);
  return data.sections.find((entry) => entry.name === '要决定')?.rows ?? [];
}

function noteCardOf(noteId: string, label: string, openedAt: string | null = null): DecisionCardV1 {
  const subject = { kind: 'project' as const, projectRef: { projectId: 'p1' } };
  return {
    cardKey: `note-stale:${noteId}`,
    source: {
      kind: 'note_review',
      key: `note-review:${noteId}`,
      subject,
      pins: [{ ref: { aggregateType: 'NoteHead', projectId: 'p1', noteId }, revision: 1 }],
    },
    subject,
    state: 'waiting_answer',
    requestRef: null,
    objects: [{
      kind: 'file',
      workspace: { projectId: 'p1', workspaceId: 'w1' },
      path: `.workbench/notes/understanding/${noteId}.md`,
      digest: null,
      label,
    }],
    options: [],
    answer: null,
    application: null,
    openedAt,
    taskRef: null,
    runRef: null,
    readOnly: false,
    actions: [],
  } as unknown as DecisionCardV1;
}

describe('D01 note_review 真实 adapter 队列链路', () => {
  let repo = '';
  afterEach(async () => {
    if (repo !== '') await rm(repo, { recursive: true, force: true });
    repo = '';
  });

  it('乱序 3 条笔记（含一条无 updatedAt）两次 decisions/queue 的 openedAt 稳定且顺序/标题一一对应', async () => {
    repo = await mkdtemp(join(tmpdir(), 'dsh-ui-d01-'));
    const writeNote = async (relPath: string, note: {
      kind: string; topic: string; conclusion: string; changedPaths: readonly string[]; updatedAt?: string;
    }): Promise<void> => {
      const abs = join(repo, relPath);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, encodeNoteFile({
        anchor: { kind: 'file', path: note.changedPaths[0]! },
        extraAnchors: [],
        kind: note.kind as NoteFileV1['kind'],
        topic: note.topic,
        conclusion: note.conclusion,
        basisFiles: [...note.changedPaths],
        ...(note.updatedAt === undefined ? {} : { updatedAt: note.updatedAt }),
        body: '正文：' + note.conclusion,
      }));
    };
    await writeNote(NOTE_A.path, NOTE_A);
    await writeNote(NOTE_B.path, NOTE_B);
    await writeNote(NOTE_C.path, NOTE_C);
    /* 旧笔记没有 updatedAt：把真实 mtime 钉在历史时刻，证明回退时间来自存储而非请求时刻。 */
    const pinnedMtime = new Date(NOTE_C.fileMtime);
    await utimes(join(repo, NOTE_C.path), pinnedMtime, pinnedMtime);

    const graph = { lintKnowledge: async () => driftReportOf(UNORDERED) } as unknown as WorkbenchGraphService;
    const adapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: 'p1', workspaceId: 'w1', root: repo }],
      workbenchGraph: graph,
    });
    const scope = { projectId: 'p1', workspaceId: 'w1' };
    const readQueue = async (): Promise<DecisionCardV1[]> => {
      const res = await adapter.handleCorePost('decisions/queue', { scope, input: {} });
      expect(res.httpStatus).toBe(200);
      return (res.body as { value: { waitingAnswer: DecisionCardV1[] } }).value.waitingAnswer;
    };

    const wallBefore = new Date().toISOString();
    const first = await readQueue();
    const wallAfter = new Date().toISOString();
    const second = await readQueue();

    const expectedKeys = UNORDERED.map((note) => `note-stale:${note.noteId}`);
    expect(first.map((card) => card.cardKey)).toEqual(expectedKeys);
    expect(second.map((card) => card.cardKey)).toEqual(expectedKeys);

    const expectedOpenedAt = [NOTE_B.updatedAt, NOTE_C.fileMtime, NOTE_A.updatedAt];
    expect(first.map((card) => card.openedAt)).toEqual(expectedOpenedAt);
    expect(second.map((card) => card.openedAt)).toEqual(expectedOpenedAt);
    for (const card of first) {
      expect(card.openedAt).not.toBe(wallBefore);
      expect(card.openedAt).not.toBe(wallAfter);
    }

    const rows = decideRowsOf(first);
    expect(rows.map((row) => row.key)).toEqual(expectedKeys);
    expect(new Set(rows.map((row) => row.label)).size).toBe(UNORDERED.length);
    for (const [index, row] of rows.entries()) {
      const note = UNORDERED[index]!;
      expect(row.label).toContain('注记复核');
      expect(row.label).toContain(note.noteId);
      expect(row.label).not.toBe('注记复核');
      expect(row.view?.path).toBe(`知识库 / ${note.path}`);
      expect(row.time).toBe(localShortAt(expectedOpenedAt[index]!));
    }

    const againRows = decideRowsOf(second);
    expect(againRows.map((row) => row.time)).toEqual(rows.map((row) => row.time));
    /* 笔记结论与依据路径都含“；依据文件变更（”时，真实队列经 NoteHead aggregate 结构化传递，不被路径截断。 */
    const trickyId = 'note-tricky';
    const trickyConclusion = '先验收；依据文件变更后复查';
    const trickyBasisPath = 'docs/说明；依据文件变更（旧版）.md';
    await writeNote(`.workbench/notes/decision/${trickyId}.md`, {
      kind: 'decision',
      topic: '歧义路径回归',
      conclusion: trickyConclusion,
      changedPaths: [trickyBasisPath],
      updatedAt: NOTE_A.updatedAt,
    });
    const trickyGraph = {
      lintKnowledge: async () => ({
        p1Drift: {
          changedBasisNotes: [{
            noteId: trickyId,
            path: `.workbench/notes/decision/${trickyId}.md`,
            kind: 'decision',
            changedPaths: [trickyBasisPath],
          }],
        },
        p0Broken: { brokenAnchors: [] },
      }),
    } as unknown as WorkbenchGraphService;
    const trickyAdapter = new WorkbenchHostAdapter({
      workspaces: [{ projectId: 'p1', workspaceId: 'w1', root: repo }],
      workbenchGraph: trickyGraph,
    });
    const trickyRes = await trickyAdapter.handleCorePost('decisions/queue', { scope, input: {} });
    expect(trickyRes.httpStatus).toBe(200);
    const trickyCards = (trickyRes.body as { value: { waitingAnswer: DecisionCardV1[] } }).value.waitingAnswer;
    const trickyRows = decideRowsOf(trickyCards);
    expect(trickyRows[0]!.label).toBe(`注记复核：笔记「${trickyId}」：${trickyConclusion}`);
  });
});

describe('D01 view-model：结构化标题不依赖易碰撞字符串', () => {
  it('旧格式 label 下两张不同 NoteHead pin 的卡仍分别展示各自 noteId', () => {
    const oldLabel = '笔记依据文件变更（src/shared.ts）';
    const rows = decideRowsOf([
      noteCardOf('note-old-1', oldLabel, NOTE_A.updatedAt),
      noteCardOf('note-old-2', oldLabel, NOTE_A.updatedAt),
    ]);
    expect(rows.map((row) => row.key)).toEqual(['note-stale:note-old-1', 'note-stale:note-old-2']);
    expect(rows[0]!.label).toBe('注记复核：笔记「note-old-1」');
    expect(rows[1]!.label).toBe('注记复核：笔记「note-old-2」');
    expect(rows[0]!.label).not.toBe(rows[1]!.label);
  });

  it('noteId 含 “；依据文件变更” 时也不被截断，摘要仍可安全提取', () => {
    const noteId = 'note；依据文件变更A';
    const label = `笔记「${noteId}」：缓存必须走版本号；依据文件变更（src/core/beta.ts）`;
    const card = noteCardOf(noteId, label, NOTE_B.updatedAt);
    expect(noteReviewNoteIdOf(card)).toBe(noteId);
    expect(noteReviewSummaryFromLabel(label, noteId)).toBe('缓存必须走版本号');
    expect(noteReviewTitleOf(card)).toBe(`注记复核：笔记「${noteId}」：缓存必须走版本号`);
    expect(noteReviewTitleOf(card)).toContain(noteId);
    /* 旧格式与 noteId 耦合的 label 不会被误当成摘要。 */
    expect(noteReviewSummaryFromLabel('笔记依据文件变更（src/shared.ts）', 'note-x')).toBe('');
    expect(noteReviewSummaryFromLabel(`笔记「other」：摘要；依据文件变更（a）`, 'note-x')).toBe('');

    /* 笔记结论自身含“；依据文件变更”字样时，只剥离末尾依据尾缀，不截断正文。 */
    const trickyId = 'note-tricky';
    const trickyConclusion = '先验收；依据文件变更后复查';
    const trickyLabel = `笔记「${trickyId}」：${trickyConclusion}；依据文件变更（src/tricky.ts）`;
    const trickyCard = noteCardOf(trickyId, trickyLabel, NOTE_A.updatedAt);
    expect(noteReviewSummaryFromLabel(trickyLabel, trickyId)).toBe(trickyConclusion);
    expect(noteReviewTitleOf(trickyCard)).toBe(`注记复核：笔记「${trickyId}」：${trickyConclusion}`);

    /* NoteHead aggregate 存在但摘要为空白时，绝不回退去解析 objects[0].label。 */
    const blankAggCard = noteCardOf(trickyId, `笔记「${trickyId}」：不应被回退提取；依据文件变更（src/a.ts）`, NOTE_A.updatedAt);
    blankAggCard.objects.push({
      kind: 'aggregate',
      pin: { ref: { aggregateType: 'NoteHead', projectId: 'p1', noteId: trickyId }, revision: 1 },
      label: '   ',
    });
    expect(noteReviewTitleOf(blankAggCard)).toBe(`注记复核：笔记「${trickyId}」`);
  });
});

describe('D01 辅助函数：稳定时间回退与摘要', () => {
  it('时间回退顺序 updatedAt > 文件 mtime > birthtime > nowIso', () => {
    const opened = '2026-01-01T00:00:00.000Z';
    expect(noteReviewOpenedAtOf(null, opened)).toBe(opened);
    expect(noteReviewOpenedAtOf({ noteId: 'n', path: 'p', kind: 'understanding', topic: '', conclusion: '' }, opened)).toBe(opened);
    expect(noteReviewOpenedAtOf({
      noteId: 'n', path: 'p', kind: 'understanding', topic: '', conclusion: '',
      fileCreatedAt: '2026-01-02T00:00:00.000Z',
    }, opened)).toBe('2026-01-02T00:00:00.000Z');
    expect(noteReviewOpenedAtOf({
      noteId: 'n', path: 'p', kind: 'understanding', topic: '', conclusion: '',
      fileMtimeAt: '2026-01-03T00:00:00.000Z', fileCreatedAt: '2026-01-02T00:00:00.000Z',
    }, opened)).toBe('2026-01-03T00:00:00.000Z');
    expect(noteReviewOpenedAtOf({
      noteId: 'n', path: 'p', kind: 'understanding', topic: '', conclusion: '',
      updatedAt: '2026-01-04T00:00:00.000Z', fileMtimeAt: '2026-01-03T00:00:00.000Z',
      fileCreatedAt: '2026-01-02T00:00:00.000Z',
    }, opened)).toBe('2026-01-04T00:00:00.000Z');
  });

  it('loadNoteReviewMeta 同时携带笔记头与真实文件存储时间，缺 updatedAt 的笔记可稳定回退', async () => {
    const noteMeta = await noteMetaOf(UNORDERED);
    expect(noteMeta.get(NOTE_A.noteId)).toMatchObject({
      updatedAt: NOTE_A.updatedAt,
      fileMtimeAt: NOTE_A.updatedAt,
      conclusion: NOTE_A.conclusion,
    });
    expect(noteMeta.get(NOTE_C.noteId)).toMatchObject({
      fileMtimeAt: NOTE_C.fileMtime,
      conclusion: NOTE_C.conclusion,
    });
    expect(noteMeta.get(NOTE_C.noteId)?.updatedAt).toBeUndefined();
    expect(noteMeta.get(NOTE_C.noteId)?.fileCreatedAt).toBe('2020-01-01T00:00:00.000Z');
  });

  it('摘要截断且带文件名兜底', () => {
    expect(noteReviewSummaryOf(null, '.workbench/notes/understanding/note-alpha.md')).toBe('note-alpha.md');
    const long = '这是一段超过二十四个字符的结论，用来验证复核卡标题会截断并加省略号';
    const summary = noteReviewSummaryOf({
      noteId: 'n', path: 'p', kind: 'understanding', topic: '', conclusion: long,
    }, 'p');
    expect(summary.length).toBeLessThanOrEqual(25);
    expect(summary.endsWith('…')).toBe(true);
  });
});
