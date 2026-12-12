/**
 * The right panel's reads (the old `readAuxPanel`, boot.ts:4543, split into one query per route): the workspace
 * listing and its changed files, one file, the two sides of a changed file, the installed checks and a command's
 * handle. Freshness comes from the change hub's kinds table, not from a page reread.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { UncommittedFilesV1 } from '@dsh-workbench/workbench-contracts/workspace-files';
import type { RouteError } from '../../api/client.js';
import { pageTextOf } from '../../api/error-text.js';
import { useCoreQuery } from '../../api/hooks.js';
import {
  auxChangedRowsOf, auxCommandViewOf, auxDiffViewOf, auxFileListOf, auxFilePageOf,
  type AuxChangedRow, type AuxCommandHandle, type AuxCommandView, type AuxDiffView, type AuxFileList,
  type AuxFilePage, type AuxWorkspaceFile,
} from '../../view-model/aux-panel.js';

const workspaceRefOf = (scope: CoreScope | null) =>
  scope === null ? null : { aggregateType: 'Workspace', projectId: scope.projectId, workspaceId: scope.workspaceId };

export type WorkspaceChanges = {
  list: AuxFileList | null;
  /** null while the listing is not read; `files` is null when the listing was empty and nothing was checked. */
  diff: { files: UncommittedFilesV1 | null; checkedFirst: number | null; rows: AuxChangedRow[] } | null;
  /** The listing's or the changed-files read's failure, as page text. */
  error: string | null;
};

/**
 * `files/list` once, then `files/uncommitted` for its first 100 paths (READS-7: no call for an empty listing).
 * `checkedFirst` says how many it checked when that is not all of them. `peek` reads only what is already read (a
 * folded pane's count on the right strip, layout 121-176: no read of its own).
 */
export function useWorkspaceChanges(scope: CoreScope | null, { peek = false }: { peek?: boolean } = {}): WorkspaceChanges {
  const list = useCoreQuery<{ paths: string[]; partial: boolean }>(scope, 'files/list', { prefix: '' }, { enabled: !peek });
  const paths = list.data?.paths ?? [];
  const first = paths.slice(0, 100);
  const changed = useCoreQuery<UncommittedFilesV1>(scope, 'files/uncommitted', { workspace: workspaceRefOf(scope), paths: first },
    { enabled: !peek && first.length > 0 });
  const failed = list.error ?? changed.error;
  if (failed !== null) return { list: null, diff: null, error: pageTextOf(failed) };
  if (list.data === undefined || (first.length > 0 && changed.data === undefined)) return { list: null, diff: null, error: null };
  const files = first.length > 0 ? changed.data ?? null : null;
  return {
    list: auxFileListOf(paths), error: null,
    diff: {
      files, rows: auxChangedRowsOf(files),
      checkedFirst: list.data.partial === true || paths.length > first.length ? first.length : null,
    },
  };
}

/** 文件's note (SPEC-23): the failure, not_git, or the changed count with the part it checked; nothing before the read. */
export function changesNoteOf(changes: WorkspaceChanges): string {
  if (changes.error !== null) return changes.error;
  if (changes.diff === null) return '';
  if (changes.diff.files?.repository === 'not_git') return '不是 git 工作区';
  return '工作区 · 改动 ' + changes.diff.rows.length + ' 个文件' + checkedNoteOf(changes);
}

/** 未提交的改动和历史交付是两种范围。加载中、非 Git 和局部检查不能宣称整个工作区干净。 */
export function emptyDiffNoteOf(changes: WorkspaceChanges): string {
  if (changes.error || !changes.diff || changes.diff.files?.repository === 'not_git') return changesNoteOf(changes);
  const summary = changes.diff.rows.length ? '所选文件没有未提交的改动。'
    : changes.diff.checkedFirst !== null ? '已检查的前 ' + changes.diff.checkedFirst + ' 个文件没有未提交的改动。'
    : '当前工作区没有未提交的改动。';
  return summary + '这里仅对比工作区与最近一次提交。已提交的改动请在目标的“查看交付”中查看文件列表，或用 git show <提交编号> 查看具体差异。';
}

/** S36: " · 只核对了前 n 个文件" when the changed-files read did not check every file. */
export function checkedNoteOf(changes: WorkspaceChanges): string {
  const n = changes.diff?.checkedFirst;
  return typeof n === 'number' ? ' · 只核对了前 ' + n + ' 个文件' : '';
}

type FileVersion = { kind: 'working_tree' } | { kind: 'git'; commit: string };

function useFileReadQuery(scope: CoreScope | null, path: string | null, version: FileVersion) {
  return useCoreQuery<AuxWorkspaceFile>(scope, 'files/read', {
    workspace: workspaceRefOf(scope), path, maxBytes: 1_048_576, version,
  }, { enabled: path !== null });
}

/** One file page: `not_found` is 文件不在了; another failure is its page text (B1: the tab stays). */
export function useFilePageRead(scope: CoreScope | null, path: string | null): {
  file: AuxFilePage | null; note: string; reread(): void;
} {
  const read = useFileReadQuery(scope, path, { kind: 'working_tree' });
  const note = read.error === null ? '' : read.error.code === 'not_found' ? '文件不在了' : pageTextOf(read.error);
  return { file: read.data === undefined ? null : auxFilePageOf(read.data), note, reread: () => { void read.refetch(); } };
}

/** P3: one side of a changed file; `not_found` is a missing side (a new or deleted file), `unsupported` not text. */
function sideOf(read: { data?: AuxWorkspaceFile | undefined; error: RouteError | null }): { content: string | null } | 'not_text' | 'failed' | null {
  if (read.error !== null) return read.error.code === 'not_found' ? { content: null } : read.error.code === 'unsupported' ? 'not_text' : 'failed';
  return read.data === undefined ? null : { content: read.data.content };
}

/**
 * The Diff page's rows for the picked changed file (boot.ts:4657-4692): HEAD and the working tree are both read
 * (B2); a row without git's counts has no line diff (N1, N2); a failed side writes that row's page text only.
 */
export function useDiffView(scope: CoreScope | null, row: AuxChangedRow | null, files: UncommittedFilesV1 | null): AuxDiffView | null {
  const git = files !== null && files.repository === 'git' && row !== null && row.added !== null;
  const head = files !== null && files.repository === 'git' ? files.head : '';
  const before = useFileReadQuery(scope, git ? row.path : null, { kind: 'git', commit: head });
  const after = useFileReadQuery(scope, git ? row.path : null, { kind: 'working_tree' });
  if (row === null || files === null || files.repository !== 'git') return null;
  if (row.added === null) return auxDiffViewOf(row, null);
  const a = sideOf(before);
  const b = sideOf(after);
  if (a === 'failed' || b === 'failed') return { path: row.path, hunks: null, note: pageTextOf(before.error ?? after.error) };
  if (a === null || b === null) return null;
  if (a === 'not_text') return b === 'not_text' ? auxDiffViewOf(row, 'not_text') : auxDiffViewOf(row, { before: null, after: b.content, notText: 'before' });
  if (b === 'not_text') return auxDiffViewOf(row, { before: a.content, after: null, notText: 'after' });
  return auxDiffViewOf(row, { before: a.content, after: b.content });
}

export type InstalledCheck = { checkId: string; command: string; cwd: string; timeoutMs: number; line: string };

/** 121-147: the 命令 page lists the checks a check round runs (the same installed-checks registry). */
export function useInstalledChecks(scope: CoreScope | null): { rows: InstalledCheck[] | null; error: string | null } {
  const read = useCoreQuery<{ checks: Array<{ checkId: string; command: string; cwd: string; timeoutMs: number }> }>(
    scope, 'verification/installed-checks', { scope });
  if (read.error !== null) return { rows: null, error: pageTextOf(read.error) };
  return {
    error: null,
    rows: read.data === undefined ? null : read.data.checks.map((check) => ({
      checkId: check.checkId, command: check.command, cwd: check.cwd, timeoutMs: check.timeoutMs,
      line: check.cwd === '.' ? check.command : check.command + ' · 目录 ' + check.cwd,
    })),
  };
}

/** A command this page started: its handle's view; `not_found` is a Host that restarted (the record is gone). */
export function useCommandRun(scope: CoreScope | null, commandId: string | null): { view: AuxCommandView; error: string } {
  const read = useCoreQuery<AuxCommandHandle>(scope, 'commands/read', { commandId }, { enabled: commandId !== null });
  if (commandId === null) return { view: auxCommandViewOf(null), error: '' };
  if (read.error !== null) {
    return read.error.code === 'not_found' ? { view: auxCommandViewOf('gone'), error: '' } : { view: auxCommandViewOf(null), error: pageTextOf(read.error) };
  }
  return { view: auxCommandViewOf(read.data ?? null), error: '' };
}
