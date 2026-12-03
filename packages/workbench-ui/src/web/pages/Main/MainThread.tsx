import { Fragment, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { pageTextOf } from '../../api/error-text.js';
import { ReadColumn } from '../../components/AppShell/index.js';
import { AgentProse, FoldRow, SysLine, UserBubble, useStickToBottom } from '../../components/Conversation/index.js';
import { useWithdrawCheck } from '../../components/DecisionCard/index.js';
import { keysText } from '../../components/Help/index.js';
import { Icon } from '../../components/Icon/index.js';
import { densityFlags, type Density } from '../../components/RunBlock/index.js';
import { ConnectionNote } from '../../components/status/ConnectionNote.js';
import { PageLoading } from '../../components/status/PageStates.js';
import type { MainData, MainFoldAct, MainFoldRow, MainLogRow } from '../../view-model/main.js';
import type { NavLine } from '../../view-model/nav.js';
import { useSelectIdea } from './actions.js';
import { IdeasCard } from './IdeasCard.js';
import type { GoalLocal, GoalLocalPatch } from './local.js';
import { MainRunRow } from './MainRunRow.js';
import type { MainRead } from './queries.js';
import './main.css';

export type MainThreadProps = {
  read: MainRead;
  local: GoalLocal;
  patch(change: GoalLocalPatch): void;
  density: Density;
  /** M1: 交给 秘书 n opens that line in the centre. */
  openLine(line: NavLine): void;
  onOpenPath(path: string): void;
  /** The node review card's own receipt lines for this Goal. */
  reports: readonly string[];
  /** An example of the empty conversation put into the composer (not sent): the draft as it becomes from what it was. */
  onExample(put: (was: string) => string): void;
};

/** What an empty conversation offers to say (polish 121-178 “教用法放在空状态里”, review WI-9). */
const EXAMPLES = ['给登录页加上邮箱格式校验，填错了要有提示', '现在进展到哪了？有没有要我决定的事？', '把 README 的安装步骤改成现在的命令'];

/** An example takes the place of an empty draft or of another example left as it was; the person's own words stay, the
 * example after them. */
const withExample = (text: string) => (was: string) => (was.trim() === '' || EXAMPLES.includes(was) ? text : was.trimEnd() + '\n' + text);

/** The empty conversation teaches how it is used: two lines, and examples a click puts into the composer, unsent. */
function EmptyThread({ onExample }: { onExample: MainThreadProps['onExample'] }) {
  return (
    <section className="thread-empty" aria-label="怎么开始">
      <p>说出你要做的事，秘书会起草目标和 2–3 个方案，在对话里改好再采用。采用后自动执行，改目标、验收或范围时会再问你。</p>
      <p>{'也可以问进展、问哪里卡住了。输入 # 引用任务或模块，' + keysText('send') + ' 发送。'}</p>
      <p className="te-label">比如（点一下填进输入框，不会发出）：</p>
      {EXAMPLES.map((text) => (
        <button key={text} className="btn-text te-ex" type="button" onClick={() => onExample(withExample(text))}>{'“' + text + '”'}</button>
      ))}
    </section>
  );
}

const runKey = (row: MainLogRow) => 'run:' + row.root + ':' + (row.round?.queryJobId ?? '');
const lineKeyText = (line: NavLine) => line.key.projectId + '/' + line.key.sessionId;

/**
 * The conversation column (Main:303-738, data mode): the first read's failure and 重试, 还有更早的对话, the rounds
 * (your bubble, its Run block, the answer; the cards filed under a request after its last row), the node review
 * receipts, the page's own lines (waiting bubbles, a control's receipt), the newest request's feedback, the page-level
 * folds and the ideas card. It opens at its end and follows new rows while the person is at the end (ruling 16).
 */
export function MainThread({ read, local, patch, density, openLine, onOpenPath, reports, onExample }: MainThreadProps) {
  const { data, nav } = read;
  const navigate = useNavigate();
  const selectIdea = useSelectIdea();
  const withdraw = useWithdrawCheck();
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [foldFail, setFoldFail] = useState<Record<string, string>>({});
  const { autoOpen } = densityFlags(density);

  const fold = (row: MainFoldRow) => {
    const toggle = () => {
      if (!row.openable) return;
      if (row.opens === 'card') { if (row.cardKey !== undefined) patch({ card: row.cardKey }); return; }
      patch((was) => ({ foldOpen: { ...was.foldOpen, [row.key]: was.foldOpen[row.key] !== true } }));
    };
    const act = (item: MainFoldAct) => {
      if (withdrawing !== null || item.off === 'true') return;
      if (item.kind === 'raise_cap') { if (item.href) void navigate(item.href); return; }
      if (item.scope === undefined || item.checkId === undefined) return;
      setWithdrawing(row.key);
      setFoldFail((was) => ({ ...was, [row.key]: '' }));
      void withdraw.run({ scope: item.scope, checkId: item.checkId }).then((done) => {
        setWithdrawing(null);
        if (!done.ok) setFoldFail((was) => ({ ...was, [row.key]: done.error.message }));
      });
    };
    return <FoldRow key={row.key} row={row} open={local.foldOpen[row.key] === true} onToggle={toggle} onAct={act}
      busy={withdrawing === row.key} failed={foldFail[row.key] ?? ''} />;
  };

  const lines = nav === null ? [] : [...nav.lines, ...nav.archived];
  const rowOf = (row: MainLogRow, index: number): ReactNode => {
    if (row.isUser) {
      const target = row.toKey === '' ? undefined : lines.find((line) => lineKeyText(line) === row.toKey);
      return <UserBubble key={index} text={row.text} time={row.t} quotes={row.quotes}
        to={row.to === '' ? null : { label: row.to, onGo: target === undefined ? undefined : () => openLine(target) }} />;
    }
    if (row.isRun) {
      const source = row.round === null ? undefined : read.runs.get(row.round.queryJobId);
      if (source === undefined) return null;
      const key = runKey(row);
      const open = local.runOpen[key] ?? autoOpen;
      return <MainRunRow key={index} source={source} pageScope={nav?.scope ?? null} goalId={nav?.selectedGoalId ?? null}
        open={open} density={density} onOpenPath={onOpenPath}
        onToggle={() => patch((was) => ({ runOpen: { ...was.runOpen, [key]: !open } }))} />;
    }
    if (row.isAgent) return <AgentProse key={index} text={row.text} from={row.hasFrom ? row.from : undefined} />;
    /* the platform's own round (`isSys`): one quiet line, nobody's words (polish.md R7) */
    return <SysLine key={index} text={row.text} time={row.t} />;
  };

  const conversation = data?.conversation ?? [];
  const roots = new Set(conversation.map((row) => row.root));
  const log: ReactNode[] = [];
  conversation.forEach((row, index) => {
    log.push(rowOf(row, index));
    if (conversation[index + 1]?.root !== row.root) log.push(...(data?.cardLines[row.root] ?? []).map(fold));
  });
  for (const receipt of data?.receipts ?? []) log.push(<SysLine key={receipt.key} icon="check" text={receipt.text} time={receipt.time} />);
  /* 截图审裁定乙 5: this Goal's rework receipts and 已经审过了 lines, after the ledger's receipts (page state, ruling 17) */
  reports.forEach((text, index) => log.push(<SysLine key={'report-' + String(index)} icon="check" text={text} time="" />));
  local.pending.filter((bubble) => !roots.has(bubble.root)).forEach((bubble, index) => {
    log.push(<UserBubble key={'pending-' + String(index)} text={bubble.input} time="" />);
    if (bubble.answer !== null) log.push(<AgentProse key={'pending-a-' + String(index)} text={bubble.answer} />);
  });
  local.control.forEach((line, index) => log.push(
    <SysLine key={'control-' + String(index)} icon={line.tick ? 'check' : undefined} text={line.text} time="" />));

  const feedback = data?.requestFeedback && roots.has(data.requestFeedback.root) ? data.requestFeedback : null;
  const ideaRow = [...conversation].reverse().find((row) => row.hasIdeas && row.ideas.length > 0) ?? null;
  /* Ruling 16: any row added at the end (the log, the feedback, the folds, a new ideas card) keeps the end in view. */
  const box = useStickToBottom<HTMLDivElement>([log.length, data?.pageLines.length ?? 0, feedback === null ? 0 : 1,
    ideaRow?.round?.queryJobId ?? '', read.loading].join(':'), local.goalId);
  const empty = !read.loading && read.error === null && log.length === 0 && (data?.pageLines.length ?? 0) === 0 && feedback === null
    && ideaRow === null && !data?.older;

  return (
    <div className="thread" ref={box}>
      <ReadColumn>
        <ConnectionNote />
        {read.error !== null ? (
          <SysLine text={pageTextOf(read.error)} after={<button className="btn-text" type="button" onClick={read.retry}>重试</button>} />
        ) : null}
        {read.loading ? <PageLoading /> : null}
        {empty ? <EmptyThread onExample={onExample} /> : null}
        {data?.older ? (
          <SysLine icon="requeue" text="还有更早的对话，点这里展开" time="" onClick={() => patch((was) => ({ pages: was.pages + 1 }))} />
        ) : null}
        {log}
        {feedback !== null && (feedback.rows.length > 0 || feedback.arranged !== '') ? (
          <>
            {feedback.arranged !== '' ? <div className="plan-line"><Icon name="checklist" size="sm" /><span>{feedback.arranged}</span></div> : null}
            <section className="plan" aria-label="请求的处理">
              <div className="plan-head"><span className="ttl">{feedback.title}</span></div>
              <dl className="dc-facts">
                {feedback.rows.map((fact, index) => <Fragment key={index}><dt>{fact.k}</dt><dd>{fact.v}</dd></Fragment>)}
              </dl>
            </section>
          </>
        ) : null}
        {(data?.pageLines ?? []).map(fold)}
        {ideaRow !== null && ideaRow.round !== null ? (
          <IdeasCard row={ideaRow} pick={local.pick} canRevise={ideaRow.selectable && !local.sending}
            onPick={(key) => patch({ pick: key })}
            onRevise={() => {
              if (!ideaRow.selectable || local.sending) return;
              patch({ editingRound: ideaRow.round!.queryJobId, card: null, note: '' });
              document.getElementById('composer-input')?.focus();
            }}
            onAdopt={(index) => {
              if (!ideaRow.selectable || nav?.scope == null) return;
              void selectIdea.run({ scope: nav.scope, round: ideaRow.round!, index })
                .then((done) => { if (!done.ok) patch({ note: done.error.message }); });
            }} />
        ) : null}
      </ReadColumn>
    </div>
  );
}
