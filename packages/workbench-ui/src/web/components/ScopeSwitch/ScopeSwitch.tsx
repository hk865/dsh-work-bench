import type { ArchitectureWorkScopeV1 } from '@dsh-workbench/workbench-contracts/architecture-search';
import { FullPageLink } from '../FullPageLink/index.js';
import { Seg } from '../Seg/index.js';

export type ScopeSwitchProps = {
  value: 'work' | 'all';
  onChange(value: 'work' | 'all'): void;
  /** 正在处理 n 个文件，在 m 个模块 (current work only), or null; cut short, its whole in the hover (polish rule 1). */
  note: string | null;
  /** The full architecture page; null while the big pane beside the conversation already shows it. */
  archTo: string | null;
  /** 当前工作's title when the page draws something else there (Done: the files its delivery changed). */
  workTitle?: string | undefined;
};

const OPTIONS = [
  { value: 'work' as const, label: '当前工作', title: '只画正在处理的文件的路径；每一层其余的节点折叠成分支上的小格子和一行说明' },
  { value: 'all' as const, label: '全部', title: '整棵树：每个模块一条分支' },
];

/** 正在处理 n 个文件，在 m 个模块 from the work read's own counts, the number the architecture page shows (polish 121-178
 * package 3); the files this map does not hold are said apart. */
export function workNoteOf(work: Pick<ArchitectureWorkScopeV1, 'files' | 'counts'>, onMap: (path: string) => boolean): string {
  const off = work.files.filter((file) => !onMap(file.path)).length;
  if (!work.counts.files && !work.counts.modules) return '当前没有正在处理的文件';
  return '当前工作涉及 ' + String(work.counts.modules) + ' 个模块、' + String(work.counts.files) + ' 个文件'
    + (off > 0 ? '，其中 ' + String(off) + ' 个不在架构图里' : '');
}

/** The architecture map's range (Main.dc.html:1469-1481): current work or the whole tree, and 完整架构图. */
export function ScopeSwitch({ value, onChange, note, archTo, workTitle }: ScopeSwitchProps) {
  const options = workTitle === undefined ? OPTIONS : [{ ...OPTIONS[0]!, title: workTitle }, OPTIONS[1]!];
  return (
    <div className="pscope">
      <Seg label="显示范围" value={value} options={options} onChange={onChange} />
      {note ? <span className="note" title={note}>{note}</span> : null}
      {archTo !== null ? <FullPageLink to={archTo} title="分层的模块图：模块之间的依赖和数据流，可以逐层进入">完整架构图</FullPageLink> : null}
    </div>
  );
}
