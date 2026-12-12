/**
 * What the node review card shows of its first pending node (121-45, 121-173, 截图审裁定乙 2/3/7; Main:4616-4685):
 * the words, the files with their change counts, whether the read is still on its way or failed, the note's label
 * and the secretary's draft. Pure: the page passes the card's view, the Goals it knows and the files it last sent.
 */
import type { TaskTriple } from '@dsh-workbench/workbench-contracts/dispatch';
import { nodeDoneTitleOf, type DecideCard } from '../../view-model/decide.js';

export type NodeReviewFile = { path: string; name: string; dir: string; lines: string; changed: boolean; note: string };

export type NodeReviewFacts = {
  title: string;
  line: string;
  /** The head's path: the node's name, or the Goal's name while the node is not read ('' when unknown). */
  path: string;
  files: NodeReviewFile[];
  /** Some file changed since the person last sent this node: the note was written for the older content. */
  changed: boolean;
  /** Every file is as the last commit has it: nothing to commit, the button says 认可. */
  allClean: boolean;
  /** No pending row came back (still on its way, failed, or nothing waits any more). */
  readFailed: boolean;
  /** Why the row is missing, with its 重试; '' while the read is still on its way. */
  readError: string;
  noteLabel: string;
  /** The secretary's ready draft, the note's starting text. */
  draft: string;
  next: string;
  taskRef: TaskTriple | null;
  /** The files and blobs a commit or acknowledgement says were reviewed. */
  reviewed: Array<{ path: string; blob: string | null }>;
};

export type NodeReviewGoal = { goalId: string; name: string; ordinal: number | null };

export function nodeReviewFactsOf(
  card: Pick<DecideCard, 'nodeReview' | 'nodeReviewNext' | 'goalId'>,
  goals: ReadonlyArray<NodeReviewGoal>,
  projectId: string,
  sent: ReadonlyArray<{ path: string; blob: string | null }> | null,
): NodeReviewFacts {
  const read = card.nodeReview ?? null;
  const row = read?.row ?? null;
  const byId = new Map(goals.map((goal) => [goal.goalId, goal]));
  const goal = byId.get(card.goalId) ?? null;
  const states = read?.files ?? [];
  const files = (row?.files ?? []).map((file): NodeReviewFile => {
    const found = states.find((entry) => entry.path === file.path);
    const lines = found === undefined || found.state === 'unknown' ? '改动暂时读不到'
      : found.state === 'clean' ? '和最近一次提交一样'
        : found.lines ? '+' + String(found.lines.added) + ' −' + String(found.lines.deleted) : '改动数暂时读不到';
    const note = file.sharedWithGoalRefs.map((ref) => {
      const other = byId.get(ref.goalId);
      return other && other.ordinal !== null ? '目标 ' + String(other.ordinal) + ' 也在改' : '别的目标也在改';
    }).join('、');
    const slash = file.path.lastIndexOf('/');
    const before = sent?.find((entry) => entry.path === file.path);
    return {
      path: file.path, name: slash < 0 ? file.path : file.path.slice(slash + 1), dir: slash < 0 ? '' : file.path.slice(0, slash),
      lines, note, changed: sent !== null && (before === undefined || before.blob !== file.blob),
    };
  });
  const loading = row === null && read?.loading === true;
  const draft = row?.draft ?? null;
  const count = String(files.length);
  const name = row === null ? '' : row.task.title || row.task.taskId;
  return {
    title: row !== null ? nodeDoneTitleOf(row.task)
      : goal && goal.ordinal !== null ? '目标 ' + String(goal.ordinal) + ' 有一步做完了，等你审' : '有一步做完了，等你审',
    line: loading ? '正在读这一步的改动…' : row === null ? ''
      : read!.reducedAtText + ' 做完，改动 ' + count + ' 个文件；平台只提交下面这 ' + count + ' 个文件，不推送',
    path: row === null ? goal?.name ?? '' : name,
    files,
    changed: files.some((file) => file.changed),
    allClean: row !== null && row.files.length > 0
      && row.files.every((file) => states.find((entry) => entry.path === file.path)?.state === 'clean'),
    readFailed: row === null,
    readError: row !== null || loading ? ''
      : read?.error ? '读不到这一步的改动：' + read.error : '这一步已经不在等你审了，重读一下。',
    noteLabel: draft?.status === 'ready' ? '提交说明 · 秘书 ' + read!.draftAtText + ' 写的，可以改'
      : draft?.status === 'drafting' ? '提交说明 · 秘书在写，写好会换掉你还没改的字'
        : draft?.status === 'failed' ? '提交说明 · 秘书没写成，你自己写一句。' : '提交说明',
    draft: draft?.status === 'ready' ? draft.text ?? '' : '',
    next: card.nodeReviewNext ? '还有「' + card.nodeReviewNext + '」等你审……审完这个就轮到它' : '',
    taskRef: row === null ? null : { projectId, goalId: card.goalId, taskId: row.task.taskId },
    reviewed: (row?.files ?? []).map((file) => ({ path: file.path, blob: file.blob })),
  };
}
