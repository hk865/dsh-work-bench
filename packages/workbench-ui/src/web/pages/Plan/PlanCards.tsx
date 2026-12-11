/**
 * The three cards only the Plan page draws (Plan spec §2): the goal conflict (Plan:370-401, `planConflictVals`
 * :6130-6165), the goal-card draft (Plan:404-496, `planGoalCardVals` :5966-6015) and the plan card (Plan:499-604,
 * `planCardVals` :6018-6126). Their words, classes and aria are the board's; the board's 还没接通 parts (范围 / 约束
 * 明细, 风险, the sample's delta jumps) are not drawn (ruling 9). The page owns the open sections and the picks.
 */
import { AutonomyMenu } from '../../components/AutonomyMenu/AutonomyMenu.js';
import { FactValue } from '../../components/DecisionCard/index.js';
import { Icon } from '../../components/Icon/index.js';
import { Markdown } from '../../components/Text/index.js';
import { goalQuoteOf } from '../../view-model/text.js';
import type { DecideRow } from '../../view-model/decide.js';
import type { PlanDoc, PlanGoalCard } from '../../view-model/plan.js';
import { adoptEnabled, type AdoptStatus } from './readopt.js';

/** The change row's mark, as the frozen plan board draws it (Plan:1502): one symbol, never the contract's word. */
const DELTA_MARK = { changed: '~', cancelled: '−', superseded: '→' } as const;

const radioOf = (on: boolean, title: string, onPick: () => void) => (
  <button className="opt-top" type="button" role="radio" aria-checked={on} onClick={onPick}>
    <span className="radio" aria-hidden="true"></span>
    <span className="opt-title">{title}</span>
  </button>
);

export type ConflictCardProps = {
  row: DecideRow;
  picked: string | null;
  onPick(id: string): void;
  onAsk(): void;
  onLocate(): void;
  onGo(): void;
  /** 这张卡最近一次写失败的句子（卡内可见），以及已答待落实的提示与在途态。 */
  error?: string | null;
  application?: string | null;
  busy?: boolean;
};

/** §2.6: the conflict card from the Goal's own `goal_conflict` queue row. */
export function ConflictCard({ row, picked, onPick, onAsk, onLocate, onGo, error = null, application = null, busy = false }: ConflictCardProps) {
  const card = row.card;
  const files = (card?.objects ?? []).filter((object) => (object as { kind?: string }).kind === 'file');
  const off = picked === null || busy || application !== null;
  /* the tip is the card's own (decide.ts:974-976), never a second wording */
  const tip = row.view?.acts.find((act) => act.key === 'locate')?.tip ?? '';
  return (
    <section className="plan" aria-label={row.label}>
      <div className="plan-head">
        <span className="ttl">{row.label}</span>
        <span className="scope">{'重叠 ' + String(files.length) + ' 个文件'}</span>
        <span className="st">要决定</span>
      </div>
      <div className="opts no-key" role="radiogroup" aria-label="怎么处理冲突">
        {(row.view?.options ?? []).map((option) => (
          <div className={'opt' + (picked === option.id ? ' is-on' : '')} key={option.id}>
            {radioOf(picked === option.id, option.label, () => onPick(option.id))}
            {/* what the answer does (3a-8), the same words as 需要你决定 and the Goals page */}
            {picked === option.id ? <div className="opt-body"><p className="opt-how">{option.how}</p></div> : null}
          </div>
        ))}
      </div>
      <div className="plan-foot">
        <button className="btn" type="button" onClick={onAsk}><Icon name="talk" size="sm" />问秘书</button>
        <span className="note"></span>
        <button className="btn" type="button" onClick={onLocate} title={tip} aria-disabled="false">在架构图里看</button>
        <button className={'btn btn-primary' + (off ? ' is-off' : '')} type="button" onClick={onGo} aria-disabled={off}>确定</button>
      </div>
      {application !== null ? <p className="dc-line">{application}</p> : null}
      {error !== null ? <p className="dc-line"><span className="tx-failed">{error}</span></p> : null}
    </section>
  );
}

export type GoalDraftCardProps = {
  draft: NonNullable<PlanGoalCard['draft']>;
  /** 验收's 另 n 条 open. */
  accOpen: boolean;
  onAcc(): void;
  menuOpen: boolean;
  onMenu(open: boolean): void;
  onIterate(): void;
  onConfirm(): void;
};

/** §2.7: 目标 · 范围 · 约束 · 验收 · 自治档位 of the newest round's first unconfirmed draft. */
export function GoalDraftCard({ draft, accOpen, onAcc, menuOpen, onMenu, onIterate, onConfirm }: GoalDraftCardProps) {
  const rest = draft.completion.slice(1);
  const from = draft.fromGoal;
  const note = from === null ? '确认后秘书出方案；方案采用前不改项目代码。'
    : '这是加在已完成的' + goalQuoteOf(from) + '上的工作，要确认成一个接续的新目标；原目标的完成不变。确认后秘书出方案；方案采用前不改项目代码。';
  return (
    <section className="plan" aria-label="目标卡">
      <div className="plan-head">
        <span className="ttl">目标卡</span>
        <span className="st">待确认</span>
      </div>
      <dl className="gc">
        <dt>目标</dt>
        {/* the whole Goal as it will be confirmed: what the person checks here (polish.md “文字件”: 目标全文按 Markdown) */}
        <dd><Markdown text={draft.objective} className="gc-goal" /></dd>
        <dt>范围</dt>
        <dd><span>—</span></dd>
        <dt>约束</dt>
        <dd><span className="gc-line"><span>—</span><span className="gc-val"></span></span></dd>
        <dt>验收</dt>
        <dd>
          <span>{draft.completion[0] ?? ''}</span>
          {accOpen ? <ul className="gc-list">{rest.map((item, index) => <li key={index}>{item}</li>)}</ul> : null}
          <button className={'btn-text xp-t' + (accOpen ? ' is-open' : '')} type="button" onClick={onAcc} aria-expanded={accOpen}>
            {accOpen ? '收起' : '另 ' + String(rest.length) + ' 条'}
            <Icon name="chevRight" size="xs" className="chev" />
          </button>
        </dd>
        <dt>自治档位</dt>
        <dd>
          {/* The draft's level only: another level is the draft's to change (在对话里修改), so it is off here. */}
          <AutonomyMenu label={draft.autonomyText} desc="采用方案后，哪些事自动进行、哪些事问你" note={draft.autoNote} error={null}
            open={menuOpen} onOpenChange={onMenu} onPick={() => onMenu(false)}
            items={draft.choices.map((choice) => ({ value: choice.key, label: choice.label, desc: choice.desc, on: choice.on, off: !choice.on,
              tip: choice.on ? choice.desc : '目标卡还没确认，档位跟着草稿走；要换，点‘在对话里改’请秘书改草稿' }))} />
          <span className="gc-note"></span>
        </dd>
      </dl>
      <div className="plan-foot">
        <span className="note">{note}</span>
        <button className="btn" type="button" onClick={onIterate} title="在输入框里写要改的地方，发出后生成新的一版"><Icon name="talk" size="sm" />在对话里修改</button>
        <button className="btn btn-primary" type="button" onClick={onConfirm}>确认目标卡</button>
      </div>
    </section>
  );
}

export type PlanCardProps = {
  doc: PlanDoc;
  /** The option key the person previewed before any selection (A, B…). */
  pick: string | null;
  /** 任务 / 检查 open. */
  sections: Readonly<Record<string, boolean>>;
  onSection(key: 'tasks' | 'checks'): void;
  /** The Tasks the right panel's map draws; only those jump there (B3). */
  mapTaskIds: readonly string[];
  /** "采用中…" while a stopping adoption waits; the person's click must not send another `plans/apply`. */
  adoptNote: string;
  /** 结构化等待状态：只有 `waiting` / `readopting` 禁用按钮，`manual_retry` 重新开放。 */
  adoptStatus: AdoptStatus;
  onPick(index: number, key: string): void;
  onIterate(key: string): void;
  onAdopt(): void;
  onTask(taskId: string): void;
  onHover(taskId: string | null): void;
};

/** §2.8: the round's ideas as options; the body, status and checks are the candidate's. */
export function PlanCard({ doc, pick, sections, onSection, mapTaskIds, adoptNote, adoptStatus, onPick, onIterate, onAdopt, onTask, onHover }: PlanCardProps) {
  const keys = doc.ideas.map((_, index) => String.fromCharCode(65 + index));
  const selected = doc.selectedIndex;
  const preview = pick !== null && keys.includes(pick) ? pick : keys[0] ?? 'A';
  const shownKey = selected === null ? preview : keys[selected] ?? preview;
  const previewAt = selected === null ? keys.indexOf(preview) : -1;
  const proposal = doc.proposal;
  const issues = proposal === null ? 0 : proposal.issues.length;
  const waiting = !adoptEnabled(adoptStatus);
  const adoptable = doc.live && proposal !== null && issues === 0 && !waiting;
  const retry = adoptStatus === 'manual_retry';
  const taskCount = doc.tasks.reduce((sum, group) => sum + group.items.length, 0);
  const onMap = (id: string) => id !== '' && mapTaskIds.includes(id);
  const hover = (id: string) => ({ onMouseEnter: () => onHover(id), onMouseLeave: () => onHover(null), onFocus: () => onHover(id), onBlur: () => onHover(null) });
  const section = (key: 'tasks' | 'checks', label: string) => {
    const open = sections['p:' + key] === true;
    return (
      <div className={'xp-sec' + (open ? ' is-open' : '')} key={key}>
        <button className={'xp-b' + (open ? ' is-on is-open' : '')} type="button" onClick={() => onSection(key)} aria-expanded={open} title="" aria-disabled="false">
          {label}
          <Icon name="chevRight" size="xs" className="chev" />
        </button>
        {open && key === 'tasks' ? (
          <div className="xl" aria-label="任务">
            {doc.tasks.map((group, index) => [
              <span className="k" key={'k' + String(index)}>{group.name}</span>,
              <span className="d-items" key={'v' + String(index)}>
                {group.items.map((item) => {
                  const on = onMap(item.taskId);
                  return (
                    <button key={item.taskId} className={'d-item' + (on ? '' : ' is-off')} type="button" onClick={on ? () => onTask(item.taskId) : undefined}
                      {...(on ? hover(item.taskId) : {})} title={on ? '' : '任务图里没有它：还没采用，或已取消、已被替代'} aria-disabled={!on}>
                      <span className="sq z8 s-future" aria-hidden="true"></span>{item.name}
                    </button>
                  );
                })}
              </span>,
            ])}
          </div>
        ) : null}
        {open && key === 'checks' ? (
          <div className="xl" aria-label="检查">
            {doc.checks.map((check, index) => [<span className="k" key={'k' + String(index)}>{check.k}</span>, <span key={'v' + String(index)}>{check.v}</span>])}
          </div>
        ) : null}
      </div>
    );
  };
  return (
    <section className="plan" aria-label="方案">
      <div className="plan-head">
        <span className="ttl">方案</span>
        <span className="scope">{String(doc.ideas.length) + ' 个方案'}</span>
        <span className={'st' + (doc.error ? ' is-off' : '')} title={doc.error ? '还没接通' : ''} aria-disabled={doc.error}>{doc.stText}</span>
      </div>
      {doc.hasDelta ? (
        <div className="pd">
          <p className="pd-h">这一版改了什么</p>
          <ul className="plan-delta" aria-label="这一版改了什么">
            {doc.delta.map((row, index) => (
              <li key={String(index) + row.ref}>
                <span className="dm">{DELTA_MARK[row.dm]}</span>
                {onMap(row.ref)
                  ? <button className="pd-ref" type="button" onClick={() => onTask(row.ref)} {...hover(row.ref)} title="" aria-disabled="false">{row.text}</button>
                  : <span>{row.text}</span>}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="opts" role="radiogroup" aria-label="选一个方案">
        {doc.ideas.map((idea, index) => {
          const key = keys[index]!;
          const on = selected === index;
          const keyed = <><span className="radio" aria-hidden="true"></span><span className="opt-key">{key}</span><span className="opt-title">{idea.title}</span><span className="opt-est"></span></>;
          return (
            <div className={'opt' + (on ? ' is-on' : '')} key={key}>
              {doc.selectable
                ? <button className="opt-top" type="button" role="radio" aria-checked={on} onClick={() => onPick(index, key)}>{keyed}</button>
                : <div className="opt-top ro">{keyed}</div>}
              {on || index === previewAt ? (
                <div className="opt-body">
                  <Markdown text={idea.detail} className="opt-how" />
                  {on && doc.facts.length > 0 ? (
                    <dl className="opt-kv">{doc.facts.map((fact, i) => [<dt key={'k' + String(i)}>{fact.k}</dt>, <dd key={'v' + String(i)}><FactValue row={fact} /></dd>])}</dl>
                  ) : null}
                  <div className="xp" role="group" aria-label="方案细节">
                    {index === previewAt ? null : [section('tasks', '任务 ' + String(taskCount)), section('checks', '检查 ' + String(doc.checks.length))]}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {doc.foot ? (
        <div className="plan-foot">
          <span className="note">{adoptNote}</span>
          <button className="btn" type="button" onClick={() => onIterate(shownKey)} title="在输入框里写要改的地方，发出后生成新的一版，只改这一个方案">
            <Icon name="talk" size="sm" />在对话里修改
          </button>
          <button className={'btn btn-primary' + (adoptable ? '' : ' is-off')} type="button" onClick={adoptable ? onAdopt : undefined}
            title={doc.stale ? doc.staleText : retry ? '自动再采用已试过，可以手动再试一次' : waiting ? '采用中，停下后自动再采用' : adoptable || (proposal !== null && issues > 0) ? '' : '还没接通'}
            aria-disabled={!adoptable}>
            {retry ? '手动重试采用 ' + shownKey : '采用方案 ' + shownKey}
          </button>
        </div>
      ) : null}
    </section>
  );
}
