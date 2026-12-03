/**
 * The text parts' readings (polish.md “文字件”, decision 121-178): what an agent's JSON answer is, a Goal's short
 * title, ids and paths in the page's words. Pure: the components only draw what these return. Elsewhere already:
 * times `localShortAt`, English codes `PHASE_WORD`/`QUERY_*_WORD`/`CHECK_*_WORD` (task-map.ts).
 */
import { asRecord, asText } from './values.js';
import { CHECK_RESULT_WORD, localFullAt, localShortAt } from './task-map.js';
import { secondsBetween } from './run-steps.js';
import type { NavData } from './nav.js';

/** A plan or open questions the planning model answered (schemaVersion 2): the summary is Markdown, `items` are the
 * candidate tasks' titles or the questions, `checks` how many checks adopting it installs. */
export type StructuredPlan = { kind: 'plan' | 'needs_decision'; summary: string; items: string[]; checks: number; full: string };
/** A registered check's stored report: the result, exit code, seconds and the output's last lines. */
export type StructuredCheckReport = {
  kind: 'check_report'; checkId: string; result: string; exitCode: number | null; seconds: number | null; tail: string; full: string;
};
/** The platform witness check's stored report (B06, `{roundRef, subjectRunRef, reportText}`): the executor's text. */
export type StructuredWitnessReport = { kind: 'witness_report'; text: string; full: string };
/** Any other JSON (or text that only looks like JSON): folded, `size` characters. */
export type StructuredOther = { kind: 'json'; size: number; full: string };
export type Structured = StructuredPlan | StructuredCheckReport | StructuredWitnessReport | StructuredOther | { kind: 'text' };

const LOOKS_JSON = /^\s*(?:\{\s*"|\[\s*\{)/;
const TAIL_LINES = 5;

/** What one agent answer or stored report is (old timeline `renderAssistantContent`): a known kind gets its summary,
 * other JSON is folded with its pretty text, everything else is prose (`text`). The witness's report carries no kind
 * of its own: `witness` says the report is that check's (its check runs no command). */
export function structuredOf(text: string, witness = false): Structured {
  if (!/^\s*[[{]/.test(text)) return { kind: 'text' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    return LOOKS_JSON.test(text) ? { kind: 'json', size: text.length, full: text } : { kind: 'text' };
  }
  const value = asRecord(parsed);
  const full = JSON.stringify(parsed, null, 2);
  if (value.schemaVersion === 2 && (value.kind === 'plan' || value.kind === 'needs_decision') && typeof value.summary === 'string') {
    const planning = value.kind === 'plan';
    const rows: unknown[] = planning ? listOf(asRecord(value.plan).tasks) : listOf(value.questions);
    const items = rows.map((row) => (planning ? asRecord(row).title : row)).filter((item): item is string => typeof item === 'string');
    return { kind: value.kind, summary: value.summary, items, checks: planning ? listOf(asRecord(value.setup).checks).length : 0, full };
  }
  if (witness && typeof value.reportText === 'string') return { kind: 'witness_report', text: value.reportText, full };
  if (value.kind === 'registered-check-report') {
    const seen = asRecord(value.observation);
    const outcome = asText(value.outcome);
    const output = [asText(asRecord(seen.stdout).text), asText(asRecord(seen.stderr).text)]
      .map((part) => part.replace(/\n$/, '')).filter((part) => part !== '').join('\n');
    return {
      kind: 'check_report', checkId: asText(value.checkId), result: CHECK_RESULT_WORD[outcome] ?? outcome,
      exitCode: typeof seen.exitCode === 'number' ? seen.exitCode : null,
      seconds: typeof seen.startedAt === 'string' && typeof seen.finishedAt === 'string' ? secondsBetween(seen.startedAt, seen.finishedAt) : null,
      tail: output.split('\n').slice(-TAIL_LINES).join('\n'), full,
    };
  }
  return { kind: 'json', size: text.length, full };
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A Goal's name everywhere but its own details: the first paragraph before “完成标准：” (the platform stores the
 * confirmed objective as “目标\n\n完成标准：\n- …”). */
export function goalTitleOf(objective: string): string {
  return (objective.split('完成标准：')[0]!.trim().split(/\n\s*\n/)[0] ?? '').trim();
}

/** Words where only words fit (a native hover, aria, quiet words): the inline marks InlineText would draw (backticks,
 * `**`) dropped. */
export function plainOf(text: string): string {
  return text.replace(/`([^`]*)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');
}

/** A Goal's name where only words fit (a native hover, aria, “目标 N「…」”): its title without its inline marks. */
export function goalNameOf(objective: string): string {
  return plainOf(goalTitleOf(objective));
}

type GoalNaming = { ordinal: number | null; objective: string };

/** A Goal on a line of its own: “目标 n · 名字” (`sep` between the two), the name alone when the Goal has no ordinal. */
export function goalLabelOf(goal: GoalNaming, sep = ' · '): string {
  return (goal.ordinal === null ? '' : '目标 ' + String(goal.ordinal) + sep) + goalNameOf(goal.objective);
}

/** 3a-8: a conflict's title, the later Goal first (as `goals/list.order` puts them), a Goal without an ordinal by its
 * name: the decision card and the Goals page's conflict say the same (wave-2 E7). */
export function conflictTitleOf(later: GoalNaming, earlier: GoalNaming): string {
  const word = (goal: GoalNaming) => (goal.ordinal === null ? goalNameOf(goal.objective) : String(goal.ordinal));
  return '目标 ' + word(later) + ' 与目标 ' + word(earlier) + ' 冲突';
}

/** A Goal named inside a sentence: “目标 N「名字」”, “目标「名字」” when it has no ordinal. */
export function goalQuoteOf(goal: GoalNaming): string {
  return '目标' + (goal.ordinal === null ? '' : ' ' + String(goal.ordinal)) + '「' + goalNameOf(goal.objective) + '」';
}

/** A long id nobody named: its first 12 characters, as the Done report's short digest. */
export function shortIdOf(id: string): string {
  return id.slice(0, 12);
}

/** A commit: 7 characters, as git writes it. */
export function shortCommitOf(sha: string): string {
  return sha.slice(0, 7);
}

/** The names the page already read, for ids met in text; `taskShape` is built once with them (`taskShapeOf`). */
export type IdNames = {
  /** `own`: the page's own Goal (the task map), named “目标 n” alone when it has a number (polish 121-178 package 3). */
  goals: readonly ({ goalId: string; own?: boolean } & GoalNaming)[];
  lines: readonly { sessionId: string; name: string }[];
  projects: readonly { projectId: string; name: string }[];
  tasks: readonly { taskId: string; title: string }[];
  taskShape: RegExp | null;
  /** The ids the names know (Goals, lines, projects) as written, standing alone, then `ID_SHAPE` (wave-2 D6: a Goal id
   * of any shape is named). */
  idShape: RegExp;
};

/** One piece of text; `full` (the whole id or path) goes into the hover when the piece was shortened. */
export type TextPart = { text: string; full?: string };

/** One id in the page's words: a Goal as “目标 N「名字」” (Decide's form), a Session as its line's name, a project as
 * its name, a task as its title; an id nobody named as `unnamedIdOf` writes it. */
export function idTextOf(id: string, names: IdNames): TextPart {
  const goal = names.goals.find((row) => row.goalId === id);
  if (goal !== undefined) return { text: goal.own === true && goal.ordinal !== null ? '目标 ' + String(goal.ordinal) : goalQuoteOf(goal), full: id };
  const known = names.lines.find((row) => row.sessionId === id)?.name ?? names.projects.find((row) => row.projectId === id)?.name
    ?? names.tasks.find((row) => row.taskId === id)?.title;
  if (known !== undefined) return { text: known, full: id };
  return unnamedIdOf(id);
}

/** The prefixes the platform puts before an id's hex, each with the word its kind reads as (a digest has none). */
const ID_KIND: ReadonlyArray<readonly [RegExp, string]> = [
  [/^sha256:/, ''], [/^goal-confirm:[\w.]+:/, '目标 '], [/^session-message-(?:forward-|transfer-reply-)?/, '消息 '], [/^session-/, 'Session '],
];

/** An id nobody named: a known prefix becomes its kind's word, the rest its first 12 characters; the whole id is kept. */
export function unnamedIdOf(id: string): TextPart {
  const kind = ID_KIND.find(([shape]) => shape.test(id));
  const bare = kind === undefined ? id : id.replace(kind[0], '');
  return bare.length > 12 ? { text: (kind?.[1] ?? '') + shortIdOf(bare), full: id } : { text: id };
}

/** The id shapes the platform writes into its sentences: a confirmed Goal, a message (forwarded, or a transfer's reply),
 * a Session, a digest, a project. */
const ID_SHAPE = /goal-confirm:[\w.]+:[0-9a-f]{64}|session-message-(?:forward-|transfer-reply-)?[0-9a-f]{64}|session-[0-9a-f]{64}|sha256:[0-9a-f]{64}|\b[0-9a-f]{32}\b/g;

/** A platform sentence with its ids in the page's words (`idTextOf`); the words between them stay as they are. */
export function idPartsOf(text: string, names: IdNames): TextPart[] {
  return splitBy(text, names.idShape, (id) => idTextOf(id, names));
}

/** `text` cut at each match of `shape` (a global pattern): a match as `named` writes it, the words between as they are. */
function splitBy(text: string, shape: RegExp, named: (match: string) => TextPart): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  for (const match of text.matchAll(shape)) {
    if (match.index > at) parts.push({ text: text.slice(at, match.index) });
    parts.push(named(match[0]));
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** The ids the page read, each standing alone in a sentence (`t-rules-254`, never inside `xt-rules-254`, a path
 * `src/rules.js` or a file name `rules.md`; a sentence's closing period is not a file name), the longest first; a task
 * id or a Goal id has no fixed shape, so only the ones the page read are named. Null without ids. */
function standaloneOf(ids: readonly string[]): string | null {
  const sorted = ids.filter((id) => id !== '').sort((a, b) => b.length - a.length);
  return sorted.length === 0 ? null : '(?<![\\w./:@\\\\-])(?:' + sorted.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    + ')(?![\\w/:@\\\\-]|\\.\\w)';
}

/** The names with their task and id shapes built once, for every sentence of one read. */
export function idNamesFrom(names: Omit<IdNames, 'taskShape' | 'idShape'>): IdNames {
  const tasks = standaloneOf(names.tasks.map((task) => task.taskId));
  const known = standaloneOf([...names.goals.map((goal) => goal.goalId), ...names.lines.map((line) => line.sessionId),
    ...names.projects.map((project) => project.projectId)]);
  return { ...names, taskShape: tasks === null ? null : new RegExp(tasks, 'g'),
    idShape: new RegExp((known === null ? '' : known + '|') + ID_SHAPE.source, 'g') };
}

/** A run of hex in a file name (an id the platform wrote into it): cut to 12, never named (a name inside a name). */
const LONG_HEX = /[0-9a-f]{16,}/g;

/** A path in the page's words: `%3A`-style escapes decoded; inside `root`, the path under it; another absolute path,
 * its file name with its hex runs cut to 12; `full` is the whole decoded path. */
export function pathTextOf(path: string, root: string | null): TextPart {
  let full = path;
  try { full = decodeURIComponent(path); } catch { /* a bare % is part of the name */ }
  const base = root === null ? '' : root.replace(/[\\/]+$/, '') + '/';
  if (base !== '/' && base !== '' && full.startsWith(base)) return { text: full.slice(base.length), full };
  if (/^(?:\/|[A-Za-z]:[\\/])/.test(full)) return { text: full.split(/[\\/]/).pop()!.replace(LONG_HEX, shortIdOf), full };
  return { text: full };
}

/** The names this page's navigation read gives ids: its Goals, its lines (archived ones too), its project (the
 * workspace's name from bootstrap) and the selected Goal's tasks. */
export function idNamesOf(nav: NavData): IdNames {
  return idNamesFrom({
    goals: nav.goals,
    lines: [...nav.lines, ...nav.archived].map((line) => ({ sessionId: line.key.sessionId, name: line.name })),
    projects: nav.scope === null || nav.projectName === '' ? [] : [{ projectId: nav.scope.projectId, name: nav.projectName }],
    tasks: (nav.tasks?.tasks ?? []).map((row) => ({ taskId: row.definition.taskId, title: row.definition.title })),
  });
}

/** The names of a read that has none (a task map node's failure facts): ids are only shortened. */
export const NO_NAMES: IdNames = idNamesFrom({ goals: [], lines: [], projects: [], tasks: [] });

/** A count of 5 to 12 digits standing alone in a sentence (not part of an id or a path); a leading zero or a longer
 * run (an id, a millisecond stamp) is not a count. */
const BIG_NUMBER = /(?<![\w.:/#-])[1-9]\d{4,11}(?![\w.:/-])/g;

/** An absolute path (two segments or more) starting at the line's start, a space, a bracket, a quote, a colon or “=”:
 * never inside a URL, a word (Chinese too: “读/写/执行”) or a home path `~/…`; or an ISO instant. */
const MACHINE_SHAPE = /(?<![\w./%~\-\p{Script=Han}])(?:[A-Za-z]:)?(?:\/[^\s/（）()，,；;「」'"`]+){2,}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/gu;

/** A platform sentence in the page's words (polish.md “名字和机器格式”): ids named (`idPartsOf`), a path as
 * `pathTextOf` writes it, an ISO instant as `localShortAt` (the whole local time in the hover), a task id the page read
 * as its title, a big count grouped; each shortened part keeps its whole value in `full` for the hover. */
export function textPartsOf(text: string, names: IdNames, root: string | null = null): TextPart[] {
  const tasks = names.taskShape;
  const machine = (value: string): TextPart => {
    if (/^\d/.test(value)) return { text: localShortAt(value), full: localFullAt(value) };
    const path = pathTextOf(value, root);
    return { text: path.text, full: path.full ?? value };
  };
  return splitBy(text, MACHINE_SHAPE, machine)
    .flatMap((part) => (part.full === undefined ? idPartsOf(part.text, names) : [part]))
    .flatMap((part) => (part.full === undefined && tasks !== null ? splitBy(part.text, tasks, (id) => idTextOf(id, names)) : [part]))
    .map((part) => (part.full === undefined ? { text: part.text.replace(BIG_NUMBER, groupDigits) } : part));
}

/** Digits grouped by thousands as written (a sentence's count never goes through Number: no digit changes). */
function groupDigits(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** A big number grouped by thousands (`113,811`, polish.md: 大数字分位); the maps, cards and sentences share it. */
export function fmtCount(n: number): string {
  return groupDigits(String(n));
}

/** The parts read as one line. */
export function textOf(parts: readonly TextPart[]): string {
  return parts.map((part) => part.text).join('');
}
