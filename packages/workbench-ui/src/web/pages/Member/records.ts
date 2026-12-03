/**
 * The right panel's rows from the line's groups (Member.dc.html:2630-2687): each group is one Task of the line, its
 * rows the Runs, your direct interventions, the copies (indented) and the continuation brief. A row's id is
 * `<group key>:<index>`, the one the detail and 在中间查看 use.
 */
import type { MemberItem, MemberLine, MemberRecordGroup } from '../../view-model/member.js';

/** The groups with the continuation brief as the line's own Task's last row (member.ts `recordsOf`, which the shared
 * line read gives no brief). */
export function groupsOf(line: MemberLine, brief: Array<{ k: string; v: string }> | null): MemberRecordGroup[] {
  if (brief === null) return line.groups;
  const task = line.taskRef;
  const key = task === null ? 'line' : task.projectId + '/' + task.goalId + '/' + task.taskId;
  const item: MemberItem = { kind: 'brief', rows: brief };
  return line.groups.map((group) => (group.key === key ? { ...group, rows: [...group.rows, item] } : group));
}

/** `title`: a message's whole text behind its first line. */
export type PanelRow = { id: string; kid: boolean; name: string; sub: string; meta: string; item: MemberItem; title?: string };

export function panelRowsOf(group: MemberRecordGroup): PanelRow[] {
  return group.rows.flatMap((item, index): PanelRow[] => {
    const id = group.key + ':' + String(index);
    switch (item.kind) {
      case 'sep': case 'day': return [];
      case 'run': return [{ id, kid: false, name: '工作记录 · ' + item.head, sub: item.word, meta: item.at, item }];
      case 'ask': return [{ id, kid: true, name: item.question, sub: '咨询 · ' + (item.answer === null ? '正在回答' : '已回答'), meta: item.at, item }];
      case 'message': return [{ id, kid: false, name: item.voice.line, sub: item.voice.from, title: item.voice.text, meta: item.at, item }];
      case 'brief': return [{ id, kid: false, name: '接续说明', sub: '', meta: '', item }];
      default: return [{ id, kid: false, name: item.text, sub: '', meta: item.at, item }];
    }
  });
}

/** The squares' state class (`sqAt`, Member:1709): a task not started yet is hollow. */
export const sqAt = (st: string) => 's-' + (st === 'pending' || st === '' ? 'notyet' : st);
