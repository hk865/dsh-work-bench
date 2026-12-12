/**
 * The delivery (Done:333-501, data mode Done:2773-2875): five folded sections, rows not cards; a row opens its details
 * on a click. The words, squares and sums are `adaptDone`'s; this only puts them in place. Not drawn (ruling 9): the
 * prototype's 与任务书不同 row (never connected), the usage table's request and time columns, the head's time and state
 * (always empty in data mode). A report's name is a button now (spec §6: the span was out of the keyboard's reach).
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Icon } from '../../components/Icon/index.js';
import { Code, StructuredOutput, TextParts } from '../../components/Text/index.js';
import { sqClassOf } from '../../maps/state.js';
import type { Density } from '../../components/RunBlock/index.js';
import type { DoneDelivery, DoneFileRow, DoneRequirement, DoneRoundResult } from '../../view-model/done.js';
import { fmtCount, structuredOf } from '../../view-model/text.js';

const plus = (n: number | null) => (n === null ? '—' : '+' + fmtCount(n));
const minus = (n: number | null) => (n === null ? '—' : '−' + fmtCount(n));
const OFF_TIP = '任务图里没有它：已取消或已被替代';

export type DeliveryCardProps = {
  delivery: DoneDelivery | null;
  density: Density;
  /** C2: the Tasks the task map draws; a Task outside it (cancelled, superseded) is grey and says why. */
  mapTaskIds: readonly string[];
  /** The shown Goal, where 在任务图里看目标 goes. */
  rootId: string | null;
  reports: Readonly<Record<string, string>>;
  reportError: string | null;
  /** The report the person opened (its digest): the page reads it once (`materials/open`). */
  report: string | null;
  onReport(digest: string): void;
  onTask(taskId: string): void;
  onArch(path: string): void;
};

/** One section: its head toggles it; `完全展开` opens every section until the person folds one (Done:2775). */
function Section({ name, open, onToggle, sum, children }: { name: string; open: boolean; onToggle(): void; sum: ReactNode; children: ReactNode }) {
  return (
    <div>
      <button className={'dv-sh' + (open ? ' is-open' : '')} type="button" onClick={onToggle} aria-expanded={open}>
        <Icon name="chevRight" size="sm" className="chev" />
        <span className="dv-nm">{name}</span>
        <span className="dv-sum">{sum}</span>
      </button>
      {open ? <div className="dv-body">{children}</div> : null}
    </div>
  );
}

/** A task button in a row's details: grey with the reason when the task map does not draw it. */
function TaskItem({ name, sq, on, onGo }: { name: string; sq: string; on: boolean; onGo(): void }) {
  return (
    <button className={'d-item' + (on ? '' : ' is-off')} type="button" onClick={on ? onGo : undefined} title={on ? undefined : OFF_TIP}
      aria-disabled={on ? undefined : 'true'}>
      <span className={sq} aria-hidden="true"></span>{name}
    </button>
  );
}

/** Round results in one line: “第 n 轮 通过”, a quiet “·” only between two of them. */
function RoundResults({ results }: { results: readonly DoneRoundResult[] }) {
  return (
    <span>
      {results.map((r, i) => (
        <Fragment key={i}>{i > 0 ? <span className="t3"> · </span> : null}{'第 ' + String(r.n) + ' 轮'} <span className={r.tx}>{r.word}</span>{r.why}</Fragment>
      ))}
    </span>
  );
}

function Requirement({ q, open, onToggle, props }: { q: DoneRequirement; open: boolean; onToggle(): void; props: DeliveryCardProps }) {
  const ref = q.reportRef;
  const shown = ref !== null && props.report === ref.digest;
  const body = shown ? props.reports[ref.digest] : undefined;
  /* the report of a check that runs no command is the platform witness's (B06, `RegisteredWitnessCheck`) */
  const report = useMemo(() => (body === undefined ? null : structuredOf(body, q.reportCommand === null)), [body, q.reportCommand]);
  const failed = shown && body === undefined ? props.reportError ?? '' : '';
  const onMap = q.taskIds.find((id) => props.mapTaskIds.includes(id)) ?? props.rootId;
  return (
    <>
      <button className={'dv-row' + (open ? ' is-open' : '')} type="button" onClick={onToggle} aria-expanded={open}>
        <span className={q.sq} aria-hidden="true"></span>
        <span className="dv-main">{q.req}</span>
        <span className="dv-ev">{q.check + ' · '}<span className={q.tx}>{q.word}</span></span>
      </button>
      {open ? (
        <div className="dv-more">
          <dl className="dv-kv">
            <dt>验收</dt><dd>{q.gate}</dd>
            <dt>检查</dt>
            <dd>
              {q.checks.length === 0 ? q.check : q.checks.map((c) => (
                <div className="dv-check" key={c.checkId}>
                  {c.code ? <Code text={c.command} /> : <span>{c.command}</span>}
                  <RoundResults results={c.results} />
                </div>
              ))}
            </dd>
            <dt>轮次</dt>
            <dd><span className="dv-lines">{q.rounds.length === 0 ? '—' : q.rounds.map((r, i) => <RoundResults key={i} results={[r]} />)}</span></dd>
            <dt>检查人</dt><dd>{q.who}</dd>
            <dt>报告</dt>
            <dd>
              {ref === null ? <span className="d-file"><span>{q.report}</span></span> : (
                <button className="d-file" type="button" title={'sha256:' + ref.digest} onClick={() => props.onReport(ref.digest)}><span>{q.report}</span></button>
              )}
              {report === null ? null : report.kind !== 'text' ? <StructuredOutput value={report} command={q.reportCommand} />
                : body !== '' ? <p className="prose">{body}</p> : null}
              {failed !== '' ? <p className="prose">{failed}</p> : null}
            </dd>
          </dl>
          <div className="dv-acts">
            <button className="btn-text" type="button" onClick={() => { if (onMap !== null) props.onTask(onMap); }}>
              {q.taskIds.length > 0 ? '在任务图里看“' + q.gate + '”' : '在任务图里看目标'}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function FileRow({ f, open, onToggle, props }: { f: DoneFileRow; open: boolean; onToggle(): void; props: DeliveryCardProps }) {
  const add = f.state === 'uncommitted' ? plus(f.add) : f.state === 'clean' ? '没有改动' : '—';
  const del = f.state === 'uncommitted' ? minus(f.del) : '';
  return (
    <>
      <button className={'dv-row dv-frow' + (open ? ' is-open' : '')} type="button" onClick={onToggle} aria-expanded={open}>
        <span className="dv-main dv-fname">{f.rel}</span>
        <span className="dv-diff"><span className="add">{add}</span> <span className="del">{del}</span></span>
      </button>
      {open ? (
        <div className="dv-fmore">
          <span>改动它的任务</span>
          {f.tasks.map((t) => (
            <TaskItem key={t.taskId} name={t.name} sq={'sq z8 ' + sqClassOf(t.state)} on={props.mapTaskIds.includes(t.taskId)}
              onGo={() => props.onTask(t.taskId)} />
          ))}
          {f.archPath !== null ? (
            <button className="btn-text" type="button" onClick={() => props.onArch(f.archPath!)}>在架构图里看</button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

type Opened = { sec: Record<string, boolean>; req: string | null; mod: Record<string, boolean>; file: string | null; rw: string | null };
const CLOSED: Opened = { sec: {}, req: null, mod: {}, file: null, rw: null };

export function DeliveryCard(props: DeliveryCardProps) {
  const { delivery: D, density } = props;
  const [o, setO] = useState<Opened>(CLOSED);
  /* a new density starts the sections over (its default), Done:2775 */
  useEffect(() => { setO((was) => (Object.keys(was.sec).length === 0 ? was : { ...was, sec: {} })); }, [density]);
  const secOpen = (k: string) => o.sec[k] ?? density === '完全展开';
  const sec = (k: string) => ({ open: secOpen(k), onToggle: () => setO((was) => ({ ...was, sec: { ...was.sec, [k]: !secOpen(k) } })) });
  const one = (key: 'req' | 'file' | 'rw', id: string) => ({ open: o[key] === id, onToggle: () => setO((was) => ({ ...was, [key]: was[key] === id ? null : id })) });
  const F = D?.files ?? null;
  const T = D?.todo ?? null;
  const R = D?.rework ?? null;
  const U = D?.usage ?? null;
  const onMap = (id: string) => props.mapTaskIds.includes(id);
  return (
    <section className="plan dv" id="delivery" aria-label="交付">
      <div className="plan-head">
        <span className="ttl">{D?.title ?? ''}</span>
        <span className="scope"></span>
      </div>

      <Section name="验收要求与证据" sum={D?.acc.sum ?? ''} {...sec('acc')}>
        {(D?.acc.reqs ?? []).map((q) => <Requirement key={q.key} q={q} props={props} {...one('req', q.key)} />)}
      </Section>

      <Section name="改动的文件" {...sec('files')}
        sum={<>{F?.countText ?? ''}<span><span className="add">{F ? plus(F.add) : ''}</span> <span className="del">{F ? minus(F.del) : ''}</span></span></>}>
        {(F?.groups ?? []).map((g) => {
          const open = o.mod[g.name] === true;
          return (
            <Fragment key={g.name}>
              <button className={'dv-row' + (open ? ' is-open' : '')} type="button" aria-expanded={open}
                onClick={() => setO((was) => ({ ...was, mod: { ...was.mod, [g.name]: !open } }))}>
                <Icon name="chevRight" size="xs" className="chev" />
                <span className="dv-main">{g.name}{g.hasPath ? <span className="dv-path">{g.path}</span> : null}</span>
                <span className="dv-cnt">{String(g.files.length) + ' 个文件'}</span>
                <span className="dv-diff"><span className="add">{plus(g.add)}</span> <span className="del">{minus(g.del)}</span></span>
              </button>
              {open ? (
                <div className="dv-files">
                  {g.files.map((f) => <FileRow key={f.key} f={f} props={props} {...one('file', f.key)} />)}
                </div>
              ) : null}
            </Fragment>
          );
        })}
        <p className="dv-note">{F?.note ?? ''}</p>
      </Section>

      <Section name="没有做的" sum={T?.sum ?? ''} {...sec('todo')}>
        <dl className="dv-kv wide">
          <dt>以后再做</dt>
          <dd>
            <span></span>
            <span className="d-items">
              {(T?.later ?? []).map((t) => (
                <TaskItem key={t.taskId} name={t.name} sq={'sq z8 s-' + t.phase} on={onMap(t.taskId)} onGo={() => props.onTask(t.taskId)} />
              ))}
            </span>
          </dd>
          <dt>提交与推送</dt>
          <dd>{T?.commit ?? ''}</dd>
        </dl>
      </Section>

      <Section name="返工与接续" sum={R?.sum ?? ''} {...sec('rework')}>
        {(R?.rows ?? []).map((r) => {
          const { open, onToggle } = one('rw', r.key);
          const on = onMap(r.taskId);
          return (
            <Fragment key={r.key}>
              <button className={'dv-row' + (open ? ' is-open' : '')} type="button" onClick={onToggle} aria-expanded={open}>
                <span className={'sq z10 ' + sqClassOf(r.state || 'pending')} aria-hidden="true"></span>
                <span className="dv-main">{r.name}</span>
                <span className="dv-ev">{r.sum}</span>
              </button>
              {open ? (
                <div className="dv-more">
                  <dl className="dv-kv">
                    <dt>{r.kind === 'cont' ? '接续' : '返工'}</dt>
                    <dd><span className="dv-lines">{r.lines.map((line, i) => <span key={i}><TextParts parts={line} /></span>)}</span></dd>
                  </dl>
                  <div className="dv-acts">
                    <button className={'btn-text' + (on ? '' : ' is-off')} type="button" onClick={on ? () => props.onTask(r.taskId) : undefined}
                      title={on ? undefined : OFF_TIP} aria-disabled={on ? undefined : 'true'}>在任务图里看</button>
                  </div>
                </div>
              ) : null}
            </Fragment>
          );
        })}
        <p className="dv-note">{R?.autoNote ?? ''}</p>
      </Section>

      <Section name="用量" sum={U === null ? '' : U.wired.sum} {...sec('use')}>
        <div className="dv-use" role="table" aria-label="各角色用量">
          <div className="dv-ur" role="row"><span className="h" role="columnheader">角色</span><span className="h r" role="columnheader">token</span></div>
          {(U?.rows ?? []).map((u, i) => (
            <div className="dv-ur" role="row" key={i}>
              <span role="cell">{u.who}</span><span className="r" role="cell">{fmtCount(u.tokens) + (u.complete ? '' : '（不完整）')}</span>
            </div>
          ))}
          <div className="dv-ur tot" role="row"><span role="cell">合计</span><span className="r" role="cell">{U?.rows.length ? fmtCount(U.totalTokens) : '未上报'}</span></div>
        </div>
        <p className="dv-note">{U?.wired.note ?? ''}</p>
      </Section>
    </section>
  );
}
