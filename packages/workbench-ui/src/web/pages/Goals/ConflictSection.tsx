import { Fragment } from 'react';
import { DecisionOptions } from '../../components/DecisionCard/DecisionOptions.js';
import { Icon } from '../../components/Icon/index.js';
import { CONFLICT_HOW, type GoalsConflict } from '../../view-model/goals.js';
import { localShortAt } from '../../view-model/task-map.js';

const partsOf = (path: string) => path.split('/').map((x, i, a) => (i < a.length - 1 ? x + '/' : x));

export type ConflictSectionProps = {
  conflict: GoalsConflict | null;
  /** An action's failure, shown in the section label and the card's foot (GB:1816, 1824). */
  err: string;
  picked: string | null;
  facts: boolean;
  /** Each overlapping file's square on 架构图. */
  fileSq(path: string): string;
  on: { pick(id: string): void; facts(): void; ask(): void; go(): void; locate(path: string): void };
};

/**
 * 冲突 (GB:142-200): the first conflict card (spec Q5) with its two overlapping files (a click selects the file on
 * 架构图, no read), 详情, the three answers and 确定; once answered, one line. 改主意 is not drawn: it could never be
 * used (an answered card cannot reopen, 121-34; ruling 9).
 */
export function ConflictSection({ conflict: c, err, picked, facts, fileSq, on }: ConflictSectionProps) {
  const files = c === null ? [] : c.files.map((f) => f.path);
  const rows = c === null ? [] : [
    { k: '重叠的文件', v: '', files },
    { k: '检测时间', v: c.openedAt === null ? '—' : localShortAt(c.openedAt), files: [] },
    { k: '其他目标', v: c.labels.length > 0 ? c.labels.join('；') : '—', files: [] },
  ];
  return (
    <section className="gx-sec" aria-label="冲突">
      <div className="rail-label gx-label"><span>冲突</span><span className="gx-hint">{err || (c?.label ?? '')}</span></div>
      {c !== null && c.open ? (
        <section className="plan" aria-label={c.title}>
          <div className="plan-head">
            <span className="ttl">{c.title}</span>
            <span className="scope">{c.scopeText}</span>
            <span className="st">要决定</span>
          </div>
          <div className="opt-how">
            两个目标都要改
            {files.map((f, i) => (
              <Fragment key={f}>
                {i === 0 ? '' : i === files.length - 1 ? ' 和 ' : '、'}
                <button className="ref" type="button" onClick={() => on.locate(f)} title="在架构图里选中它">
                  <span className={'sq z8 ' + fileSq(f)} aria-hidden="true"></span>{f}
                </button>
              </Fragment>
            ))}
            ；先改哪个还没定。
          </div>
          <button className="btn-text dc-more" type="button" onClick={on.facts} aria-expanded={facts}>{facts ? '收起详情' : '详情'}</button>
          {facts ? (
            <dl className="dc-facts">
              {rows.map((f) => (
                <Fragment key={f.k}>
                  <dt>{f.k}</dt>
                  <dd>
                    {f.files.length > 0 ? (
                      <span className="d-items">
                        {f.files.map((p) => <span className="d-file" title={p} key={p}>{partsOf(p).map((x, i) => <span key={i}>{x}</span>)}</span>)}
                      </span>
                    ) : null}
                    {f.v}
                  </dd>
                </Fragment>
              ))}
            </dl>
          ) : null}
          <DecisionOptions items={c.options.map((o) => ({ id: o.id, title: o.label, how: CONFLICT_HOW[o.id] ?? '' }))} picked={picked} onPick={on.pick} conflict />
          <div className="plan-foot">
            <button className="btn" type="button" onClick={on.ask}><Icon name="talk" size="sm" />问秘书</button>
            <span className="note">{err || (picked !== null ? '' : '先选一种处理办法')}</span>
            <button className={'btn btn-primary' + (picked !== null ? '' : ' is-off')} type="button" onClick={() => { if (picked !== null) on.go(); }}
              aria-disabled={picked === null}>确定</button>
          </div>
        </section>
      ) : null}
      {c !== null && !c.open ? (
        <div className="plan-line">
          <Icon name="checklist" size="sm" />
          <span>{c.labels.length > 0 ? '已接受并行风险：' + c.labels.join('；') : '已决定'}</span>
        </div>
      ) : null}
    </section>
  );
}
