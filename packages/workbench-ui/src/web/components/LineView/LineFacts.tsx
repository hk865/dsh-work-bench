import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { HoverBind } from '../HoverCard/index.js';
import { Icon } from '../Icon/index.js';
import type { LineViewModel } from './line-view.js';

/** The 任务 fact: selects the task in the map the page shows, links to the main conversation's task map from a page
 * without one, or is the task's name (and square) where nothing can show it, with why as its title. */
export type LineTaskLink = { kind: 'select'; onSelect(): void } | { kind: 'link'; to: string } | { kind: 'plain'; tip: string };

export type LineFactsProps = {
  view: LineViewModel;
  task: LineTaskLink;
  /** The 状态 fact's card (已请求暂停 · 等安全点), drawn while its button is hovered or focused. */
  arriveCard: ReactNode;
  bindArrive: HoverBind;
  /** Member: a still line's 状态 card (what it waits for, Member:269-273) and the 任务 card (the claimed plan). */
  stateCard?: { card: ReactNode; bind: HoverBind } | null | undefined;
  taskCard?: { card: ReactNode; bind: HoverBind } | null | undefined;
  /** Member: its own facts right after 状态 (职责, 负责范围; Member:287-294), drawn as the line's other facts. */
  leadFacts?: ReadonlyArray<{ k: string; v: ReactNode }> | undefined;
};

/** The line's facts (`div.lv-facts`, Main:1067-1121): 状态, 任务 or 负责, 尝试 and 工作记录, then 正在做 / 原因 /
 * 最近一步. Folded (`.lv-mh.is-folded`) only 状态, 任务 and 尝试 stay (`.is-sum`), on one line without their keys. */
export function LineFacts({ view, task, arriveCard, bindArrive, stateCard, taskCard, leadFacts }: LineFactsProps) {
  const { status } = view;
  const still = <><span className={view.dot} aria-hidden="true"></span><span>{status.word}</span></>;
  const taskBind = taskCard?.bind ?? {};
  return (
    <div className="lv-facts">
      <div className="lv-f is-sum">
        <span className="lv-k">状态</span>
        <span className="lv-v">
          {status.isLive ? <span className="live"><span className="dot s-running" aria-hidden="true"></span>{status.word}</span> : null}
          {status.isAdv ? (
            <button className="btn-text lv-adv" type="button" {...bindArrive}>
              <span className="dot s-running" aria-hidden="true"></span>{status.advText}<Icon name="chevRight" size="xs" />
            </button>
          ) : null}
          {status.isStill && stateCard ? <button className="btn-text lv-adv" type="button" {...stateCard.bind}>{still}</button>
            : status.isStill ? still : null}
        </span>
        {arriveCard}
        {status.isStill ? stateCard?.card : null}
      </div>
      {(leadFacts ?? []).map((fact) => (
        <div className="lv-f" key={fact.k}><span className="lv-k">{fact.k}</span><span className="lv-v">{fact.v}</span></div>
      ))}
      {view.task ? (
        <div className="lv-f is-sum">
          <span className="lv-k">任务</span>
          <span className="lv-v">
            {task.kind === 'select' ? (
              <button className="lv-task" type="button" onClick={task.onSelect} title={view.task.name + ' · 在任务图里看这个任务'}>
                <span className={view.task.sq} aria-hidden="true"></span><span className="nm">{view.task.name}</span>
              </button>
            ) : task.kind === 'link' ? (
              <Link className="lv-task" to={task.to} title={view.task.name + ' · 在主画面的任务图里看这个任务'} {...taskBind}>
                <span className={view.task.sq} aria-hidden="true"></span><span className="nm">{view.task.name}</span>
              </Link>
            ) : (
              <span className="lv-task is-plain" title={task.tip === '' ? view.task.name : view.task.name + ' · ' + task.tip}>
                <span className={view.task.sq} aria-hidden="true"></span><span className="nm">{view.task.name}</span>
              </span>
            )}
          </span>
          {taskCard?.card}
        </div>
      ) : null}
      {view.duty ? <div className="lv-f"><span className="lv-k">负责</span><span className="lv-v">{view.duty}</span></div> : null}
      {view.facts.map((fact) => (
        <div className={'lv-f' + (fact.k === '尝试' ? ' is-sum' : '')} key={fact.k}><span className="lv-k">{fact.k}</span><span className="lv-v">{fact.v}</span></div>
      ))}
      {view.why ? <p className="lv-why"><span className="lv-k">{view.why.k}</span><span>{view.why.v}</span></p> : null}
    </div>
  );
}
