import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../Button/index.js';
import { keyIs } from '../Help/keys.js';
import { FloatingCard } from '../HoverCard/index.js';
import './map-legend.css';

/** One sample of the upper part: squares or a line, then what it is in a few words. */
export type LegendRow = { sample: ReactNode; text: string };
/** One map's legend: its state squares, its sample rows and the sentences of 怎么读 (folded at first). A map lists only
 * what the level it draws uses (polish 121-178 package 3). */
export type LegendBody = { states: ReadonlyArray<readonly [string, string]>; rows: readonly LegendRow[]; read: readonly string[] };

/** The task states of every task map, most urgent first (kit.css `s-*`). */
export const TASK_STATES: ReadonlyArray<readonly [string, string]> = [
  ['s-decide', '需要你决定'], ['s-failed', '失败'], ['s-blocked', '受阻'], ['s-running', '执行中'], ['s-verifying', '验证中'], ['s-waiting', '已暂停'],
  ['s-claimable', '可领取'], ['s-satisfied', '已满足'], ['s-notyet', '待执行'], ['s-future', '未来意图'], ['s-deferred', '已延后'],
];
/** An architecture map adds the file nobody in this Goal changes. */
export const ARCH_STATES: ReadonlyArray<readonly [string, string]> = [...TASK_STATES, ['s-none', '本目标未改动']];

/** Squares side by side as a sample (`z8` for the compact ones on a branch). */
export const squares = (classes: readonly string[], z = 'z10') => classes.map((cls) => <span key={cls} className={'sq ' + z + ' ' + cls}></span>);
/** What every task tree shares: the hollow squares of what has not started, a group's shades, and what is not drawn. */
export const HOLLOW_ROW: LegendRow = { sample: squares(['s-notyet', 's-claimable', 's-future']), text: '还没开始：空心' };
export const SHADES_ROW: LegendRow = { sample: squares(['s-satisfied', 's-done-2', 's-done-1', 's-pending']), text: '一组：满足了多少' };
export const HOLLOW_READ = '还没开始的任务是空心的：待执行是虚线框，可领取是蓝框，未来意图是粗一点的灰框。';
export const SHADES_READ = '一组的格子：子项都看得见时，按已满足的比例由深到浅，一项都没满足是半填的灰格；收起时显示其中最紧急的状态。';
export const DROPPED_READ = '已取消、已替代的任务不画，只计数。';

/**
 * The 图例 popover of a map's title bar (polish 121-178 package 3, M9): not modal, so it stays open beside the map
 * while the person compares; it closes from its own 关闭, Esc in this map's area (`within`: its pane or page) or with
 * the focus on nothing (not a key someone took, nor an input method's: a card's or the composer's Esc elsewhere on the
 * page is theirs), or the 图例 switch again. Closed by itself, it gives the focus back to what had it when it opened
 * (the switch; a row of a menu that is gone keeps nothing). Above, the squares and the line samples; below, 怎么读,
 * folded at first. `FloatingCard` places it under the end of the bar it is drawn in (the bar is its positioned box),
 * or, with `under`, under the end of the map's tool row that selector names in `within`, over the map, so it covers
 * neither that row nor the side's head (D9). One shell for every map, each with its own body.
 */
export function MapLegend({ body, within, under, onClose }: { body: LegendBody; within?: string | undefined; under?: string | undefined; onClose(): void }) {
  const [reading, setReading] = useState(false);
  const opener = useRef(document.activeElement as HTMLElement | null);
  const own = useRef<HTMLDivElement | null>(null);
  const [row, setRow] = useState<Element | null>(null);
  const live = useRef(onClose);
  live.current = onClose;
  const close = useCallback(() => { live.current(); opener.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const at = event.target as Node;
      if (keyIs('esc', event) && !event.defaultPrevented && (at === document.body || own.current?.closest(within ?? 'body')?.contains(at))) close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close, within]);
  /* the row is found again after each draw: a view switch draws another one */
  useLayoutEffect(() => {
    const found = under === undefined ? null : own.current?.closest(within ?? 'body')?.querySelector(under) ?? null;
    setRow((was) => (was === found ? was : found));
  });
  return (
    <FloatingCard at={null} anchor={row ?? undefined} side="below-end" within={within} className="legend-pop" role="dialog" label="图例">
      <div className="lp-body" ref={own}>
        <div className="lp-head">
          <span className="lp-title">图例</span>
          <Button kind="icon" size="sm" icon="close" onClick={close} aria-label="关闭图例" title="关闭图例" />
        </div>
        {body.states.length > 0 ? (
          <div className="legend lp-states">
            {body.states.map(([cls, word]) => <span key={cls}><span className={'sq z10 ' + cls}></span>{word}</span>)}
          </div>
        ) : null}
        {body.rows.length > 0 ? (
          <div className="lp-rows">
            {body.rows.map((row) => <div key={row.text} className="lp-row"><span className="lp-sample">{row.sample}</span><span>{row.text}</span></div>)}
          </div>
        ) : null}
        {body.read.length > 0 ? (
          <>
            <button className="btn-text lp-read" type="button" aria-expanded={reading} onClick={() => setReading(!reading)}>怎么读</button>
            {reading ? <div className="lp-text">{body.read.map((line) => <p key={line}>{line}</p>)}</div> : null}
          </>
        ) : null}
      </div>
    </FloatingCard>
  );
}

/** The right panel's maps (Main, Decide): a task tree, or an architecture tree with its 当前工作 squares. */
export function thumbLegendOf(map: 'task' | 'arch', workScope = false): LegendBody {
  if (map === 'task') {
    return { states: TASK_STATES, rows: [HOLLOW_ROW, SHADES_ROW], read: [HOLLOW_READ, SHADES_READ,
      '树只按阶段分组，不画依赖；依赖和关键路径在大窗格的 DAG 里。', DROPPED_READ, '悬停看信息卡，点一下看详情，双击固定，右键新标签打开。'] };
  }
  return {
    states: ARCH_STATES,
    rows: workScope ? [{ sample: squares(['s-satisfied', 's-pending', 's-none'], 'z8'), text: '当前工作：这一层其余的节点' }] : [],
    read: ['文件的格子是改它的任务的状态；收起的一组显示其中最紧急的状态。',
      ...(workScope ? ['当前工作：分支上的小格子是这一层其余的节点，悬停看名字和状态，点一下画出它的路径。'] : []),
      '悬停看信息卡，点一下看详情，双击固定，右键新标签打开。'],
  };
}
