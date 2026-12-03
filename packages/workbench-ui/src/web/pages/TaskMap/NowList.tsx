import type { NowItem, NowList as NowListData } from './model.js';

export type NowListProps = { now: NowListData; replay: boolean; onPick(id: string): void; onBack(): void; onFold(): void };

function Row({ a, onPick }: { a: NowItem; onPick(id: string): void }) {
  return (
    <button className={'dg-now-row' + (a.on ? ' is-on' : '')} type="button" onClick={() => onPick(a.id)}>
      <span className={a.sq} aria-hidden="true"></span><span className="dg-now-name">{a.name}</span><span className={a.tx}>{a.word}</span>
      <span className="dg-now-sum">{a.sum}</span>
    </button>
  );
}

/** The right column's head (TaskMap.dc.html:572-600): the Tasks in progress at the cursor, then the stopped ones. */
export function NowList({ now, replay, onPick, onBack, onFold }: NowListProps) {
  return (
    <section className={'dg-now' + (now.open ? '' : ' is-folded')} aria-label="竖条所在时刻在进行的任务">
      <div className="dg-now-head">
        <span className="dg-now-t">{now.title}</span>
        <span>{now.count}</span>
        <span className="sp"></span>
        {replay ? <button className="btn-text" type="button" onClick={onBack}>回到现在</button> : null}
        {now.canFold ? <button className="btn-text" type="button" onClick={onFold} aria-expanded={now.open}>{now.open ? '收起' : '展开'}</button> : null}
      </div>
      {now.open ? (
        <>
          {now.items.map((a) => <Row key={a.id} a={a} onPick={onPick} />)}
          {now.none ? <p className="dg-now-note">这时没有在执行、在检查、已暂停或等你决定的任务。</p> : null}
          {now.more ? <p className="dg-now-note">{now.more}</p> : null}
          {now.held.length ? (
            <>
              <p className="dg-now-sub">停着的</p>
              {now.held.map((a) => <Row key={a.id} a={a} onPick={onPick} />)}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
