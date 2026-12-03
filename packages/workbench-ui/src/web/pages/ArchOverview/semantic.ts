/**
 * The semantic layer of one level (ArchOverview.dc.html :2197-2300 and the semantic part of `renderVals`,
 * :2933-3197; decision 87, batch 9): the right column's list (flows, this level's links, the ones that leave it, the
 * ones no module owns), the detail of one link, one module pair or one flow, and the lines to route. The page groups
 * links by this level's representatives (4-1 甲); a picked flow is drawn step by step; above 20 unordered pairs only
 * the hovered or selected pairs are drawn and each node counts its 联系.
 */
import type { ArchFlowRow, ArchLinkRow, ArchSemanticData, ArchSemanticEnd } from '../../view-model/arch-overview.js';
import type { LevelEdge } from '../../maps/arch-repo.js';
import type { ArchUi, Card, Ctx } from './facts.js';

export type SemRow = { sq: string; name: string; note: string; go(): void };
export type SemPanel = {
  title: string; loading: boolean; empty: boolean; error: boolean; errorText: string; blockError: string; cap: boolean; capText: string;
  flows: Array<{ name: string; note: string; go(): void }>; rows: SemRow[]; crossTitle: string; cross: SemRow[]; orphans: SemRow[];
};
export type SemDetail = {
  sq: string; name: string; word: string; sem: string; rows: Array<{ k: string; v: string }>;
  ev: Array<{ cls: string; text: string; title: string }> | null; items: SemRow[] | null; error: string | null; checking: boolean; removed: boolean;
  acts: Array<{ label: string; off: boolean; go(): void }>; mainHref: string | null; close(): void;
};
export type SemPair = { key: string; from: string; to: string; text: string; eligible: boolean; noteIds: string[] };
export type SemLayer = {
  panel: SemPanel | null; detail: SemDetail | null; edges: LevelEdge[]; pairs: SemPair[]; contacts: Record<string, number>;
  flow: ArchFlowRow | null; flowMark: Record<string, number[]>; flowMarkIn: Record<string, number[]>; flowNodes: Record<string, boolean>;
};
export type SemHooks = {
  set(patch: Partial<ArchUi>): void;
  check(items: Array<{ noteId: string; version: number }>, key: string): void;
  reload(): void;
  /** Main's address (with `?goal=`), for 在工作台右栏看这条流程. */
  mainHref: string;
};

export function semDot(row: ArchLinkRow): string {
  return 'sem-dot ' + (row.result === 'verified' ? 'ok' : row.result === 'broken' ? 'broken' : row.result === 'unverifiable' ? 'grey' : 'none');
}
/** The dot of a merged line is its worst row: broken > hollow > grey > green. */
export function semWorstDot(rows: ArchLinkRow[]): string {
  let best = ''; let rank = -1;
  for (const row of rows) {
    const cls = semDot(row);
    const at = cls.indexOf('broken') >= 0 ? 3 : cls.indexOf('none') >= 0 ? 2 : cls.indexOf('grey') >= 0 ? 1 : 0;
    if (at > rank) { rank = at; best = cls; }
  }
  return best;
}
/** A flow's id as `#flow=` writes it, without the platform's `f-` (B9-M3): a link and a picked flow compare by it. */
const flowKey = (noteId: string) => noteId.replace(/^f-/, '');
const endName = (end: ArchSemanticEnd | null) => (end ? (end.moduleName || end.moduleId || '') || (end.path ? end.path.split('/').pop()! : '') || '?' : '');
function endText(end: ArchSemanticEnd | null): string {
  if (!end) return '';
  const where = end.moduleName || end.moduleId || ''; const file = end.path || '';
  const sym = end.symbol ? (end.path ? '#' + end.symbol : end.symbol) : '';
  const path = file && file !== where ? file + sym : file ? sym : '';
  return [where, path].filter(Boolean).join(' · ') + (end.retired.length ? '（' + end.retired.join('、') + '）' : '');
}
function flowNote(flow: ArchFlowRow): string {
  const parts = [flow.steps.length + ' 步'];
  if (flow.gapTexts.length) parts.push(flow.gapTexts.length + ' 处接不上');
  if (flow.notCurrent.length) parts.push(flow.notCurrent.length + ' 步不在了');
  parts.push(flow.standing === 'eligible' ? '都对得上' : '暂不作数');
  return parts.join(' · ');
}

/** The hover card of one aggregated module pair: one row per link when there are several, and the standing split. */
export function semCardOf(c: Ctx, sd: ArchSemanticData, pair: SemPair): Card {
  const rows = pair.noteIds.map((id) => sd.links.find((row) => row.noteId === id)).filter((r): r is ArchLinkRow => !!r);
  const ok = rows.filter((row) => row.standing === 'eligible').length;
  const name = c.map.node(pair.from)?.name ?? pair.from; const to = c.map.node(pair.to)?.name ?? pair.to;
  if (rows.length === 1) {
    const row = rows[0]!;
    return { name: row.relationWord + ' · ' + name + ' → ' + to, lead: 'sq z10 ' + (row.result === 'verified' ? 's-satisfied' : 's-notyet'),
      state: { word: row.resultText, tx: 'tx-plain', tail: row.standing === 'eligible' ? '' : ' · 暂不作数' + (row.standingWhy ? '：' + row.standingWhy : '') },
      rows: [{ k: '负责', v: row.author }, ...(row.conclusion ? [{ k: '语义', v: row.conclusion, clamp2: true }] : []), { k: '种类', v: row.relationWord },
        ...(row.via ? [{ k: '经过', v: endText(row.via) }] : []), { k: '复查', v: row.freshWord }], hint: '点一下在右栏看详情' };
  }
  return { name: rows.length + ' 条联系 · ' + name + ' → ' + to, state: { word: ok + ' 条作数，' + (rows.length - ok) + ' 条暂不作数', tx: 'tx-plain', tail: '' },
    rows: [{ k: '负责', v: '' }, ...rows.slice(0, 6).map((row) => ({ k: row.relationWord, v: (row.keyText || row.resultWord) + ' · ' + row.resultWord + ' · ' + row.standingWord }))],
    hint: '点一下在右栏逐条列出' };
}

/** The layer at one level. `repAt` is this level's representative of a node (null when it is not under the level). */
export function semanticLayer(c: Ctx, s: ArchUi, lid: string, repAt: (id: string | null) => string | null, h: SemHooks): SemLayer {
  const R = c.map.repo; const sd = c.data.semantic; const set = h.set;
  const out: SemLayer = { panel: null, detail: null, edges: [], pairs: [], contacts: {}, flow: null, flowMark: {}, flowMarkIn: {}, flowNodes: {} };
  if (!s.semOn) return out;
  const semPick = s.semPick === undefined ? (sd ? sd.pick : null) : s.semPick;
  const semFlowPick = s.semFlow || (sd && sd.flowPick) || null;
  const flows = sd ? sd.flows : []; const links = sd ? sd.links : [];
  /* A representative at this level: the receipt's moduleId first, then (for a module that is this level itself) the
     path's child. An end outside this level is OUTSIDE, so it is listed in “另有 n 条连到这个模块外面”, never lost. */
  const OUTSIDE = '!outside';
  const inLevel = (id: string | null) => id === lid || (id ? R.anc(id).indexOf(lid) >= 0 : false);
  const endRep = (end: ArchSemanticEnd | null) => {
    if (!end || end.moduleId === null) return null;
    const r = repAt(end.moduleId); if (r) return r;
    if (inLevel(end.moduleId) && end.path) return repAt(end.path);
    return OUTSIDE;
  };
  const isRep = (id: string | null): id is string => !!id && id !== OUTSIDE;
  const repsOf = (row: ArchLinkRow) => ({ from: endRep(row.from), to: endRep(row.to) });
  /* One pair per current-level representative pair, in the receipt's direction. */
  const pairs = new Map<string, SemPair>();
  for (const row of links) {
    const { from, to } = repsOf(row);
    if (!isRep(from) || !isRep(to) || from === to) continue;
    const key = from + '|' + to;
    let pair = pairs.get(key);
    if (pair === undefined) { pair = { key, from, to, text: '', eligible: true, noteIds: [] }; pairs.set(key, pair); }
    pair.noteIds.push(row.noteId);
    if (row.standing === 'ineligible') pair.eligible = false;
  }
  for (const pair of pairs.values()) {
    const parts: string[] = [];
    for (const row of links) {
      if (pair.noteIds.indexOf(row.noteId) < 0) continue;
      const at = parts.findIndex((part) => part === row.relationWord || part.indexOf(row.relationWord + ' ') === 0);
      if (at < 0) parts.push(row.relationWord);
      else {
        const part = parts[at]!;
        parts[at] = part === row.relationWord ? row.relationWord + ' 2' : row.relationWord + ' ' + (Number(part.slice(row.relationWord.length + 1)) + 1);
      }
    }
    pair.text = parts.join('、');
  }
  const levelPairs = [...pairs.values()];
  /* The threshold and 联系 n count unordered pairs; the lines keep their directions. */
  const unordered = new Map<string, SemPair>();
  for (const p of levelPairs) { const key = [p.from, p.to].sort().join('|'); if (!unordered.has(key)) unordered.set(key, p); }
  out.pairs = levelPairs;
  const rankOf = (row: ArchLinkRow) => (row.result === 'broken' ? 0 : row.standing === 'ineligible' ? 1 : 2);
  const sorted = links.slice().sort((a, b) => (rankOf(a) - rankOf(b)) || (a.topic < b.topic ? -1 : 1));
  const rowsHere = sorted.filter((row) => { const r = repsOf(row); return isRep(r.from) && isRep(r.to); });
  const crossHere = sorted.filter((row) => { const r = repsOf(row); return (isRep(r.from) && r.to === OUTSIDE) || (r.from === OUTSIDE && isRep(r.to)); });
  const orphans = sorted.filter((row) => row.from.moduleId === null || row.to.moduleId === null);
  const flowRow = semFlowPick ? flows.find((flow) => flowKey(flow.noteId) === flowKey(semFlowPick)) || null : null;
  out.flow = flowRow;
  const linkRow = semPick ? links.find((row) => row.noteId === semPick) || null : null;
  const pairRow = s.semPair ? pairs.get(s.semPair) ?? null : null;
  const pickLink = (noteId: string) => () => set({ semPick: noteId, semPair: null, semFlow: null, semError: '' });
  const status = sd === null ? 'loading' : sd.status;
  const panel: SemPanel = {
    title: sd ? sd.totalText + (sd.counts.ineligible ? ' · 暂不作数共 ' + sd.counts.ineligible : '') : '正在读',
    loading: status === 'loading', empty: status === 'empty', error: status === 'error',
    errorText: sd ? sd.errorText : '连不上平台（网络断了，或平台没在运行）',
    blockError: sd && sd.status !== 'error' ? (sd.linkError || sd.flowError) : '', cap: status === 'cap', capText: sd ? sd.capText : '',
    flows: flows.map((flow) => ({ name: flow.topic, note: flowNote(flow), go: () => set({ semFlow: flow.noteId, semPick: null, semPair: null, semError: '' }) })),
    rows: rowsHere.map((row) => ({ sq: semDot(row),
      name: row.relationWord + ' · ' + endName(row.from) + ' → ' + endName(row.to) + (row.keyText ? ' · ' + row.keyText : ''),
      note: row.resultWord + (row.standingWhy ? ' · ' + row.standingWhy : '') + ' · ' + row.standingWord, go: pickLink(row.noteId) })),
    crossTitle: '另有 ' + crossHere.length + ' 条连到这个模块外面',
    cross: crossHere.map((row) => {
      const r = repsOf(row); const outside = isRep(r.from) ? row.to : row.from;
      return { sq: semDot(row), name: endName(outside), note: row.relationWord + ' · ' + row.resultWord + ' · ' + row.standingWord, go: pickLink(row.noteId) };
    }),
    orphans: orphans.map((row) => ({ sq: semDot(row), name: endName(row.from) + ' → ' + endName(row.to),
      note: '不属于任何模块 · ' + row.resultWord + ' · ' + row.standingWord, go: pickLink(row.noteId) })),
  };
  const stale = (key: string) => s.semErrorFor === key && (s.semStale || s.semRemoved);
  const checkAct = (key: string, label: string, items: Array<{ noteId: string; version: number }>) =>
    ({ label: s.semBusy === key ? '正在核对…' : label, off: !!s.semBusy, go: () => h.check(items, key) });
  const errorOf = (key: string) => (s.semError && s.semErrorFor === key ? s.semError : null);
  if (linkRow) {
    const key = linkRow.noteId;
    out.detail = {
      sq: semDot(linkRow), name: linkRow.relationWord + ' · ' + endName(linkRow.from) + ' → ' + endName(linkRow.to),
      word: linkRow.resultText + (linkRow.standing === 'ineligible' ? '；暂不作数' + (linkRow.standingWhy ? '：' + linkRow.standingWhy : '') : ''),
      sem: linkRow.conclusion || '（没有写下结论）',
      rows: [{ k: '种类', v: linkRow.relationWord }, { k: '从', v: endText(linkRow.from) }, { k: '到', v: endText(linkRow.to) },
        ...(linkRow.via ? [{ k: '经过', v: endText(linkRow.via) }] : []), ...(linkRow.keyText ? [{ k: '共用的名字', v: linkRow.keyText }] : []),
        { k: '作者', v: linkRow.author }, { k: '复查', v: linkRow.freshWord },
        ...(linkRow.flowTopics.length ? [{ k: '所在流程', v: linkRow.flowTopics.join('、') }] : [])],
      ev: linkRow.evidence.map((ev) => ({ cls: ev.broken ? 'is-broken' : '',
        text: ev.role + ' · ' + ev.path + (ev.line ? ' · 第 ' + ev.line + ' 行' : '') + (ev.broken ? ' · 找不到了' : ''), title: ev.path })),
      items: null, error: errorOf(key), checking: s.semBusy === key, removed: s.semRemoved && s.semErrorFor === key,
      acts: linkRow.version !== null && !stale(key) ? [checkAct(key, '重新核对', [{ noteId: linkRow.noteId, version: linkRow.version }])] : [],
      mainHref: null, close: () => set({ semPick: null, semError: '' }),
    };
  } else if (pairRow) {
    const pairLinks = pairRow.noteIds.map((id) => links.find((row) => row.noteId === id)).filter((r): r is ArchLinkRow => !!r);
    const versions = pairLinks.filter((row) => row.version !== null).map((row) => ({ noteId: row.noteId, version: row.version! }));
    const nameOf = (id: string) => c.map.node(id)?.name ?? id;
    out.detail = {
      sq: 'sem-dot none', name: pairLinks.length + ' 条联系 · ' + nameOf(pairRow.from) + ' → ' + nameOf(pairRow.to),
      word: pairLinks.filter((row) => row.standing === 'eligible').length + ' 条作数，' + pairLinks.filter((row) => row.standing === 'ineligible').length + ' 条暂不作数',
      sem: '', rows: [], ev: null,
      items: pairLinks.map((row) => ({ sq: semDot(row), name: row.relationWord + (row.keyText ? ' · ' + row.keyText : ''),
        note: row.resultWord + ' · ' + row.standingWord, go: () => set({ semPick: row.noteId, semPair: null }) })),
      error: errorOf(pairRow.key), checking: false, removed: false,
      acts: versions.length >= 1 && versions.length <= 20 && !stale(pairRow.key) ? [checkAct(pairRow.key, '重新核对这 ' + versions.length + ' 条', versions)] : [],
      mainHref: null, close: () => set({ semPair: null, semError: '' }),
    };
  } else if (flowRow) {
    const stepRows = flowRow.steps.map((step) => ({ k: step.mark, v: step.word
      + (step.problem === 'not_current' ? '：这条联系现在不在（撤回、被取代，或在等审），图上没有两端可画' : '') }));
    if (flowRow.gapTexts.length) stepRows.push({ k: '接不上', v: flowRow.gapTexts.join('；') });
    out.detail = {
      sq: 'sem-dot none', name: '流程 · ' + flowRow.topic, word: flowRow.statusText, sem: flowRow.conclusion || '（没有写下结论）',
      rows: [{ k: '作者', v: flowRow.author }, { k: '复查', v: flowRow.freshWord }, ...stepRows], ev: null, items: null,
      error: errorOf(flowRow.noteId), checking: s.semBusy === flowRow.noteId, removed: false,
      acts: flowRow.checkItems.length >= 1 && !stale(flowRow.noteId)
        ? [checkAct(flowRow.noteId, '重新核对这 ' + flowRow.checkItems.length + ' 条联系', flowRow.checkItems)] : [],
      mainHref: h.mainHref + '#flow=' + flowKey(flowRow.noteId), close: () => set({ semFlow: null, semError: '' }),
    };
  }
  out.panel = out.detail ? null : panel;
  /* lines: the flow's steps when one is picked, otherwise one aggregated line per module pair; above 20 pairs only the
     hovered/selected pairs (4-1 甲); a flow is drawn step by step, never aggregated. */
  const touched: Record<string, boolean> = {};
  if (linkRow) { const r = repsOf(linkRow); if (isRep(r.from) && isRep(r.to)) touched[r.from + '|' + r.to] = true; }
  if (pairRow) touched[pairRow.key] = true;
  if (s.semHover) touched[s.semHover] = true;
  if (s.hover) for (const p of levelPairs) if (p.from === s.hover || p.to === s.hover) touched[p.key] = true;
  const drawAll = unordered.size <= 20;
  const lanes: Record<string, number> = {};
  const addEdge = (id: string, a: string | null, b: string | null, text: string, cls: string, extra: Partial<LevelEdge> = {}) => {
    if (!isRep(a) || !isRep(b) || a === b) return;
    const lane = lanes[a + '|' + b] = lanes[a + '|' + b] || 0;
    lanes[a + '|' + b] = lane + 1;
    out.edges.push({ id, from: a, to: b, n: 1, noCount: true, semText: text, semCls: cls, semLane: lane, ...extra });
  };
  if (flowRow) {
    for (const step of flowRow.steps) {
      if (step.item && !step.inModule) {
        const bad = step.problem === 'broken' || step.problem === 'stale' || step.problem === 'unchecked' || step.item.standing === 'ineligible';
        addEdge('SEM|flow|' + flowRow.noteId + '|' + step.n, endRep(step.from), endRep(step.to), step.stepText,
          'ov-sem' + (bad ? ' is-inelig' : '') + ' lit', { semLinkId: step.item.noteId, semDot: semDot(step.item) });
      }
      if (step.item) {
        for (const id of [endRep(step.from), endRep(step.to)].filter((x): x is string => !!x)) {
          const bag = step.inModule ? out.flowMarkIn : out.flowMark;
          if ((bag[id] || []).indexOf(step.n) < 0) bag[id] = (bag[id] || []).concat([step.n]);
          out.flowNodes[id] = true;
        }
      }
    }
    const stepAt = (n: number) => flowRow.steps[n - 1] || null;
    /* Every gap on the same pair of nodes is one line and one label (item 7). */
    const gapGroups = new Map<string, { a: string; b: string; texts: string[] }>();
    const gap = (aStep: ArchFlowRow['steps'][number] | null, bStep: ArchFlowRow['steps'][number] | null, text: string) => {
      if (!aStep || !bStep) return;
      const a = endRep(aStep.to); const b = endRep(bStep.from);
      if (!isRep(a) || !isRep(b) || a === b) return;
      const group = gapGroups.get(a + '|' + b);
      if (group) group.texts.push(text); else gapGroups.set(a + '|' + b, { a, b, texts: [text] });
    };
    for (const n of flowRow.gapsAfter) gap(stepAt(n), stepAt(n + 1), '第 ' + n + '、' + (n + 1) + ' 步接不上');
    for (const n of flowRow.notCurrent) gap(stepAt(n - 1), stepAt(n + 1), '第 ' + n + ' 步不在了');
    for (const [key, group] of gapGroups) addEdge('SEM|gap|' + flowRow.noteId + '|' + key, group.a, group.b, group.texts.join('；'), 'ov-sem is-gap', { semGap: true });
  } else if (drawAll || Object.keys(touched).length > 0) {
    for (const p of levelPairs) {
      if (!drawAll && !touched[p.key]) continue;
      addEdge('SEM|pair|' + p.key, p.from, p.to, p.text, 'ov-sem' + (p.eligible ? '' : ' is-inelig') + (touched[p.key] ? ' lit' : ''), { semPairKey: p.key });
    }
  }
  if (!flowRow && !drawAll) {
    for (const p of unordered.values()) { out.contacts[p.from] = (out.contacts[p.from] || 0) + 1; out.contacts[p.to] = (out.contacts[p.to] || 0) + 1; }
  }
  return out;
}
