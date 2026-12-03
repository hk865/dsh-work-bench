import { fmtCount } from '../view-model/text.js';
import type { MapNode, MapSource } from './tree.js';

const CJK = /[　-鿿＀-￯]/;
const ALERT: ReadonlyArray<[string, string]> = [['decide', '需要你决定'], ['failed', '失败'], ['blocked', '受阻']];

const alertWords = (rest: readonly MapNode<MapSource>[]): string[] => ALERT
  .map(([st, word]): [string, number] => [word, rest.reduce((a, k) => a + (k.cnt[st] ?? 0), 0)])
  .filter(([, c]) => c > 0)
  .map(([word, c]) => word + ' ' + c);

/** The width of a line in the right panel: CJK and full-width 1 em, the rest about .55 em. */
export function panelTextWidth(text: string, px = 12): number {
  return [...text].reduce((a, ch) => a + (CJK.test(ch) ? px : px * 0.55), 0);
}

const TASK_UNIT: Readonly<Record<string, string>> = { goal: '个目标', stage: '个阶段', batch: '个批次', task: '个任务' };

/**
 * The task thumbnail's line for one level's compact squares: "另 7 个阶段，412 个任务 · 需要你决定 3".
 * When it would not fit `room` px the task count goes; the attention words stay.
 */
export function taskRestLine(rest: readonly MapNode<MapSource>[], hasPath: boolean, room?: number): string {
  const leaf = (k: MapNode<MapSource>): boolean => k.kids.length === 0;
  const kind = rest[0]?.kind ?? '';
  const unit = rest.every(leaf) ? '个任务' : rest.every((k) => k.kind === kind) && TASK_UNIT[kind] !== undefined ? TASK_UNIT[kind] : '组';
  const alert = alertWords(rest);
  const head = (hasPath ? '另 ' : '') + rest.length + ' ' + unit;
  const tasks = rest.reduce((a, k) => a + (leaf(k) ? 1 : k.leaves), 0);
  const taskTxt = rest.every(leaf) ? '' : '，' + fmtCount(tasks) + ' 个任务';
  const tail = alert.length > 0 ? ' · ' + alert.join(' · ') : '';
  return room !== undefined && room !== 0 && taskTxt !== '' && panelTextWidth(head + taskTxt + tail) > room ? head + tail : head + taskTxt + tail;
}

const ARCH_UNIT: Readonly<Record<string, string>> = { module: '模块', sub: '子模块', dir: '文件夹', file: '文件' };

/**
 * The architecture map's line for one level's compact squares (DESIGN §7.7):
 * "另 3 个模块，15 个文件，本目标未改动 · 受阻 1". When it would not fit
 * `room` px the file count goes; the attention words stay.
 */
export function archRestLine(rest: readonly MapNode<MapSource>[], hasPath: boolean, room?: number): string {
  const kind = rest[0]?.kind ?? '';
  const noun = (k: MapNode<MapSource>): string => ARCH_UNIT[k.kind] ?? '项';
  const unit = rest.every((k) => noun(k) === noun(rest[0]!)) ? noun(rest[0]!)
    : rest.every((k) => k.kind === 'sub' || k.kind === 'dir') ? '组' : '项';
  const files = rest.reduce((a, k) => a + k.leaves, 0);
  const touched = rest.reduce((a, k) => a + k.touched, 0);
  const alert = alertWords(rest);
  const head = (hasPath ? '另 ' : '') + rest.length + ' 个' + unit;
  const fileTxt = kind === 'file' ? '' : '，' + fmtCount(files) + ' 个文件';
  const tail = (touched > 0 ? '' : '，本目标未改动') + (alert.length > 0 ? ' · ' + alert.join(' · ') : '');
  const width = [...(head + fileTxt + tail)].reduce((a, ch) => a + (CJK.test(ch) ? 12 : 6.6), 0);
  return room !== undefined && room !== 0 && fileTxt !== '' && width > room ? head + tail : head + fileTxt + tail;
}
