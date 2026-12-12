/**
 * The Member page's right panel (`aside.panel` 工作记录与改动, Member.dc.html:1025-1216): 工作记录 — the Host's
 * 启动核对 section, then the line's records grouped by Task — and 改动, the workspace's uncommitted files; a picked
 * record's detail under them. Nothing is read while the panel is hidden; 改动 only while it is the open tab (R31a).
 * Ruling 9: the detail's 语义 and the unconnected relation row are not drawn; ruling 5: no 据此直接干预 sample.
 */
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { usePanel } from '../../components/AppShell/index.js';
import { Button } from '../../components/Button/index.js';
import { AgentProse } from '../../components/Conversation/index.js';
import { Hint } from '../../components/Help/index.js';
import { HoverCard, useHoverCard } from '../../components/HoverCard/index.js';
import { Icon } from '../../components/Icon/index.js';
import { useLineRead } from '../../components/LineView/index.js';
import { stepObjClassOf } from '../../components/RunBlock/index.js';
import { hrefOf, linePageHref } from '../../hrefs.js';
import type { MemberLine } from '../../view-model/member.js';
import type { NavData, NavLine } from '../../view-model/nav.js';
import type { MemberUi } from './MemberPage.js';
import { useChanges, useMemberExtras, useRunHosts, useStartup } from './queries.js';
import { groupsOf, panelRowsOf, sqAt, type PanelRow } from './records.js';

export type PanelTab = 'sess' | 'chg';

export type MemberPanelProps = {
  scope: CoreScope;
  nav: NavData;
  row: NavLine;
  tab: PanelTab;
  onTab(tab: PanelTab): void;
  ui: MemberUi;
  setUi(patch: Partial<MemberUi>): void;
  onChat(): void;
};

export function MemberPanel(props: MemberPanelProps) {
  return usePanel().shown ? <PanelBody {...props} /> : null;
}

function PanelBody({ scope, nav, row, tab, onTab, ui, setUi, onChat }: MemberPanelProps) {
  /* The centre's own line read, from the same cache. */
  const read = useLineRead(scope, nav, row.key, linePageHref('chain', nav.selectedGoalId, row.key));
  const extras = useMemberExtras(scope, nav, row.key, read);
  const startup = useStartup(scope, nav);
  const [startupOpen, setStartupOpen] = useState(false);
  const line = read.line;
  const groups = line === null ? [] : groupsOf(line, extras.brief);
  const rows = groups.flatMap(panelRowsOf);
  const picked = tab === 'sess' ? rows.find((entry) => entry.id === ui.psel) ?? null : null;
  const runRef = picked?.item.kind === 'run' ? picked.item.runRef : null;
  const hosts = useRunHosts(scope, runRef);
  const pick = (id: string) => setUi({ psel: ui.psel === id ? null : id });
  const hover = useHoverCard();
  const tabButton = (value: PanelTab, label: string) => (
    <button className={'tab' + (tab === value ? ' is-on' : '')} type="button" role="tab" aria-selected={tab === value} onClick={() => onTab(value)}>{label}</button>
  );
  return (
    <>
      <div className="ptabs" role="tablist" aria-label="工作线辅助页">{tabButton('sess', '工作记录')}{tabButton('chg', '改动')}</div>
      {tab === 'sess' ? (
        <div className="pbody">
          <Hint id="member-record" />
          {startup.view.show ? (
            <>
              <div className="rail-label sg-other">
                <button className="btn-text" type="button" aria-expanded={startupOpen} onClick={() => setStartupOpen(!startupOpen)}>启动核对 · {startup.view.count}</button>
              </div>
              {startup.view.error !== null ? (
                <p className="empty">{startup.view.error} <button className="btn-text" type="button" onClick={startup.retry}>重试</button></p>
              ) : null}
              {startupOpen ? startup.view.groups.map((group, index) => (
                <Fragment key={index}>
                  <div className="rail-label sg-other"><span>{group.label}</span></div>
                  {group.rows.map((entry, at) => <div className="sys-line" key={at}><span>{entry.text}</span></div>)}
                </Fragment>
              )) : null}
            </>
          ) : null}
          {groups.map((group, index) => (
            <Fragment key={group.key}>
              {index > 0 ? (
                <div className="rail-label sg-other" title="这条工作线做过的其他任务的记录，只读；控制在它们自己的页"><span>它做过的其他任务 · 只读</span></div>
              ) : null}
              <div className="rail-sec">
                <div className="sgh">
                  <Link className="rail-label sg sg-a" to={hrefOf('main', { goal: group.goalRef?.goalId ?? null })} {...hover.bind('grp:' + group.key)}>
                    <span className={'sq z8 ' + sqAt(group.st)} aria-hidden="true"></span>
                    <span>{group.name}</span>
                    <span className={'w tx-' + (group.st || 'plain')}>{group.word}</span>
                  </Link>
                  {hover.openId === 'grp:' + group.key ? (
                    <HoverCard name={group.name} lead={'sq z8 ' + sqAt(group.st)} state={{ word: group.tip, tx: 'tx-plain', tail: '' }}
                      rows={[]} hint="点一下回到主画面看这个任务" placement={{ kind: 'anchor', side: 'below' }} />
                  ) : null}
                </div>
                {panelRowsOf(group).map((entry) => <RecordRow key={entry.id} row={entry} on={ui.psel === entry.id} onPick={() => pick(entry.id)} />)}
              </div>
            </Fragment>
          ))}
        </div>
      ) : <ChangesTab scope={scope} title={line?.title ?? '工作区'} />}
      {picked !== null && line !== null ? (
        <RecordDetail row={picked} line={line} task={groups.find((group) => picked.id.startsWith(group.key + ':'))?.name ?? ''}
          hosts={hosts} inMiddle={ui.cview === picked.id} onClose={() => setUi({ psel: null })}
          on={{ changes: () => onTab('chg'), middle: () => { setUi({ cview: picked.id }); onChat(); }, back: () => setUi({ cview: null }) }} />
      ) : null}
    </>
  );
}

function RecordRow({ row, on, onPick }: { row: PanelRow; on: boolean; onPick(): void }) {
  return (
    <button className={'row' + (row.kid ? ' kid' : '') + (on ? ' is-on' : '')} type="button" onClick={onPick} aria-pressed={on}>
      <span className="row-lead">{row.kid ? <Icon name="ask" size="xs" /> : <span className="dot s-idle" aria-hidden="true"></span>}</span>
      <span className="row-main"><span className="row-name" title={row.title}>{row.name}</span><span className="row-sub">{row.sub}</span></span>
      <span className="row-meta">{row.meta}</span>
    </button>
  );
}

/** 改动 (Member:1102-1115): each changed file with its counts, the total and what the list covers. */
function ChangesTab({ scope, title }: { scope: CoreScope; title: string }) {
  const { changes, error } = useChanges(scope, true);
  const add = changes.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const del = changes.files.reduce((sum, file) => sum + (file.deleted ?? 0), 0);
  return (
    <div className="pbody">
      <p className="pnote">{title + '：未提交，只在本任务的工作区。' + (changes.note === '' ? '' : ' ' + changes.note)}</p>
      {error !== null ? <p className="empty" role="alert">{error}</p> : null}
      <div className="steps chg">
        {changes.files.map((file) => (
          <div className="step" key={file.path}>
            <Icon name="edit" size="sm" />
            <span className="step-verb">编辑</span><span className="step-dot">·</span><span className={stepObjClassOf({ path: true })}>{file.path}</span>
            <span className="step-meta"><span className="add">{file.added === null ? '读不到' : '+' + String(file.added)}</span> <span className="del">{file.deleted === null ? '' : '−' + String(file.deleted)}</span></span>
          </div>
        ))}
      </div>
      <p className="pnote">{changes.files.length} 个文件 <span className="add">{'+' + String(add)}</span> <span className="del">{'−' + String(del)}</span></p>
    </div>
  );
}

/** The picked row's detail (Member:2688-2721): a copy's side thread, or a record's path, agent and hosts. */
function RecordDetail({ row, line, task, hosts, inMiddle, onClose, on }: {
  row: PanelRow; line: MemberLine; task: string; hosts: string | null; inMiddle: boolean; onClose(): void;
  on: { changes(): void; middle(): void; back(): void };
}) {
  const ask = row.item.kind === 'ask' ? row.item : null;
  const close = <Button kind="icon" size="sm" icon="close" onClick={onClose} aria-label="关闭详情" title="关闭详情" />;
  if (ask !== null) {
    return (
      <section className="detail" aria-label="派生记录：临时分支 · 你问">
        <div className="d-head"><Icon name="ask" size="sm" /><span className="d-title ellipsis">临时分支 · 你问</span>{close}</div>
        <p className="d-state"><span className="tx-plain">{ask.answer === null ? '正在回答' : '已回答'}</span></p>
        <div className="side">
          <div className="msg-user"><div className="bubble">{ask.question}</div></div>
          <div className="side-a">
            <div className="steps"></div>
            {ask.answer !== null ? (
              <AgentProse text={ask.answer} from={line.title + '（只读副本）'} />
            ) : null}
          </div>
        </div>
      </section>
    );
  }
  const crumbs = [line.title, task, row.name];
  const word = row.item.kind === 'run' ? row.item.word : '';
  return (
    <section className="detail" aria-label="工作记录详情">
      <div className="d-head"><span className="dot" aria-hidden="true"></span><span className="d-title ellipsis">{row.name}</span>{close}</div>
      <p className="d-state"><span className="tx-plain">{word}</span></p>
      <dl className="d-dl">
        <dt>路径/归属</dt>
        <dd>
          <span className="d-crumbs">
            {crumbs.map((name, index) => (
              <Fragment key={index}>{index > 0 ? <span className="sep">/</span> : null}<span className={'c' + (index === crumbs.length - 1 ? ' is-on' : '')}>{name}</span></Fragment>
            ))}
          </span>
        </dd>
        <dt>负责的 Agent</dt>
        <dd>{line.duty.word}</dd>
        {hosts !== null ? <><dt>关系</dt><dd><div className="d-rel"><span className="k">连过的主机</span><span className="d-items"><span>{hosts}</span></span></div></dd></> : null}
      </dl>
      <div className="d-acts">
        <button className="btn-text" type="button" onClick={on.changes}>看改动</button>
        {inMiddle ? <button className="btn-text" type="button" onClick={on.back}>回到这条工作线</button>
          : <button className="btn-text" type="button" onClick={on.middle}>在中间查看</button>}
      </div>
    </section>
  );
}
