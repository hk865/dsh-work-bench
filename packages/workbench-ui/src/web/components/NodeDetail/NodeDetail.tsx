import { Fragment, type ReactNode } from 'react';
import { Button } from '../Button/index.js';
import { Icon } from '../Icon/index.js';
import { Fold, InlineText, Markdown } from '../Text/index.js';

export type NodeDetailItem = { sq: string; name: string; onGo(): void; onOver?: (() => void) | undefined; onOut?: (() => void) | undefined };
/** A path of the node: a file or folder opens (`onOpen`), a changed file also offers 看 Diff; a planned path stays text. */
export type NodeDetailFile = { parts: string[]; tip: string; onOpen?: (() => void) | undefined; onDiff?: (() => void) | undefined };
export type NodeDetailRelation = { k: string; items: NodeDetailItem[]; files: NodeDetailFile[]; lines: ReactNode[]; text: string | null };
export type NodeDetailAct = { label: string; onGo(): void };
/** A foldable part after 关系 (TaskMap: 架构, 参与): its title, how many things it holds, folded at first. */
export type NodeDetailSection = { title: string; count: number; body: ReactNode };

export type NodeDetailProps = {
  sq: string; name: string; tx: string; word: string;
  /** "：reason" after the state word, or empty. */
  why: string;
  /** The path, short (the Goal as 目标 n, `crumbNameOf`); `tip`, the whole name where it was shortened. */
  crumbs: ReadonlyArray<{ name: string; tip?: string | undefined; current: boolean; onGo(): void }>;
  /** Null leaves the line out (the task map page draws only what it has); the agent left out too (no page with the maps reads a real owner). */
  agent?: string | null | undefined; sem: string | null;
  /** The Goal's whole objective with its 完成标准 (a Goal node): the first place it is shown whole. */
  goalText?: string | null | undefined;
  /** Key facts beside the relation counts on the summary line (TaskMap: 计划要改 n 个文件). */
  facts?: readonly string[] | undefined;
  rel: readonly NodeDetailRelation[];
  /** The page's actions (`.d-acts`); a page that draws its own row (TaskMap: confirm cards, 停止) leaves it out. */
  acts?: ReadonlyArray<NodeDetailAct> | undefined;
  /** The other pinned nodes of this map (drawn under a map only). */
  pins: ReadonlyArray<{ sq: string; name: string; onGo(): void }>;
  pinned: boolean;
  /** A node page (its own tab) instead of the detail under a map. */
  page?: boolean | undefined;
  /** 关闭详情 (under a map). */
  onClose?: (() => void) | undefined;
  /** The close button's words (TaskMap: 关闭并取消固定 for a pinned node). */
  closeLabel?: string | undefined;
  /** Folds the detail to its head line under a map (Main, polish 121-178 package 3): 收起详情 / 展开详情 in the head. */
  fold?: { off: boolean; toggle(): void } | undefined;
  /** More state lines under the first one (TaskMap: review pending, the replay moment). */
  notes?: ReactNode;
  /** More foldable parts after 关系 (TaskMap: 架构, 参与). */
  sections?: readonly NodeDetailSection[] | undefined;
  /** What follows the parts, before the actions (TaskMap: 更多, the confirm cards, its own actions and failures). */
  children?: ReactNode;
};

/** A long field (目标原文, 语义): two lines at first with 展开, drawn as Markdown (polish 121-178 package 3). */
const longField = (text: string) => <Fold lines={2}><Markdown text={text} className="" /></Fold>;

/** A part that folds (`details`): its title and count always shown; folded or open it keeps its place while the person
 * moves from node to node (the element stays, so its state does). */
function Part({ title, count, open = false, children }: { title: string; count: number; open?: boolean; children: ReactNode }) {
  return (
    <details className="d-part" open={open}>
      <summary><Icon name="chevDown" size="xs" /><span>{title}</span><span className="num">{count}</span></summary>
      {children}
    </details>
  );
}

const relBody = (groups: readonly NodeDetailRelation[]) => (
  <div className="d-rel">
    {groups.map((gr) => [
      <span key={gr.k + ':k'} className="k">{gr.k}</span>,
      <span key={gr.k + ':v'} className="d-items">
        {gr.items.map((it, i) => (
          <button key={i} className="d-item" type="button" onClick={it.onGo} onMouseEnter={it.onOver} onMouseLeave={it.onOut}
            onFocus={it.onOver} onBlur={it.onOut}><span className={it.sq} aria-hidden="true" />{it.name}</button>
        ))}
        {gr.files.map((f, i) => (
          <span key={i} className="d-fline">
            {f.onOpen ? (
              <button className="d-file is-link" type="button" onClick={f.onOpen} title={f.tip}>{f.parts.map((p, k) => <span key={k}>{p}</span>)}</button>
            ) : <span className="d-file" title={f.tip}>{f.parts.map((p, k) => <span key={k}>{p}</span>)}</span>}
            {f.onDiff ? <button className="btn-text" type="button" onClick={f.onDiff} title="Git（HEAD）↔ 工作区，逐行">看 Diff</button> : null}
          </span>
        ))}
        {gr.lines.map((ln, i) => <span key={i} className="d-line">{ln}</span>)}
        {gr.text !== null ? <span className="d-line">{gr.text}</span> : null}
      </span>,
    ])}
  </div>
);
/* a part's count. 关系: the tasks it lists, the entries the summary line counts (依赖, 后续, 重叠, 任务, 阶段…), so the two
   agree; a path, a one-line fact (正在跑, 处置…) and a sentence (“无”, 另有 n 个) are not counted (polish 121-178 package 3,
   M10). 返工: what it lists, a task's rounds (lines) or a group's reworked tasks (items). */
const sizeOf = (groups: readonly NodeDetailRelation[], of: ReadonlyArray<'items' | 'lines'>) =>
  groups.reduce((n, g) => n + of.reduce((m, k) => m + g[k].length, 0), 0);

/**
 * The node detail (Main.dc.html:1963-2028 = Decide = Done, the newest copy: pinned list and mark, relation lines,
 * the page's own actions; TaskMap.dc.html:609-746 adds its blocks through `notes`, `sections` and `children`), summary
 * first (polish 121-178 package 3, M10): the title whole, the state, who is responsible and the key counts; the short
 * path; the long fields two lines with 展开; then 关系, 返工 and the page's parts, each folding, its count in its title.
 * In a narrow side the labels sit above their values (`.detail` is a size container, kit.css).
 */
export function NodeDetail(d: NodeDetailProps) {
  const closeLabel = d.closeLabel ?? '关闭详情';
  const head = (
    <div className="d-head">
      <span className={d.sq} aria-hidden="true" />
      <InlineText text={d.name} className="d-title" wrap />
      {d.pinned ? <span className="d-pinned">已固定</span> : null}
      {d.fold ? (
        <Button kind="icon" size="sm" icon={d.fold.off ? 'chevUp' : 'chevDown'} onClick={d.fold.toggle}
          aria-label={d.fold.off ? '展开详情' : '收起详情'} title={d.fold.off ? '展开详情' : '收起详情'} aria-expanded={!d.fold.off} />
      ) : null}
      {d.onClose ? (
        <Button kind="icon" size="sm" icon="close" onClick={d.onClose} aria-label={closeLabel} title={closeLabel} />
      ) : null}
    </div>
  );
  if (d.fold?.off) return <section className="detail is-folded" aria-label="节点详情">{head}</section>;
  const rework = d.rel.filter((g) => g.k === '返工');
  const rel = d.rel.filter((g) => g.k !== '返工');
  const counts = [...rel.filter((g) => g.k !== '' && g.items.length > 0).slice(0, 3).map((g) => g.k + ' ' + String(g.items.length)), ...(d.facts ?? [])];
  return (
    <section className={'detail' + (d.page ? ' is-page' : '')} aria-label="节点详情">
      {d.pins.length > 0 ? (
        <div className="d-pins">
          <span>已固定</span>
          {d.pins.map((p, i) => (
            <button key={i} className="d-item" type="button" onClick={p.onGo}><span className={p.sq} aria-hidden="true" />{p.name}</button>
          ))}
        </div>
      ) : null}
      {head}
      <p className="d-state"><span className={d.tx}>{d.word}</span>{d.why}</p>
      {d.notes}
      {d.agent ? <p className="d-facts">负责的 Agent：{d.agent}</p> : null}
      {counts.length > 0 ? <p className="d-facts">{counts.join(' · ')}</p> : null}
      <dl className="d-dl">
        <dt>路径/归属</dt>
        <dd>
          <span className="d-crumbs">
            {d.crumbs.map((c, i) => (
              <Fragment key={i}>
                {i > 0 ? <span className="sep">/</span> : null}
                <button className={'c' + (c.current ? ' is-on' : '')} type="button" onClick={c.onGo} title={c.tip}>{c.name}</button>
              </Fragment>
            ))}
          </span>
        </dd>
        {d.goalText ? <><dt>目标原文</dt><dd>{longField(d.goalText)}</dd></> : null}
        {d.sem !== null ? <><dt>语义</dt><dd>{longField(d.sem)}</dd></> : null}
      </dl>
      <Part title="关系" count={sizeOf(rel, ['items'])} open>{relBody(rel)}</Part>
      {rework.length > 0 ? <Part title="返工" count={sizeOf(rework, ['items', 'lines'])}>{relBody(rework)}</Part> : null}
      {(d.sections ?? []).map((s) => <Part key={s.title} title={s.title} count={s.count}>{s.body}</Part>)}
      {d.children}
      {d.acts ? (
        <div className="d-acts">
          {d.acts.map((a) => <button key={a.label} className="btn-text" type="button" onClick={a.onGo}>{a.label}</button>)}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A path in a node's detail (Main.dc.html:6793 `axFileItem`, data mode): a file opens its page, a folder opens 文件
 * at it, a changed file also offers 看 Diff; a path not in the listing stays text. Before the listing is read every
 * path is taken for a file.
 */
export function detailFileOf(
  path: string, listing: { files: ReadonlySet<string>; dirs: ReadonlySet<string> } | null, changed: boolean,
  open: { file(path: string): void; dir(path: string): void; diff(path: string): void },
): NodeDetailFile {
  const isFile = listing === null || listing.files.has(path);
  const isDir = !isFile && listing !== null && listing.dirs.has(path);
  const parts = path.split('/').map((x, i, a) => (i < a.length - 1 ? x + '/' : x));
  return {
    parts,
    tip: isFile ? '打开文件：' + path : isDir ? '在“文件”里展开：' + path : path + '（仓库里还没有这个文件）',
    onOpen: isFile ? () => open.file(path) : isDir ? () => open.dir(path) : undefined,
    onDiff: changed ? () => open.diff(path) : undefined,
  };
}
