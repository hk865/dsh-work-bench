/**
 * 对话 of the Chain page (Chain spec §2, §6; Chain.dc.html:207-325, `chainDataVals` :2097-2245): each attempt's
 * head row, its continuation brief, the plan it was claimed under, the hosts it reached, its process group and every
 * formal check round. A process group reads its own steps (`useRunSteps`: the first page, 再看 50 步, an open live
 * Run every 5 s from `runningFrom − 1`, and the running command's minutes and 停止, rule Q3); its rows stay this
 * page's one-row-per-step buttons that open a step's detail and its raw record in 轨迹.
 */
import type { MouseEvent } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { Icon, type IconName } from '../../components/Icon/index.js';
import { AttemptSep, SysLine } from '../../components/Conversation/index.js';
import { stepObjClassOf, useRunSteps, type Density } from '../../components/RunBlock/index.js';
import { Code, Markdown } from '../../components/Text/index.js';
import {
  chainStepRowsOf, type ChainAttempt, type ChainBriefRow, type ChainData, type ChainRound, type ChainStepRow, type ChainTraceRecord,
} from '../../view-model/chain.js';
import type { MainRunStepStop } from '../../view-model/main.js';
import { localShortAt } from '../../view-model/task-map.js';

/** One drawn row of a group: a Run step, a check, or a row that does something (再看 50 步, 其余 n 项通过 …). */
type Step = {
  id: string; icon: IconName; verb: string; obj: string; path: boolean; meta: string;
  live: boolean; liveText: string; fail: boolean; rest: boolean;
  detail: string; prose: boolean; rec: string | null; stop: MainRunStepStop | null;
  /** A Run step's kind: a command's object is mono (`stepObjClassOf`). */
  ic?: ChainStepRow['ic'];
  /** The verb is a command: the mono face, cut on one line with the whole on hover; the detail shows it in Code
   * (polish.md R6). */
  code?: boolean;
  /** The bad-first rule of a check round reads these (Chain:2186); `check`: a check's row (its result keeps its room; its
   * reason is in the detail). */
  incomplete?: boolean; review?: boolean; check?: boolean;
  /** A row whose click does this instead of opening a detail. */
  act?: { expanded: boolean; go(): void };
};

export type ThreadUi = { gopen: Readonly<Record<string, boolean>>; sopen: Readonly<Record<string, boolean>>; crest: Readonly<Record<string, boolean>> };
export type ThreadOn = {
  group(id: string, open: boolean): void;
  step(id: string, open: boolean): void;
  rest(id: string, open: boolean): void;
  /** A step's raw record (or a cut thought's 看原始记录): 轨迹 with that row selected. */
  trace(recordId: string | null): void;
  /** A running command's 停止: the task bar's cancel card (a line Run is cancelled as a whole). */
  stop(opener: HTMLElement): void;
};

const STEP_ICON: Record<string, IconName> = { think: 'think', file: 'file', edit: 'edit', cmd: 'cmd', send: 'intervene', more: 'chevDown', less: 'chevUp' };
const bare = { obj: '', path: false, meta: '', live: false, liveText: '', fail: false, rest: false, detail: '', prose: false, rec: null, stop: null };

function StepRow({ step, ui, on }: { step: Step; ui: ThreadUi; on: ThreadOn }) {
  const hasDetail = step.detail !== '' || step.rec !== null || step.code === true;
  const expanded = step.act ? step.act.expanded : hasDetail && ui.sopen[step.id] === true;
  const rec = step.rec;
  return (
    <div className={'step' + (step.fail ? ' is-fail' : '') + (step.live ? ' is-live' : '') + (step.rest ? ' is-rest' : '') + (step.stop ? ' has-stop' : '')}>
      <button className={'stp' + (step.check ? ' is-check' : '')} type="button" aria-expanded={expanded}
        onClick={step.act ? step.act.go : () => { if (hasDetail) on.step(step.id, expanded); }}>
        <Icon name={step.icon} size="sm" />
        <span className={'step-verb' + (step.code ? ' mono' : '')} title={step.code ? step.verb : undefined}>{step.verb}</span>
        {step.obj !== '' ? <><span className="step-dot">·</span><span className={stepObjClassOf(step)}>{step.obj}</span></> : null}
        {step.meta !== '' && !step.live ? <span className="step-meta">{step.meta}</span> : null}
        {step.live ? <span className="step-meta"><span className="live"><span className="dot s-running" aria-hidden="true"></span>{step.liveText}</span></span> : null}
      </button>
      {step.stop ? (
        <button className="btn btn-sm btn-line" type="button" title="取消这次运行"
          onClick={(event: MouseEvent<HTMLButtonElement>) => on.stop(event.currentTarget)}>停止</button>
      ) : null}
      {expanded && !step.act && (step.detail !== '' || step.code) ? (
        <div className={'step-detail' + (step.prose || step.check ? ' is-prose' : '')}>
          {step.code ? <Code text={step.verb} /> : null}
          {step.prose ? <Markdown text={step.detail} className="" /> : step.detail}
        </div>
      ) : null}
      {expanded && !step.act && rec !== null ? (
        <div className="sd-acts"><button className="btn-text" type="button" onClick={() => on.trace(rec)}>在轨迹里看原始记录</button></div>
      ) : null}
    </div>
  );
}

type GroupHead = { id: string; head: string; word?: string; wordCls?: string; tail?: string; t: string; live: boolean };

/** A folding group (Chain:258-300): a process or a check round; 完全展开 draws a process group without its head. */
function Group({ g, steps, open, headless, sentence, ui, on }: {
  g: GroupHead; steps: Step[]; open: boolean; headless: boolean; sentence: boolean; ui: ThreadUi; on: ThreadOn;
}) {
  return (
    <div className="grp" id={g.live ? 'live' : 'g-' + g.id}>
      {headless ? null : (
        <button className={'run' + (open ? ' is-open' : '') + (g.live ? ' is-live' : '')} type="button" title="" aria-disabled="false"
          aria-expanded={open} onClick={sentence ? undefined : () => on.group(g.id, open)}>
          <Icon name="chevRight" size="sm" className="chev" />
          {g.live && !open ? <span className="live"><span className="dot s-running" aria-hidden="true"></span></span> : null}
          <span className={'ellipsis' + (g.live ? ' live-tx' : '')}>{g.head}</span>
          {g.word ? <span className={(g.wordCls ?? 'tx-plain') + ' w'}>{g.word}</span> : null}
          {g.tail ? <span className="tail">{g.tail}</span> : null}
          <span className="t">{g.t}</span>
        </button>
      )}
      {open && steps.length > 0 ? (
        <div className={'steps' + (headless ? ' flat' : '')}>
          {steps.map((step) => <StepRow key={step.id} step={step} ui={ui} on={on} />)}
        </div>
      ) : null}
    </div>
  );
}

/** The process group: the shared steps read, this page's rows. A one-sentence answer is the whole closed group. */
function ProcessGroup({ attempt, run, pageScope, flat, records, ui, on }: {
  attempt: ChainAttempt; run: { scope: CoreScope; ended: boolean } | undefined; pageScope: CoreScope | null;
  flat: boolean; records: readonly ChainTraceRecord[]; ui: ThreadUi; on: ThreadOn;
}) {
  const id = 'att-' + String(attempt.ordinal);
  const open = flat || ui.gopen[id] === true;
  const { view, more } = useRunSteps({
    scope: run?.scope ?? null, pageScope, runRef: attempt.runRef, ended: run?.ended ?? true, open, rawTo: null,
  });
  const proj = view ?? attempt.steps;
  if (proj === null) return null;
  const sentence = proj.sentence !== '';
  const steps: Step[] = sentence ? [] : chainStepRowsOf(proj, attempt.ordinal, records).map((row, index) => ({
    /* A8 (as the line view): only a Work command's 停止, which is this line's cancel card; a query has none here. */
    ...row, icon: STEP_ICON[row.kind] ?? 'file', rest: false, stop: proj.steps[index]?.stop?.kind === 'run' ? proj.steps[index]!.stop : null,
  }));
  if (!sentence && more !== null) steps.push({ ...bare, id: id + '-more', icon: 'chevDown', verb: '再看 50 步', act: { expanded: false, go: more } });
  if (!sentence && proj.thinkTruncated) {
    steps.push({ ...bare, id: id + '-raw', icon: 'chevDown', verb: '看原始记录', act: { expanded: false, go: () => on.trace(null) } });
  }
  return (
    <Group g={{ id, head: sentence ? proj.sentence : proj.head, t: proj.time, live: proj.live }} steps={steps}
      open={open && !sentence} headless={flat} sentence={sentence} ui={ui} on={on} />
  );
}

/** A formal check round (C8): the failing, incomplete and review rows, then 其余 n 项通过 (完全展开: every row). */
function CheckRound({ attempt, round, flat, ui, on }: { attempt: ChainAttempt; round: ChainRound; flat: boolean; ui: ThreadUi; on: ThreadOn }) {
  const id = 'r-' + String(attempt.ordinal) + '-' + String(round.ordinal);
  const rows: Step[] = round.checks.map((check, index) => ({
    ...bare, id: id + '-' + String(index), icon: 'cmd', verb: check.command, code: check.code, obj: check.outcomeWord, detail: check.reason ?? '',
    fail: check.fail, incomplete: check.incomplete, review: check.review, check: true,
  }));
  const bad = rows.filter((row) => row.fail || row.review === true || row.incomplete === true);
  const n = rows.length - bad.length;
  const more = ui.crest[id] === true;
  /* A round whose read failed has no checks: only its head (the board's 还没接通 row is not drawn, ruling 9). */
  const steps = flat || rows.length === 0 ? rows : more
    ? [...rows, { ...bare, id: id + '-less', icon: 'chevUp' as const, verb: '收起通过的 ' + String(n) + ' 项', rest: true,
      act: { expanded: true, go: () => on.rest(id, true) } }]
    : [...bad, { ...bare, id: id + '-rest', icon: 'chevDown' as const, verb: bad.length > 0 ? '其余 ' + String(n) + ' 项通过' : String(n) + ' 项全部通过',
      rest: true, act: { expanded: false, go: () => on.rest(id, false) } }];
  const set = ui.gopen[id];
  const open = set === undefined ? rows.some((row) => row.review === true) : set;
  const tail = '· ' + String(round.pass) + '/' + String(round.total)
    + (round.supersededBy === null ? '' : ' · 已被第 ' + String(round.supersededBy) + ' 轮取代')
    + (round.gapText === '' ? '' : ' · 缺：' + round.gapText);
  const wordCls = round.statusWord === '通过' ? 'tx-satisfied' : round.statusWord === '未通过' ? 'tx-failed' : 'tx-plain';
  return (
    <>
      {round.reverifyText !== '' ? <SysLine icon="checklist" text={round.reverifyText} time="" /> : null}
      <Group g={{ id, head: '正式检查 · 第 ' + String(round.ordinal) + ' 轮 ·', word: round.statusWord, wordCls, tail, t: '', live: false }}
        steps={steps} open={open} headless={false} sentence={false} ui={ui} on={on} />
    </>
  );
}

function Attempt({ attempt, first, run, pageScope, flat, trace, ui, on }: {
  attempt: ChainAttempt; first: boolean; run: { scope: CoreScope; ended: boolean } | undefined; pageScope: CoreScope | null;
  flat: boolean; trace: readonly ChainTraceRecord[]; ui: ThreadUi; on: ThreadOn;
}) {
  const at = attempt.startedAt === null ? '' : localShortAt(attempt.startedAt);
  const head = '第 ' + String(attempt.ordinal) + ' 次尝试 · ' + attempt.statusWord
    + (attempt.outcomeWord === null || attempt.outcomeWord === attempt.statusWord ? '' : ' · ' + attempt.outcomeWord)
    + (at === '' ? '' : ' · ' + at);
  return (
    <>
      {first ? null : <AttemptSep text={'第 ' + String(attempt.ordinal) + ' 次尝试 · 接续'} />}
      {/* The board's `claim` icon is not in its table; it fell back to the file icon (Chain:836). */}
      <SysLine icon="file" text={head} time={at} />
      {attempt.brief !== null ? (
        <div className="lv-brief">
          <SysLine icon="history" text="接续说明：只用已保存的事实组装" />
          <dl className="d-dl">{attempt.brief.rows.map((row, index) => <BriefRow key={index} {...row} />)}</dl>
        </div>
      ) : null}
      {attempt.plan !== '' ? <SysLine icon="checklist" text={attempt.plan} time="" /> : null}
      {attempt.hosts !== '' ? <SysLine icon="cmd" text={'连过的主机：' + attempt.hosts} time="" /> : null}
      <ProcessGroup attempt={attempt} run={run} pageScope={pageScope} flat={flat}
        records={trace.filter((row) => row.runId === attempt.runRef.runId)} ui={ui} on={on} />
      {attempt.rounds.map((round) => <CheckRound key={round.ordinal} attempt={attempt} round={round} flat={flat} ui={ui} on={on} />)}
    </>
  );
}

function BriefRow({ k, v, items }: ChainBriefRow) {
  return (
    <><dt>{k}</dt><dd>{v}{items !== undefined && items.length > 0 ? (
      <ul className="fact-items">{items.map((item, at) => <li key={at} title={item.full}>{item.text}</li>)}</ul>
    ) : null}</dd></>
  );
}

export type ChainThreadProps = {
  data: ChainData;
  runs: ReadonlyMap<string, { scope: CoreScope; ended: boolean }>;
  pageScope: CoreScope | null;
  density: Density;
  ui: ThreadUi;
  on: ThreadOn;
};

/** The attempts, oldest first (the owner's page order, never re-sorted, §2.4). */
export function ChainAttempts({ data, runs, pageScope, density, ui, on }: ChainThreadProps) {
  const flat = density === '完全展开';
  return (
    <>
      {data.archivedText !== '' ? <SysLine icon="history" text={data.archivedText} className="lv-note" /> : null}
      {data.attempts.map((attempt, index) => (
        <Attempt key={attempt.runRef.runId} attempt={attempt} first={index === 0} run={runs.get(attempt.runRef.runId)}
          pageScope={pageScope} flat={flat} trace={data.trace} ui={ui} on={on} />
      ))}
    </>
  );
}
