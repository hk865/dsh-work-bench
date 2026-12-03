/**
 * 轨迹 of the Chain page and its raw record on the right (Chain spec §2, §6; Chain.dc.html:302-338, 741-760,
 * `chainDataVals` :2275-2333): the line's raw records by attempt, filtered by the step each record starts; a click
 * opens the whole record in the right panel (an artifact record's body is read for it). The 检查 filter has no record
 * kind to filter by and is not drawn (ruling 9).
 */
import { Fragment } from 'react';
import { ReadColumn } from '../../components/AppShell/index.js';
import { Button } from '../../components/Button/index.js';
import { Hint } from '../../components/Help/index.js';
import { Seg } from '../../components/Seg/index.js';
import type { ChainData, ChainTraceRecord } from '../../view-model/chain.js';
import { localShortAt } from '../../view-model/task-map.js';

export type TraceFilter = 'all' | 'think' | 'tool' | 'msg';

const FILTERS: ReadonlyArray<{ value: TraceFilter; label: string }> = [
  { value: 'all', label: '全部' }, { value: 'think', label: '推理' }, { value: 'tool', label: '工具调用' }, { value: 'msg', label: '消息' },
];
const FILTER_KIND: Record<TraceFilter, ChainTraceRecord['stepKind'] | null> = { all: null, think: 'think', tool: 'tool', msg: 'message' };

const attemptTitle = (ordinal: number) => '第 ' + String(ordinal) + ' 次尝试';

export function ChainTrace({ data, filter, selected, onFilter, onSelect }: {
  data: ChainData; filter: TraceFilter; selected: string | null; onFilter(filter: TraceFilter): void; onSelect(recordId: string | null): void;
}) {
  const kind = FILTER_KIND[filter];
  const sections: Array<{ title: string; rows: ChainTraceRecord[] }> = [];
  for (const row of data.trace) {
    if (kind !== null && row.stepKind !== kind) continue;
    const title = attemptTitle(row.attemptOrdinal);
    let section = sections.find((entry) => entry.title === title);
    if (section === undefined) sections.push(section = { title, rows: [] });
    section.rows.push(row);
  }
  /* A4: a page of steps not read yet leaves its records with their kind's word only. */
  const tip = data.stepsIncomplete ? '有的执行步骤还没读全，只含已读到的' : '';
  return (
    <div className="thread">
      <ReadColumn className="narrow">
        <div className="lg-tools">
          <Hint id="chain-trace" />
          <Seg label="只看一类记录" value={filter} options={FILTERS.map((option) => ({ ...option, title: tip }))} onChange={onFilter} />
        </div>
        <div className="lg" aria-label="原始记录列表">
          <div className="lg-row lg-th" aria-hidden="true"><span className="lg-c">时间</span><span className="lg-c">类型</span><span className="lg-c">编号</span><span className="lg-c">摘要</span></div>
          {sections.map((section) => (
            <Fragment key={section.title}>
              <p className="lg-head">{section.title}</p>
              {section.rows.map((row) => {
                const on = row.recordId === selected;
                return (
                  <button key={row.recordId} className={'lg-row' + (on ? ' is-on' : '')} id={'r-' + row.recordId.replace('#', '-')} type="button"
                    aria-pressed={on} aria-label={row.time + '，' + row.kind + '，' + row.summary} onClick={() => onSelect(on ? null : row.recordId)}>
                    <span className="lg-c num">{row.time}</span>
                    <span className="lg-c">{row.kind}</span>
                    <span className="lg-c mono">{row.recordId}</span>
                    <span className="lg-sum"><span className="wr mr">{row.mono === '' ? row.summary
                      : <>{row.summary.slice(0, row.summary.length - row.mono.length)}<span className="mono">{row.mono}</span></>}</span></span>
                  </button>
                );
              })}
            </Fragment>
          ))}
        </div>
      </ReadColumn>
    </div>
  );
}

/** The right panel: one raw record (shown only on 轨迹 with a row selected). */
export function RawRecord({ data, record, onClose }: { data: ChainData; record: ChainTraceRecord; onClose(): void }) {
  const sub = localShortAt(record.recordedAt, true) + ' · ' + attemptTitle(record.attemptOrdinal);
  const body = data.recordBody !== null && data.recordBody.recordId === record.recordId ? data.recordBody : null;
  const block = record.bodyKind === 'json'
    ? { label: '原文', text: record.bodyText, cls: 'step-detail' }
    : { label: '正文', cls: 'step-detail is-prose',
      text: body === null ? '正在读这条记录的正文…' : 'error' in body ? '暂时读不到这条记录的正文' : body.text };
  const kv = [
    { k: '编号', v: record.recordId, cls: 'mono' }, { k: '类型', v: record.kind, cls: 'mono' },
    { k: '记录时间', v: localShortAt(record.recordedAt, true), cls: 'mono' }, { k: '尝试', v: attemptTitle(record.attemptOrdinal), cls: '' },
  ];
  return (
    <>
      <div className="ptabs">
        <span className="tab is-on">原始记录</span>
        <Button kind="icon" size="sm" icon="close" className="insp-x" onClick={onClose} aria-label="关闭原始记录" title="关闭" />
      </div>
      <section className="detail is-page insp" aria-label={record.kind}>
        <div className="d-head"><span className="d-title">{record.kind}</span></div>
        <p className="d-state">{sub}</p>
        <dl className="d-dl">{kv.map((row) => <KeyValue key={row.k} {...row} />)}</dl>
        <div className="insp-blk"><span className="insp-lb">{block.label}</span><div className={block.cls}>{block.text}</div></div>
      </section>
    </>
  );
}

function KeyValue({ k, v, cls }: { k: string; v: string; cls: string }) {
  return <><dt>{k}</dt><dd className={cls}>{v}</dd></>;
}
