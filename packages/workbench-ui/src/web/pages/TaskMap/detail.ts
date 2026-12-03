/**
 * The right column's node detail (TaskMap.dc.html `detailOf` 1395-1447, `dagDetail` 3214-3507, `participation`
 * 3509-3521): the head is today's state; while replaying, a second line, 负责 and the relation squares are at the
 * cursor. A Task reads the adapted `graph/detail` (when `detailFor` matches) for its owner, reason, files, participants
 * and the intervention rows. Pure: the buttons are described by `kind`, the page wires them.
 */
import { crumbNameOf, crumbsOf } from '../../maps/tree.js';
import { stamp, timeText } from '../../maps/time.js';
import type { TrackModel } from '../../maps/track.js';
import type { TaskMapData, TaskMapOverlapGate } from '../../view-model/task-map.js';
import type { DagGraph } from '../../maps/dag.js';
import type { TextPart } from '../../view-model/text.js';
import {
  attemptHow, attemptText, countLine, groupAt, groupSq, lastAt, liveWhy, pendingWorkText, runningValue, sqAt, taskAgent, taskIdOf,
  taskNote, wordOf, type StatesAt, type TmNode, type TmTree,
} from './model.js';

export type RelItem = { id: string; name: string; sq: string; line: boolean };
export type RelGroup = { k: string; items: RelItem[]; files: Array<{ full: string; parts: string[] }>; lines: TextPart[][]; text: string };
export type DetailAct =
  | { key: string; label: string; off: boolean; kind: 'hold' }
  | { key: string; label: string; off: boolean; kind: 'disp'; to: 'active' | 'deferred' | 'cancelled' }
  | { key: string; label: string; off: boolean; kind: 'gate'; moduleId: string }
  | { key: string; label: string; off: boolean; kind: 'line'; line: { id: string; archived: boolean; role: string } }
  | { key: string; label: string; off: boolean; kind: 'outline' | 'dag' | 'pin' | 'unpin' };

export type DetailConfirm = {
  title: string; line: string; confirmLabel: string; gate: TaskMapOverlapGate | null; to: 'active' | 'deferred' | 'cancelled' | null;
  reasonLabel: string; reasonHint: string; keepLabel: string; busy: boolean; error: string;
};

export type DetailView = {
  id: string; isTask: boolean; sq: string; name: string; tx: string; word: string; why: string;
  at: { time: string; word: string; tx: string; why: string } | null;
  reviewPending: string; pendingWork: string;
  /** The path, the Goal named short (`crumbNameOf`); `tip` its whole name. */
  crumbs: Array<{ id: string; name: string; tip: string; cls: string }>;
  /** The Goal node's whole objective (目标原文); empty elsewhere. `facts`: key counts for the summary line. */
  goalText: string; facts: string[];
  agent: string; sem: string; rel: RelGroup[];
  arch: { sum: string; groups: Array<{ crumb: string; files: Array<{ path: string; name: string; sq: string; tagCls: string; tag: string }> }> } | null;
  lines: { rows: Array<{ id: string; name: string; text: string; archived: boolean; role: string }>; none: boolean; note: string } | null;
  more: { need: string; attempt: string } | null;
  /** The failure facts; a failed check's command is its `code` (polish 121-178 第 4 包). */
  fail: Array<{ k: string; v: string; code?: string | undefined }>;
  canHandle: boolean;
  stop: { off: boolean } | null;
  stopConfirm: boolean;
  confirm: DetailConfirm | null;
  acts: DetailAct[];
  errors: { hold: string; stop: string; disp: string };
};

/** The page state the detail reads: the per-Task in-flight tables, the open card, the failures. */
export type DetailState = {
  view: 'dag' | 'outline' | 'lanes';
  stopConfirm: string | null; stopBusy: Readonly<Record<string, boolean>>; stopError: { id: string; text: string } | null;
  holdBusy: Readonly<Record<string, boolean>>; holdError: { id: string; text: string } | null;
  gateBusy: Readonly<Record<string, boolean>>;
  dispConfirm: { id: string; to?: 'active' | 'deferred' | 'cancelled'; moduleId?: string; error?: string } | null;
  dispBusy: Readonly<Record<string, boolean>>; dispError: { id: string; text: string } | null;
  dispNote: string;
};

const grp = (k: string, items: RelItem[], text = ''): RelGroup => ({ k, items, files: [], lines: [], text });
/** Sentences, each in parts: a shortened id or path keeps its whole for the hover (polish.md R4). */
const partsGrp = (k: string, lines: TextPart[][]): RelGroup => ({ k, items: [], files: [], lines, text: '' });
const lineGrp = (k: string, lines: string[]): RelGroup => partsGrp(k, lines.map((text) => [{ text }]));

export function detailView(c: { tree: TmTree; data: TaskMapData; M: TrackModel; G: DagGraph; N: StatesAt },
  id: string, S: StatesAt, st: DetailState): DetailView | null {
  const { tree, data, M, G, N } = c;
  const n = tree.byId.get(id);
  if (!n) return null;
  const goalSt = data.goal.st;
  const crumbs = crumbsOf(tree, id).map((x, i, a) => ({ id: x.id, name: crumbNameOf(x), tip: x.name, cls: 'c' + (i === a.length - 1 ? ' is-on' : '') }));
  const sqT = (tid: string) => 'sq z8 ' + sqAt(S.map.get(tid)?.st ?? tree.byId.get(tid)?.st ?? 'pending');
  const atRow = (x: { word: string; st: string; why: string }) => (S.live ? null : { time: '在 ' + timeText(S.t), word: x.word, tx: 'tx-' + x.st, why: x.why ? '：' + x.why : '' });
  const real = n.kind === 'task' && data.detailFor === taskIdOf(id) && data.detail ? data.detail : null;
  const out: DetailView = {
    id, isTask: n.kind === 'task', sq: '', name: n.name, tx: '', word: '', why: '', at: null,
    reviewPending: real && real.reviewPending ? real.reviewPendingText : '', pendingWork: n.kind === 'goal' ? pendingWorkText(data) : '',
    crumbs, goalText: n.kind === 'goal' ? data.goal.objective ?? '' : '', facts: [], agent: '', sem: n.source.sem || '', rel: [], arch: null, lines: null, more: null, fail: [], canHandle: false,
    stop: null, stopConfirm: false, confirm: null, acts: [], errors: { hold: '', stop: '', disp: '' },
  };
  if (n.kind === 'task') {
    const x = S.map.get(id) ?? { word: '', st: 'pending', why: '' };
    out.at = atRow(x);
    out.sq = 'sq ' + sqAt(n.st);
    out.tx = 'tx-' + n.st;
    out.canHandle = ['decide', 'failed', 'blocked'].includes(n.st);
    const suffix = (n.source.gate ? '（验收）' : '') + (n.source.optional ? '（可选）' : '');
    out.word = real ? real.word + (n.source.optional ? '（可选）' : '') : wordOf(n.st) + suffix;
    out.agent = real && real.hasOwner ? real.owner : taskAgent(data, n);
    if (out.agent && !S.live) out.agent += '（现在）';
    const why = liveWhy(tree, M, N, id, real && real.why ? real.why : n.why);
    out.why = (why ? '：' + why : '') + taskNote(n);
    out.errors.hold = st.holdError?.id === id ? st.holdError.text : '';
    out.errors.stop = st.stopError?.id === id ? st.stopError.text : '';
    out.errors.disp = st.dispError?.id === id ? st.dispError.text : '';
    const run = n.source.running ?? null;
    out.stopConfirm = !!(run && !run.stopping && S.live && st.stopConfirm === id);
    out.fail = (real?.failure ?? []).map((f) => ({ k: f.k, v: f.v + (S.live ? '' : '（现在）'), code: f.code }));
    const confirmState = st.dispConfirm && st.dispConfirm.id === id && S.live ? st.dispConfirm : null;
    const gates = real?.overlapGates ?? [];
    const gate = confirmState?.moduleId ? gates.find((g) => g.ref.moduleId === confirmState.moduleId) ?? null : null;
    const r = lastAt(M, id, N.t, 'run');
    const att = n.source.att;
    out.more = { need: n.source.optional ? '可选' : '必需',
      attempt: typeof att === 'number' && att >= 2 ? [attemptText(att), attemptHow(r ? r.attempt : null, n.source.reworkCap, 'card')].filter(Boolean).join(' · ') : '' };
    out.stop = run && !run.stopping && S.live ? { off: !!st.stopBusy[id] } : null;
    /* 依赖 / 后续: the real edges (transitive ones included); a line means "needs an output of" */
    const item = (tid: string): RelItem => ({ id: tid, name: tree.byId.get(tid)?.name ?? '', sq: sqT(tid), line: true });
    const deps = (G.deps.get(id) ?? []).filter((d) => tree.byId.has(d));
    const next = (G.next.get(id) ?? []).filter((d) => tree.byId.has(d));
    out.rel = [grp('依赖', deps.map(item), deps.length ? '' : '无'), grp('后续', next.map(item), next.length ? '' : '无')];
    if (n.source.rework?.length) out.rel.push(partsGrp('返工', n.source.rework));
    const ov = real?.overlaps ?? [];
    if (ov.length) out.rel.push(grp('重叠', ov.slice(0, 6).map((o) => ({ id: o.id, name: o.text, sq: sqT(o.id), line: false })),
      ov.length > 6 ? '另有' + (real!.overlapsComplete ? ' ' : '至少 ') + (ov.length - 6) + ' 个任务也改这些文件' : ''));
    if (deps.length) out.rel.push(grp('', [], '依赖是需要它的产出，不必等它整个结束' + (ov.length ? '；没有连线的也会改同一个文件' : '')));
    if (real?.disposition) out.rel.push(lineGrp('处置', [real.disposition.text]));
    if (real?.holds.length) out.rel.push(lineGrp('暂缓', real.holds.map((h) => h.text)));
    for (const g of gates) out.rel.push(grp('同模块门', [], g.text));
    if (real?.dispatch && real.dispatch.lines.length) out.rel.push(lineGrp('派活请求', real.dispatch.lines));
    if (real?.stop && real.stop.lines.length) out.rel.push(lineGrp('叫停', real.stop.lines));
    if (run) out.rel.push(lineGrp('正在跑', [runningValue(run, false, S.live)]));
    if (n.source.gaps) out.rel.push(lineGrp('缺项', [n.source.gaps + (S.live ? '' : '（现在）')]));
    if (real?.anchors.length) out.rel.push(lineGrp('异常锚点', real.anchors));
    if (S.live && real?.holdRelease?.available) out.acts.push({ key: 'hold', label: '撤销暂缓', off: !!st.holdBusy[id], kind: 'hold' });
    /* a satisfied Task's disposition is final, a gate never changes, a cancelled Goal refuses every plan change */
    const canDispose = S.live && !n.source.gate && goalSt !== 'cancelled';
    const choices: Array<['active' | 'deferred' | 'cancelled', string]> = canDispose && n.st !== 'satisfied'
      ? (n.st === 'deferred' ? [['active', '恢复任务'], ['cancelled', '取消任务']] : [['deferred', '延后任务'], ['cancelled', '取消任务']]) : [];
    for (const [to, label] of choices) out.acts.push({ key: 'disp:' + to, label, off: !!st.dispBusy[id], kind: 'disp', to });
    if (S.live) {
      for (const g of gates) {
        out.acts.push({ key: 'gate:' + g.ref.moduleId, label: gates.length === 1 ? '放开' : '放开 · ' + g.moduleName, off: !!st.gateBusy[id], kind: 'gate', moduleId: g.ref.moduleId });
      }
    }
    const to = confirmState?.to ?? null;
    if (gate) {
      out.confirm = { title: '放开同模块门？', line: '放开后，这个任务就不用再等模块“' + gate.moduleName + '”。', confirmLabel: '放开', gate, to: null,
        reasonLabel: '理由（必填）', reasonHint: '写下放开这道门的理由', keepLabel: '不放开', busy: !!st.gateBusy[id], error: confirmState?.error ?? '' };
    } else if (to !== null) {
      const prefix = n.st === 'running' || n.st === 'verifying' ? '进行中的执行会先停下。' : '';
      const gateNames = (G.next.get(id) ?? []).filter((tid) => tree.byId.get(tid)?.source.gate).map((tid) => '“' + tree.byId.get(tid)!.name + '”');
      out.confirm = {
        title: to === 'deferred' ? '延后这个任务？' : to === 'cancelled' ? '取消这个任务？' : '恢复这个任务？',
        line: to === 'deferred' ? prefix + '延后后它不再推进；恢复或取消之前，目标不能完成。'
          : to === 'cancelled' ? prefix + '取消后它不再画在任务图里，列在图下“已取消”里；执行和检查记录都保留，之后可以在那里恢复。'
            + (gateNames.length ? gateNames.join('、') + '（验收）也等它，取消前先确认验收不再需要它。' : '')
            : '恢复后它回到目标里，平台照常安排领取。',
        confirmLabel: to === 'deferred' ? '延后任务' : to === 'cancelled' ? '取消任务' : '恢复任务', gate: null, to,
        reasonLabel: '原因（可选）', reasonHint: '写下为什么，会记进这次计划改动', keepLabel: '不了', busy: false, error: '',
      };
    }
    if (real?.filesUnknown) out.rel.push(grp('改过', [], '改动未知'));
    const groups = real && real.hasFiles ? real.files.map((g) => ({ crumb: g.crumb, files: g.files.map((f) => ({ path: f.path, name: f.name,
      sq: f.certainty === 'planned' ? '' : 'sq z8 ' + (f.certainty === 'definite' ? 's-satisfied' : 's-pending'),
      tagCls: 'tag' + (f.certainty === 'planned' ? '' : ' is-act'), tag: f.tag })) })) : [];
    const nPlan = real?.plannedFileCount ?? 0;
    const changed = !!real && real.hasFiles && real.files.some((g) => g.files.some((f) => f.certainty !== 'planned'));
    const idle = ['pending', 'claimable', 'future', 'deferred'].includes(n.st);
    const sum = [nPlan ? '计划要改 ' + nPlan + ' 个文件' : '',
      changed ? '实际改过／可能改过（现在）' + (real!.filesNote ? ' · ' + real!.filesNote : '') : nPlan && idle ? '还没开始改' : ''].filter(Boolean).join(' · ');
    out.arch = groups.length ? { sum, groups } : null;
    if (nPlan) out.facts.push('计划要改 ' + String(nPlan) + ' 个文件');
    /* 参与: the adapted participants; unread or incomplete says so instead of "none" */
    if (real && real.participantsLoaded) {
      const rows = real.participants.map((p) => ({ id: p.key ? p.key.projectId + '/' + p.key.sessionId : '', name: p.name, text: p.text, archived: p.archived, role: p.role || '' }));
      const complete = real.participantsComplete;
      const toNow = !S.live && complete && rows.length > 0;
      out.lines = { rows, none: complete && rows.length === 0,
        note: toNow ? '到现在为止的参与，不只到 ' + stamp(S.t) : !complete ? '参与线还没读完，只显示已读到的' : '' };
      const first = rows[0];
      if (first) out.acts.push({ key: 'line', label: '在轨道里看它的工作线', off: false, kind: 'line', line: { id: first.id, archived: first.archived, role: first.role } });
    }
  } else {
    const isRoot = n.kind === 'goal';
    const count = countLine(n);
    const g = groupAt(n, S);
    out.at = atRow({ word: g.line, st: 'plain', why: '' });
    out.sq = 'sq ' + (isRoot ? 's-' + goalSt : groupSq(n, 'collapsed', goalSt));
    out.tx = isRoot ? 'tx-' + goalSt : 'tx-plain';
    out.word = isRoot ? data.goal.word : count;
    out.why = isRoot ? ' · ' + count : '';
    out.agent = isRoot ? data.dag.goalOwner : '';
    if (out.agent && !S.live) out.agent += '（现在）';
    /* a group's lists: today's, or at t while replaying (its squares at t, its Tasks active at t) */
    const itemSq = (k: TmNode) => 'sq z8 ' + (S.live ? (k.kids.length ? groupSq(k, 'collapsed', goalSt) : sqAt(k.st))
      : k.kids.length ? groupAt(k, S).sq : sqAt(S.map.get(k.id)?.st ?? k.st));
    const itemG = (k: TmNode, tail = ''): RelItem => ({ id: k.id, name: k.name + tail, sq: itemSq(k), line: false });
    const active = (k: TmNode) => (S.live ? isActive(k.st) : !!S.map.get(k.id) && isActive(S.map.get(k.id)!.st));
    if (isRoot) out.rel = [grp('阶段', n.kids.filter((k) => k.kind === 'stage').map((k) => itemG(k)))];
    else if (n.kids.some((k) => k.kids.length)) out.rel = [grp('批次', n.kids.map((k) => itemG(k)))];
    else {
      const act = n.kids.filter(active);
      out.rel = [grp('任务', act.slice(0, 8).map((k) => itemG(k)), act.length > 8 ? '另有 ' + (act.length - 8) + ' 个'
        : act.length ? '' : S.live ? '没有进行中或需要处理的任务' : '这时没有进行中或需要处理的任务')];
    }
    const rw: TmNode[] = [];
    const wr = (k: TmNode) => { if (k.kind === 'task' && k.source.rework?.length) rw.push(k); k.kids.forEach(wr); };
    wr(n);
    if (rw.length) {
      out.rel.push(grp('返工', rw.slice(0, 8).map((k) => itemG(k, '，返工 ' + k.source.rework!.length + ' 次' + (S.live ? '' : '（到现在）'))),
        rw.length > 8 ? '另有 ' + (rw.length - 8) + ' 个任务返工过' : ''));
    }
  }
  if (st.view !== 'outline') out.acts.push({ key: 'outline', label: '在大纲里看', off: false, kind: 'outline' });
  if (st.view !== 'dag') out.acts.push({ key: 'dag', label: '在 DAG 里看', off: false, kind: 'dag' });
  return out;
}

const isActive = (st: string) => ['decide', 'failed', 'blocked', 'running', 'verifying', 'waiting', 'claimable'].includes(st);
