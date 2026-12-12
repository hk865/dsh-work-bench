/**
 * The Member page's pure lifecycle rules (boot `archiveResponsibilities`, boot.ts:6065-6082; Member.dc.html
 * `archivePrompt` :2320-2330 and `reactivationExplanation` :2332-2340), with the same words. Ruling 9: the archive
 * card's 交给… / 转给… were never connected, so only 放下 and 取消等待 are drawn.
 */
import type { SessionWorkLink } from '@dsh-workbench/workbench-contracts/core/session';
import type { ArchiveTaskChoiceV1, ArchiveWaitChoiceV1 } from '@dsh-workbench/workbench-contracts/core/session-archive';
import type { MemberLine } from '../../view-model/member.js';

export type ArchiveTask = { name: string; choice: ArchiveTaskChoiceV1 };

/** What the archive card asks about, from the reads made when 归档 is clicked. */
export type ArchiveDraft = {
  tasks: ArchiveTask[];
  wait: ArchiveWaitChoiceV1 | null;
  running: boolean;
  unknownStopped: boolean;
  secretary: boolean;
};

/** The open responsibilities the archive drops: a task not done, a module an executor keeps, other work. */
export function archiveResponsibilities(line: MemberLine, links: readonly SessionWorkLink[]): ArchiveTask[] {
  const tasks: ArchiveTask[] = [];
  for (const { ref, until } of links) {
    if (until !== null || ref.relation !== 'responsible') continue;
    const target = ref.target;
    if (target.kind === 'goal' || target.kind === 'project') continue;
    if (target.kind === 'module' && line.duty.code !== 'executor') continue;
    let name = target.kind === 'module' ? '它维护的模块' : '一项工作';
    if (target.kind === 'task') {
      const brief = line.responsibleNow.find(({ task }) => task.projectId === target.ref.projectId
        && task.goalId === target.ref.goalId && task.taskId === target.ref.taskId);
      if (brief?.phase === 'satisfied' || brief?.disposition === 'cancelled' || brief?.disposition === 'superseded') continue;
      name = brief?.title || '一项任务';
    }
    tasks.push({ name, choice: { target, disposition: { kind: 'drop' } } });
  }
  return tasks;
}

/** The archive card: one choice per responsibility (放下) and per open wait (取消等待), then what will happen. */
export function archivePromptOf(draft: ArchiveDraft): { choices: Array<{ name: string; selected: string }>; details: string[] } {
  const choices = draft.tasks.map((task) => ({ name: task.name, selected: '放下' }));
  if (draft.wait !== null) choices.push({ name: '它在等回复', selected: '取消等待' });
  const details: string[] = [];
  if (draft.tasks.length > 0) details.push('放下后任务还在，等重新派工。');
  if (draft.secretary) details.push('归档后，它没办完的请求等平台另派一位秘书接手。');
  if (draft.running) details.push('它正在跑，会先停下（归档中 · 停止中），停下后再归档。');
  if (draft.unknownStopped) details.push('这次执行的结果未知，归档会把它认定为已停下。');
  details.push('归档不删除历史，原历史仍可读、可以问一问。');
  return { choices, details };
}

/** Under an archived line: whether 重新启用 can bring it back, or why not (截图审裁定乙 1). */
export function reactivationExplanation(line: MemberLine): string {
  const control = line.controls.find((entry) => entry.kind === 'reactivate');
  if (control?.availability === 'available') return '可以重新启用：它回到活跃的工作线里，原来的工作记录接着用。';
  if (control?.reasonCode !== 'reactivate_refused_retired') return '';
  const status = line.status;
  const reason = status.railWord.startsWith('已退役 · ') ? status.railWord.split(' · ')[1] ?? '' : '';
  const hasReason = reason !== '' && reason !== status.word && reason !== '待核对' && reason !== '停止中';
  return '不能重新启用' + (hasReason ? '：' + reason : '') + '。';
}
