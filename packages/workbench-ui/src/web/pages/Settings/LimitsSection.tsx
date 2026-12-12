/**
 * 运行上限 (`#g-lim`, Settings.dc.html:371-489): the project's work-line limits (edit mode, D60-5), the Work Run
 * token budget (D107-1), the command memory and process caps, and the command review line. Writes
 * `projects/role-limits/set`, `run-budget/save`, `resource-caps/save`, `command-review/save` (spec §4).
 */
import { Fragment, useState } from 'react';
import type { CoreRouteSuffix } from '@dsh-workbench/workbench-contracts/host-http';
import type { SettingsData, SettingsRoleLimitRow } from '../../view-model/settings.js';
import { savedNow, useProjectWrite, useSettingWrite, type WriteState } from './actions.js';
import { BlockHead, Field, Notes, SavedLine, Section } from './parts.js';
import { useFocusAfter } from './RulesBlock.js';

const LIMIT_READS: readonly CoreRouteSuffix[] = ['projects/role-limits', 'role-lines/allocation'];
const CELLS = ['running', 'open'] as const;
type Cell = (typeof CELLS)[number];

/** The work-line limits: view mode shows “默认 n” only on a changed cell, edit mode on every cell. Only the cells
 *  the person changed are sent (the backend merges the keys it gets, `state/role-limits.ts:30-33`). */
function RoleLimitsBlock({ data, onRetry }: { data: SettingsData; onRetry(): void }) {
  const limits = data.roleLimits;
  const write = useProjectWrite('projects/role-limits/set', LIMIT_READS);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Readonly<Record<string, string>>>({});
  const [bad, setBad] = useState<ReadonlySet<string>>(new Set());
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const focus = useFocusAfter();
  const cellOf = (row: SettingsRoleLimitRow, cell: Cell) => draft[row.duty + '.' + cell] ?? String(row[cell]);
  const leave = (next: { saved?: string } = {}) => {
    setEditing(false); setDraft({}); setBad(new Set()); setError('');
    if (next.saved !== undefined) setSaved(next.saved);
  };
  const save = async (rows: readonly SettingsRoleLimitRow[], revision: number) => {
    const refused = new Set<string>();
    for (const row of rows) for (const cell of CELLS) {
      const raw = cellOf(row, cell).trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 1) refused.add(row.duty + '.' + cell);
    }
    if (refused.size > 0) {
      setBad(refused);
      setError('每一格要 1 或更大的整数');
      return;
    }
    const change: Partial<Record<Cell, Record<string, number>>> = {};
    let cells = 0;
    for (const row of rows) for (const cell of CELLS) {
      const typed = draft[row.duty + '.' + cell];
      if (typed === undefined || Number(typed.trim()) === row[cell]) continue;
      change[cell] = { ...change[cell], [row.duty]: Number(typed.trim()) };
      cells += 1;
    }
    if (cells === 0) return leave({ saved: '没有改动' });
    setError('');
    setBad(new Set());
    const result = await write.run({ scope: data.scope!, input: { commandId: globalThis.crypto.randomUUID(), expectedRevision: revision, ...change } });
    if (!result.ok) return setError(result.error.message);
    focus.next('edit');
    leave({ saved: savedNow(`改了 ${String(cells)} 格，记下了你、时间和从几改到几`) });
  };
  const typed = (key: string) => (value: string) => { setDraft({ ...draft, [key]: value }); setError(''); setBad(new Set()); };
  const cellView = (row: SettingsRoleLimitRow, cell: Cell, word: string) => {
    const fallback = cell === 'running' ? row.runningDefault : row.openDefault;
    return (
      <span className="lim-v" data-duty={row.duty}>
        {editing
          ? <><Field width="s" bad={bad.has(row.duty + '.' + cell)} value={cellOf(row, cell)} label={row.name + word} onChange={typed(row.duty + '.' + cell)} /><span className="lim-d">默认 {fallback}</span></>
          : <>{row[cell]}{row[cell] === fallback ? null : <span className="lim-d">默认 {fallback}</span>}</>}
      </span>
    );
  };
  return (
    <div className="blk">
      <BlockHead name="工作线上限" scope="这个项目" />
      {limits === null ? (
        <p className="rl-empty">
          {data.scope === null ? '还没有打开的项目。' : '暂时读不到工作线上限。'}
          {data.scope === null ? null : <> <button className="btn-text" type="button" onClick={onRetry}>重试</button></>}
        </p>
      ) : <>
        <div className="lim">
          <span className="lim-th">职责</span><span className="lim-th">同时运行</span><span className="lim-th">保留</span><span className="lim-th">现在</span>
          {limits.rows.map((row) => (
            <Fragment key={row.duty}>
              <span className="lim-k" data-duty={row.duty}>{row.name}</span>
              {cellView(row, 'running', '同时运行')}
              {cellView(row, 'open', '保留')}
              <span className="lim-now" data-duty={row.duty}>{row.now === null ? '—' : `${String(row.now)} 条`}</span>
            </Fragment>
          ))}
        </div>
        <Notes items={[
          '同时运行：同一时刻在跑模型的线。到了，后来的排队等，不拒绝、不出卡。',
          '保留：没归档的线，待命的也算。到了还要加线，先收这个职责里最久没活动的空闲线；没有空闲线时，你手动开会提示，平台自动加会出一张卡。',
          '只有你能改，平台记下谁、什么时候、从几改到几。调低到现有条数以下不会强制归档，只是不再加。',
        ]} />
        <div className="blk-foot">
          {editing ? <>
            <button className="btn btn-sm btn-primary" type="button" disabled={write.busy} onClick={() => void save(limits.rows, limits.revision)}>保存</button>
            <button className="btn btn-sm" type="button" onClick={() => leave()}>取消</button>
            <button className="btn-text" type="button" onClick={() => {
              const defaults: Record<string, string> = { ...draft };
              for (const row of limits.rows) {
                defaults[row.duty + '.running'] = String(row.runningDefault);
                defaults[row.duty + '.open'] = String(row.openDefault);
              }
              setDraft(defaults); setBad(new Set()); setError('');
            }}>填回默认值</button>
          </> : (
            <button className="btn btn-sm btn-line" type="button" ref={focus.ref('edit')}
              onClick={() => { setEditing(true); setDraft({}); setBad(new Set()); setError(''); setSaved(''); }}>改</button>
          )}
          <span className="saved rlim-saved">{saved}</span>
          <span className="err">{error}</span>
        </div>
      </>}
    </div>
  );
}

/** 令牌数的自适应单位：一亿及以上按“亿”、一万及以上按“万”，换算后最多两位小数并去掉多余的零；不足一万用整数串。
 *  `Number('9'.repeat(309)) === Infinity`，非有限数绝不能渲染成 “Infinity 亿”，这里统一拦截。 */
export function formatTokenUnit(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n >= 100_000_000) return tokenUnitText(n / 100_000_000, '亿');
  if (n >= 10_000) return tokenUnitText(n / 10_000, '万');
  return String(Math.trunc(n));
}

/** 换算后的数字最多两位小数，尾零由数字自身的字符串形式去掉（3、4.5、1.23）。 */
function tokenUnitText(value: number, unit: string): string {
  return `${String(Math.round(value * 100) / 100)} ${unit}`;
}

/** 令牌上限的拒绝句：只在真实提交时用，测试也从这里取，避免两处文案漂移。 */
function tokenBudgetRefusalText(max: number): string {
  return `要 1 到 ${String(max)}（${formatTokenUnit(max)}）之间的整数`;
}

/**
 * 校验令牌输入：非空时必须是 1..max 之间、且可被 Number 精确表示的整数。
 * 309 位全 9 会让 `Number(normal) === Infinity`，必须在此拒绝，不能只比较 `> max`。
 */
export function tokenBudgetRefusalOf(normal: string, max: number): string | null {
  if (normal === '') return null;
  const parsed = Number(normal);
  if (!/^\d+$/.test(normal) || !Number.isFinite(parsed) || parsed < 1 || parsed > max) {
    return tokenBudgetRefusalText(max);
  }
  return null;
}

/** 提示、按钮与提交共用同一套规范化规则，防止 `" , "` 绕过空值判定提交 `0`。 */
export function tokenBudgetSubmitOf(
  raw: string,
  max: number,
): { ok: true; payload: { workRunTokenBudget: number | null } } | { ok: false; refusal: string } {
  const normal = raw.replace(/[,\s]/g, '');
  if (normal === '') return { ok: true, payload: { workRunTokenBudget: null } };
  const refusal = tokenBudgetRefusalOf(normal, max);
  if (refusal !== null) return { ok: false, refusal };
  return { ok: true, payload: { workRunTokenBudget: Number(normal) } };
}

/** 字段下方提示：超上限或非有限数直接提示最多多少，绝不显示 “= Infinity 亿”。 */
export function tokenBudgetHintOf(raw: string, max: number): string {
  const normal = raw.replace(/[,\s]/g, '');
  if (normal === '') return `1 到 ${formatTokenUnit(max)} 的整数；清空就回默认`;
  if (!/^\d+$/.test(normal)) return '要整数';
  const parsed = Number(normal);
  if (!Number.isFinite(parsed) || parsed > max) return `超出上限，最多 ${formatTokenUnit(max)}`;
  if (parsed < 1) return '要 1 或更大的整数';
  return '= ' + formatTokenUnit(parsed);
}

/** A block's typed values until a save takes them (null: show the stored value), and the page's own refusal
 *  (`.is-bad` on the refused fields and its sentence), apart from the Host's answer. */
function useDrafts<T extends string>() {
  const [draft, setDraft] = useState<Partial<Record<T, string>>>({});
  const [bad, setBad] = useState<ReadonlySet<T>>(new Set());
  const [refusal, setRefusal] = useState('');
  return {
    draft, bad, refusal,
    type: (field: T, value: string) => { setDraft((prev) => ({ ...prev, [field]: value })); setBad(new Set()); setRefusal(''); },
    fill: (values: Partial<Record<T, string>>) => { setDraft(values); setBad(new Set()); setRefusal(''); },
    refuse: (refused: readonly T[], text: string) => { setBad(new Set(refused)); setRefusal(text); },
    clear: () => { setDraft({}); setBad(new Set()); setRefusal(''); },
  };
}

/** 令牌上限块的纯展示部分（与状态解耦，测试用 react-dom/server 真实渲染同一份 JSX）。 */
export function TokenBlockView({ budget, raw, refusal, busy, error, saved, onInput, onSave, onRetry }: {
  budget: SettingsData['tokenBudget'];
  raw: string;
  refusal: string;
  busy: boolean;
  error: string;
  saved: WriteState;
  onInput(value: string): void;
  onSave(): void;
  onRetry(): void;
}) {
  const normal = raw.replace(/[,\s]/g, '');
  const parsed = normal === '' ? null : Number(normal);
  const bad = refusal !== '';
  return (
    <div className="blk">
      <BlockHead name="每次执行的 token 上限" scope="这台机器上的所有项目" />
      <p className="blk-desc">执行者每次执行最多用多少 token，用完就停下。现在是 <span className="cur tok-cur">{formatTokenUnit(budget.effective) + (budget.saved === null ? '（默认）' : '')}</span>。</p>
      <div className="fld">
        <span className="fld-k">改成</span>
        <span className="fld-v">
          <Field width="l" bad={bad} value={raw} placeholder={String(budget.effective)} label="每次执行的 token 上限"
            onChange={onInput} />
          <span className="fld-hint">{tokenBudgetHintOf(raw, budget.max)}</span>
        </span>
      </div>
      <Notes items={['保存后下一次领取生效；已经在跑的执行保留领取时的上限。']} />
      <div className="blk-foot">
        {/* 表二 8: the typed value equal to the stored one (empty and null both mean the default) keeps 保存 off. */}
        <button className="btn btn-sm btn-primary" type="button" disabled={busy || parsed === budget.saved} onClick={onSave}>保存</button>
        <SavedLine className="tok-saved" state={saved} onRetry={onRetry} />
        <span className="err">{refusal || error}</span>
      </div>
    </div>
  );
}

export function TokenBlock({ data }: { data: SettingsData }) {
  const save = useSettingWrite('run-budget/save');
  const drafts = useDrafts<'tok'>();
  const state = save.state();
  const budget = data.tokenBudget;
  const raw = drafts.draft.tok ?? (budget.saved === null ? '' : String(budget.saved));
  const send = (input: unknown) => void save.send('', input, '下一次领取生效').then((outcome) => { if (outcome !== 'failed') drafts.clear(); });
  const submit = () => {
    const decision = tokenBudgetSubmitOf(raw, budget.max);
    if (!decision.ok) {
      save.reset();
      return drafts.refuse(['tok'], decision.refusal);
    }
    send(decision.payload);
  };
  return (
    <TokenBlockView
      budget={budget}
      raw={raw}
      refusal={drafts.refusal}
      busy={state.busy}
      error={state.error}
      saved={state}
      onInput={(value) => { drafts.type('tok', value); save.reset(); }}
      onSave={submit}
      onRetry={() => send(state.pending)}
    />
  );
}

/** 裁定 13: the page refuses only what is not an integer; a number out of the machine's range is the Host's to say. */
function CapsBlock({ data }: { data: SettingsData }) {
  const save = useSettingWrite('resource-caps/save');
  const drafts = useDrafts<'memory' | 'tasks'>();
  const state = save.state();
  const caps = data.resourceCaps;
  const memoryRaw = drafts.draft.memory ?? (caps.memoryMaxMiB === null ? '' : String(caps.memoryMaxMiB));
  const tasksRaw = drafts.draft.tasks ?? (caps.tasksMax === null ? '' : String(caps.tasksMax));
  const memory = memoryRaw.trim();
  const tasks = tasksRaw.trim();
  const valueOf = (text: string) => (text === '' ? null : Number(text));
  const send = (input: unknown) => void save.send('', input, '之后启动的命令用新值').then((outcome) => { if (outcome !== 'failed') drafts.clear(); });
  const submit = () => {
    const refused = (['memory', 'tasks'] as const).filter((field) => {
      const text = field === 'memory' ? memory : tasks;
      return text !== '' && !/^\d+$/.test(text);
    });
    if (refused.length > 0) {
      save.reset();
      return drafts.refuse(refused, refused.map((field) => (field === 'memory' ? '内存要整数' : '进程数要整数')).join('；'));
    }
    send({ memoryMaxMiB: valueOf(memory), tasksMax: valueOf(tasks) });
  };
  const machine = caps.machine;
  return (
    <div className="blk">
      <BlockHead name="命令的内存和进程数" scope="这台机器上的所有项目" />
      <p className="blk-desc">沙箱里每条命令各自的上限：执行者跑的命令、检查、你在“命令”页跑的命令都算。超了只影响这一条命令，Host 照常。</p>
      <div className="fld">
        <span className="fld-k">本机</span>
        <span className="fld-v"><span className="machine">
          {machine.status === 'available' ? <span className="dot s-satisfied"></span> : null}
          {machine.status === 'available' ? '能设上限' : machine.status === 'unavailable' ? machine.text : '还没检查'}
        </span></span>
      </div>
      <div className="fld">
        <span className="fld-k">内存</span>
        <span className="fld-v">
          <Field width="m" bad={drafts.bad.has('memory')} value={memoryRaw}
            placeholder={String(caps.defaults.memoryMaxMiB)} label="内存上限" onChange={(value) => { drafts.type('memory', value); save.reset(); }} />
          <span className="fld-hint">MiB · 默认 {caps.defaults.memoryMaxMiB}（本机内存的一半和 6 GiB 取小）；清空用默认</span>
        </span>
      </div>
      <div className="fld">
        <span className="fld-k">进程数</span>
        <span className="fld-v">
          <Field width="m" bad={drafts.bad.has('tasks')} value={tasksRaw}
            placeholder={String(caps.defaults.tasksMax)} label="进程数上限" onChange={(value) => { drafts.type('tasks', value); save.reset(); }} />
          <span className="fld-hint">默认 {caps.defaults.tasksMax}，线程也算；清空用默认</span>
        </span>
      </div>
      <Notes items={['改了以后，之后启动的命令用新值；已经在跑的命令不变。', '上限不能关，要放宽就调大。']} />
      <div className="blk-foot">
        {/* 表二 8: both cells equal to the stored values (empty and null both mean the default) keep 保存 off. */}
        <button className="btn btn-sm btn-primary" type="button" disabled={state.busy || (valueOf(memory) === caps.memoryMaxMiB && valueOf(tasks) === caps.tasksMax)}
          onClick={submit}>保存</button>
        <button className="btn-text" type="button" onClick={() => { drafts.fill({ memory: '', tasks: '' }); save.reset(); }}>填回默认值</button>
        <SavedLine className="cap-saved" state={state} onRetry={() => send(state.pending)} />
        <span className="err">{drafts.refusal || state.error}</span>
      </div>
    </div>
  );
}

/** 表一 5: empty goes back to the default, a positive integer saves, anything else is refused here and never sent.
 *  Spec Q4: 保存 is off while nothing changed, like the other blocks. */
function ReviewBlock({ data }: { data: SettingsData }) {
  const save = useSettingWrite('command-review/save');
  const drafts = useDrafts<'line'>();
  const state = save.state();
  const review = data.commandReviewLine;
  const raw = drafts.draft.line ?? (review.saved === null ? '' : String(review.saved));
  const typed = raw.trim();
  const send = (input: unknown) => void save.send('', input, '马上生效；已经超过旧线的命令不再提醒').then((outcome) => { if (outcome !== 'failed') drafts.clear(); });
  const submit = () => {
    if (typed === '') return send({ commandReviewLineMinutes: null });
    if (!/^\d+$/.test(typed) || Number(typed) < 1) {
      save.reset();
      return drafts.refuse(['line'], '要 1 或更大的整数分钟；清空就回默认');
    }
    send({ commandReviewLineMinutes: Number(typed) });
  };
  return (
    <div className="blk">
      <BlockHead name="命令审查线" scope="这台机器上的所有项目" />
      <p className="blk-desc">命令超过 agent 自填的时长或这条线时先发一条请知悉，不停命令。现在是 <span className="cur lim-cur">{review.saved === null ? `${String(review.default)} 分钟（默认）` : `${String(review.effective)} 分钟`}</span>。</p>
      <div className="fld">
        <span className="fld-k">改成</span>
        <span className="fld-v">
          <Field width="l" bad={drafts.bad.has('line')} value={raw} placeholder={String(review.effective)} label="命令审查线"
            onChange={(value) => { drafts.type('line', value); save.reset(); }} />
          <span className="fld-hint">整数分钟；清空就回默认 {review.default} 分钟</span>
        </span>
      </div>
      <div className="blk-foot">
        <button className="btn btn-sm btn-primary" type="button" disabled={state.busy || (typed === '' ? null : Number(typed)) === review.saved} onClick={submit}>保存</button>
        <SavedLine className="lim-saved" state={state} onRetry={() => send(state.pending)} />
        <span className="err">{drafts.refusal || state.error}</span>
      </div>
    </div>
  );
}

export function LimitsSection({ data, onRetryLimits }: { data: SettingsData; onRetryLimits(): void }) {
  return (
    <Section id="g-lim" title="运行上限" lead="同时开多少条线、一次执行最多花多少 token、一条命令最多用多少内存和进程。命令跑得太久，先发一条请知悉给你。">
      <RoleLimitsBlock data={data} onRetry={onRetryLimits} />
      <TokenBlock data={data} />
      <CapsBlock data={data} />
      <ReviewBlock data={data} />
    </Section>
  );
}
