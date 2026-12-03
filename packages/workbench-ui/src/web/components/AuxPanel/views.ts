/**
 * The right panel's pure view rules (shared components §11): tab names and tips, the + menu, the 文件 tree rows, the
 * Diff rows and the 命令 row. Taken from the boards' `axView` (Plan.dc.html:3225, Main.dc.html:7058 for the
 * command row's run tip, Goals.dc.html:1283 for its busy and error); the sample branches are not carried over.
 */
import type {
  AuxChangedRow, AuxCommandView, AuxDiffHunk, AuxFileNode,
} from '../../view-model/aux-panel.js';

/** 'task' | 'arch' | 'files' | 'cmd' | 'cmd:<n>' | 'diff' | 'f:<path>' | a node page's own key. */
export type AuxTabKey = string;
/** A node opened in its own tab (右键新标签打开), or another page of the page's own (the decision card's 详情); the page
 * draws its detail. `tip` names a page that is not a node. */
export type AuxNodePage = { key: string; name: string; tip?: string };

export type AuxTabView = {
  key: AuxTabKey; name: string; on: boolean; cls: string; tip: string; dirty: boolean; canClose: boolean; closeLabel: string;
};

const TOOL_NAME: Record<string, string> = { files: '文件', cmd: '命令', diff: 'Diff' };
const TOOL_TIP: Record<string, string> = {
  task: '任务图', arch: '架构图', files: '文件：工作区的目录树', diff: 'Diff：Git（HEAD）↔ 工作区，逐行',
};

/** A second (third …) 命令 page is `cmd:2` (…), named 命令 2. */
export function cmdNumberOf(key: AuxTabKey): number {
  const m = /^cmd:(\d+)$/.exec(key);
  return m === null ? 0 : Number(m[1]);
}

export function isCommandTab(key: AuxTabKey): boolean {
  return key === 'cmd' || cmdNumberOf(key) > 0;
}

function toolNameOf(key: AuxTabKey): string {
  return TOOL_NAME[key] ?? (cmdNumberOf(key) > 0 ? '命令 ' + cmdNumberOf(key) : '');
}

/**
 * File pages with the same name get the shortest parent that tells them apart, in front (`app/main.ts`,
 * `ui/main.ts`); a node page whose name a file page also has reads "name · 节点".
 */
export function auxTabsOf(s: {
  current: AuxTabKey; tools: readonly string[]; pages: readonly string[]; extra: readonly AuxNodePage[];
  dirty(path: string): boolean;
}): AuxTabView[] {
  const twins = new Map<string, string[]>();
  for (const p of s.pages) {
    const base = p.split('/').pop()!;
    twins.set(base, [...(twins.get(base) ?? []), p]);
  }
  const tabName = new Map<string, string>();
  for (const [base, ps] of twins) {
    if (ps.length < 2) { tabName.set(ps[0]!, base); continue; }
    const dirs = ps.map((p) => p.split('/').slice(0, -1));
    const most = Math.max(...dirs.map((d) => d.length));
    let k = 1;
    const tail = (d: string[]) => d.slice(Math.max(0, d.length - k)).join('/');
    while (k < most && new Set(dirs.map(tail)).size < ps.length) k += 1;
    ps.forEach((p, i) => { const t = tail(dirs[i]!); tabName.set(p, t !== '' ? t + '/' + base : base); });
  }
  const tab = (key: string, name: string, canClose: boolean, isFile: boolean, tip: string): AuxTabView => {
    const on = s.current === key;
    return {
      key, name, on, cls: 'tab' + (isFile ? ' is-file' : '') + (on ? ' is-on' : ''), tip, canClose,
      closeLabel: '关闭 ' + tip, dirty: isFile && s.dirty(key.slice(2)),
    };
  };
  const fileNames = new Set(s.pages.map((p) => tabName.get(p)!));
  return [
    tab('task', '任务图', false, false, TOOL_TIP.task!),
    tab('arch', '架构图', false, false, TOOL_TIP.arch!),
    ...s.tools.map((k) => tab(k, toolNameOf(k), true, false, TOOL_TIP[k] ?? toolNameOf(k) + '：项目的命令，输出隐藏后仍保留')),
    ...s.pages.map((p) => tab('f:' + p, tabName.get(p)!, true, true, p)),
    ...s.extra.map((x) => tab(x.key, fileNames.has(x.name) ? x.name + ' · 节点' : x.name, true, false, x.tip ?? '节点详情：' + x.name)),
  ];
}

/** The + menu: 文件, 命令, Diff (已打开 when open); with 命令 open, also the next free 命令 page. */
export function newTabItemsOf(tools: readonly string[]): Array<{ key: string; label: string; open: boolean }> {
  const items = (['files', 'cmd', 'diff'] as const).map((key) => ({ key: key as string, label: TOOL_NAME[key]!, open: tools.includes(key) }));
  if (tools.includes('cmd')) {
    const used = tools.map(cmdNumberOf);
    let next = 2;
    while (used.includes(next)) next += 1;
    items.splice(2, 0, { key: 'cmd:' + next, label: '再开一个命令页（命令 ' + next + '）', open: false });
  }
  return items;
}

export type FileRowView = {
  key: string; kind: 'dir' | 'file' | 'more'; name: string; cls: string; ex: boolean | undefined;
  add: string; del: string; path: string;
};

/** One row per open level; 100 rows per folder, then 再显示 100 个. A changed file with git's counts shows them. */
export function fileRowsOf(
  tree: readonly AuxFileNode[], dirs: Readonly<Record<string, boolean>>, more: Readonly<Record<string, number>>,
  changed: readonly AuxChangedRow[], current: AuxTabKey,
): FileRowView[] {
  const byPath = new Map(changed.map((f) => [f.path, f]));
  const rows: FileRowView[] = [];
  const walk = (dirPath: string, items: readonly AuxFileNode[], depth: number) => {
    const d = ' d' + Math.min(depth, 9);
    const shown = 100 + (more[dirPath] ?? 0);
    for (const n of items.slice(0, shown)) {
      if (n.kids !== null) {
        const open = dirs[n.path] === true;
        rows.push({ key: n.path, kind: 'dir', name: n.name, cls: 'frow' + d + (open ? ' is-open' : ''), ex: open, add: '', del: '', path: n.path });
        if (open) walk(n.path, n.kids, depth + 1);
      } else {
        const ch = byPath.get(n.path);
        const counted = ch !== undefined && ch.added !== null;
        rows.push({
          key: n.path, kind: 'file', name: n.name, cls: 'frow' + d + (current === 'f:' + n.path ? ' is-on' : ''), ex: undefined,
          add: counted ? '+' + ch.added : '', del: counted ? '−' + ch.deleted : '', path: n.path,
        });
      }
    }
    if (items.length > shown) {
      rows.push({ key: dirPath + ':more', kind: 'more', name: '再显示 100 个（共 ' + items.length + ' 个）', cls: 'frow is-more' + d, ex: undefined, add: '', del: '', path: dirPath });
    }
  };
  walk('', tree, 0);
  return rows;
}

export type DiffRowView =
  | { hunk: true; text: string }
  | { hunk: false; cls: string; sign: string; o: string; n: string; text: string };

/** Git's hunks as rows; `compareDraft` heads each hunk "第 n 行起 · 磁盘 ↔ 草稿" (the conflict bar's 比较). */
export function diffRowsOf(hunks: readonly AuxDiffHunk[], compareDraft: boolean): DiffRowView[] {
  const rows: DiffRowView[] = [];
  for (const hunk of hunks) {
    rows.push({ hunk: true, text: compareDraft ? '@@ 第 ' + hunk.oldAt + ' 行起 · 磁盘 ↔ 草稿' : hunk.head });
    let oldLine = hunk.oldAt;
    let newLine = hunk.newAt;
    for (const [sign, text] of hunk.rows) {
      const added = sign === '+';
      const deleted = sign === '-';
      rows.push({
        hunk: false, text, cls: 'dl-row' + (added ? ' is-add' : deleted ? ' is-del' : ''),
        sign: added ? '+' : deleted ? '−' : '', o: added ? '' : String(oldLine++), n: deleted ? '' : String(newLine++),
      });
    }
  }
  return rows;
}

/** The row's local state: its output shown, a start or stop in flight, the last write's failure text. */
export type CommandRowLocal = { shown: boolean; starting: boolean; stopping: boolean; error: string };

export type CommandRowView = {
  name: string; line: string; word: string; dot: string; canRun: boolean; canCancel: boolean; runLabel: string;
  runOff: boolean; runTip: string; stopBusy: boolean; error: string; hasOut: boolean; shown: boolean; kept: boolean;
  keptText: string; toggleLabel: string; out: string;
};

/** Main's row (连点只发一次 while starting, the run tip without the grant) with Goals' busy stop and failure text. */
export function commandRowViewOf(
  row: { checkId: string; line: string }, view: AuxCommandView, local: CommandRowLocal, allowed: boolean,
): CommandRowView {
  const hasOut = view.out !== '';
  return {
    name: row.checkId, line: row.line,
    word: local.starting ? '正在启动' : view.word, dot: local.starting ? 'dot s-running' : view.dot,
    canRun: !local.starting && (view.phase === 'idle' || view.phase === 'ended'), canCancel: view.phase === 'running',
    runLabel: view.phase === 'idle' ? '运行' : '再运行', runOff: !allowed, runTip: allowed ? '' : '这个工作区没有开“跑命令”的授权',
    stopBusy: local.stopping, error: local.error, hasOut, shown: hasOut && local.shown, kept: hasOut && !local.shown,
    keptText: '输出已隐藏，仍然保留（' + view.outLines + ' 行）', toggleLabel: local.shown ? '隐藏输出' : '显示输出', out: view.out,
  };
}

/** The 命令 page's note line (Plan.dc.html:3559). */
export function commandNoteOf(read: { error: string | null; rows: number | null; allowed: boolean }): string {
  if (read.error !== null) return read.error;
  if (read.rows === null) return '';
  if (read.rows === 0) return '这个工作区还没有登记的检查命令。初始化或采用计划时批准的检查，会列在这里。';
  if (!read.allowed) return '这个工作区没有开“跑命令”的授权：命令能看，不能在这里运行。';
  return '命令在 Host 的工作区里运行；这里不是终端，没有输入。';
}
