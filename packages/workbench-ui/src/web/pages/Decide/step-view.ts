/**
 * The decision card's step forms (Decide:4377-4581, the eleven `DecideStepKey`s): each step's title, words, fields,
 * confirm label and whether it may be confirmed, as one pure rule from the card's view and the form. The words are
 * the board's, unchanged.
 */
import { checkFactOf, type CheckView, type DecideCard, type DecideFact, type DecideStepKey } from '../../view-model/decide.js';

export type StepKey = DecideStepKey;

/** The step's inputs; `checks[i] === false` is a check the person unticked. */
export type StepForm = {
  reason?: string; note?: string; budget?: string; name?: string; checks?: boolean[];
  ruleScope?: 'goal' | 'project';
  /** The save-rule step was opened by an approval, not by the person (its 不用 returns to 待处理). */
  fromAnswer?: boolean;
  busy?: boolean;
  failed?: string;
};

export type StepView = {
  title: string;
  text: string;
  /** 已知的事实 / the checks to withdraw (each command in `Code`), then the line under them. */
  evidence: DecideFact[] | null;
  text2: string;
  rule: { name: string; scopes: Array<{ key: 'goal' | 'project'; title: string; how: string }> | null; projectOnly: boolean } | null;
  name: string | null;
  checks: Array<CheckView & { on: boolean }> | null;
  report: string;
  after: string;
  note: { ph: string } | null;
  reason: { label: string; ph: string; maxLength: number | undefined } | null;
  budget: { value: string; hint: string; ok: boolean } | null;
  confirm: string;
  backLabel: string;
  off: boolean;
};

/** A budget box's words in K tokens (`120K`, `1.5M`, a bare number is tokens); 0 when they are not a budget. */
export function budgetOf(text: string): number {
  const m = text.trim().toUpperCase().match(/^(\d+(?:\.\d+)?)\s*(K|M)?$/);
  if (m === null) return 0;
  return Number(m[1]) * (m[2] === 'M' ? 1000 : m[2] === 'K' ? 1 : 0.001);
}

export type StepExtra = {
  /** The notice's recover item (恢复), or null. */
  recover: { path: string; source: string } | null;
  /** The card's answer box has words (the withdraw step says they do not go). */
  hasWords: boolean;
  /** The act opening this step sends the box's words as its reason (`wordsField === 'reason'`). */
  wordsAsReason: boolean;
};

export function stepViewOf(key: StepKey, card: DecideCard | null, form: StepForm, extra: StepExtra): StepView {
  const busy = form.busy === true;
  const v: StepView = { title: '', text: '', evidence: null, text2: '', rule: null, name: null, checks: null, report: '', after: '',
    note: null, reason: null, budget: null, confirm: '', backLabel: '返回', off: busy };
  const facts: DecideFact[] = card?.facts ?? [];
  switch (key) {
    case 'saveRule': {
      const rule = card?.saveRule ?? null;
      Object.assign(v, { title: '以后这类都这样吗', text: '存成规则以后，这类请求直接放行，事后在“请知悉”里告诉你。',
        backLabel: '不用', confirm: busy ? '正在存…' : '存成规则' });
      v.rule = rule === null ? null : {
        name: rule.ruleName, projectOnly: rule.goalId === null,
        scopes: rule.goalId === null ? null : (['goal', 'project'] as const).map((scope) => ({
          key: scope, title: scope === 'goal' ? '只这个目标：' + rule.goalName : '整个项目',
          how: scope === form.ruleScope && scope === 'project' ? '包括以后新建的目标。' : '',
        })),
      };
      break;
    }
    case 'recover':
      Object.assign(v, { title: '恢复这个文件', confirm: '恢复', off: extra.recover === null || busy,
        text: extra.recover === null ? '' : '把 ' + extra.recover.path + ' 写回' + extra.recover.source + '。只动这一个文件，之后平台会重新核对一次。' });
      break;
    case 'abandon':
      Object.assign(v, { title: '放弃候选', text: '放弃这份候选：卡会关掉，现在的计划不变。要换做法，在主对话里说。', confirm: '确认放弃' });
      break;
    case 'requeue': {
      const budget = card?.budget ?? null;
      const value = budget === null ? '' : form.budget ?? budget.def;
      const ok = budget === null || budgetOf(value) > budget.min;
      Object.assign(v, {
        title: '重新入队', confirm: '确认重新入队', off: !(form.reason ?? '').trim() || !ok || busy,
        text: budget !== null ? '开一次新的执行，带上接续说明和更大的预算。' : '开一次新的执行，带上接续说明；会重做任务，不只是重新检查。',
        reason: { label: card?.reasonLabel ?? '', ph: card?.reasonPh ?? '', maxLength: 2000 },
        note: { ph: '可选：写一句新情况。会存成一份材料，算新依据（原因不算）' },
        budget: budget === null ? null : { value, ok,
          hint: ok ? '上次 ' + String(budget.last) + 'K，新的预算要更大' : '要大于上次的 ' + String(budget.last) + 'K' },
      });
      break;
    }
    case 'note':
      Object.assign(v, { title: '附上说明作为新依据', text: '说明会存成一份材料，作为这一轮的新依据；拒绝里写的原因不算。',
        note: { ph: card?.notePh ?? '' }, confirm: '附上说明并重新检查', off: !(form.note ?? '').trim() || busy });
      break;
    case 'fix': {
      const all = card?.checks ?? [];
      const ticks = form.checks ?? all.map(() => true);
      const name = form.name ?? card?.fixName ?? '';
      Object.assign(v, { title: '添加修复任务', text: '已预填失败的检查和报告；修复任务完成后' + (card?.after ?? '') + '。',
        name, checks: all.map((check, i) => ({ command: check.command, range: check.range, on: ticks[i] !== false })), report: card?.report ?? '',
        after: card?.after ?? '', confirm: '添加修复任务', off: !name.trim() || !ticks.some((on) => on !== false) || busy });
      break;
    }
    case 'attest':
      Object.assign(v, { title: '核对未知结果', text: '先看已知的事实，再写下你的判断。',
        evidence: facts.slice(0, 3).map((fact) => ({ k: fact.k, v: fact.v })),
        text2: '认定后这次执行算失败（计一次返工）。按自动返工的规则，系统可能接着自动重新入队，新的执行带上接续说明，接着工作区里的改动做。',
        reason: { label: '你的判断（必填）', ph: '例如：看过 catalog-service.ts 的改动，登记做了三组，按中断处理', maxLength: 2000 },
        confirm: '认定执行已中断', off: !(form.reason ?? '').trim() || busy });
      break;
    case 'withdraw':
      Object.assign(v, { title: '撤回这些检查并重新检查',
        text: '这一轮只有下面这些检查没过，它们不是这个目标的计划带来的。撤回以后平台用新的检查配置把这一轮重跑一次。'
          + '只点“重新入队”不行：重新入队比的是失败、源码和计划，检查配置不算新依据。',
        evidence: (card?.withdraw ?? []).map((check) => checkFactOf('检查', check)),
        text2: '撤回只改这个工作区的设置，计划不动；以后要装回，到设置页。' + (extra.hasWords ? '说明框里的话不随这次发出。' : ''),
        confirm: '撤回并重新检查' });
      break;
    case 'reverify': {
      const gate = card?.isGate === true;
      Object.assign(v, { title: gate ? '重新验收' : '重新检查', confirm: gate ? '重新验收' : '重新检查',
        text: gate ? '不等源码变化，把验收的检查再跑一轮。如果是检查本身坏了，先到设置页撤回它（左栏左下“设置” → 工作区与权限 → 检查），再点这里。'
          : '不建新的执行，在同一次执行上把登记的检查重跑一轮。',
        note: { ph: '可选：写一句新情况。会存成一份材料，算新依据' } });
      break;
    }
    case 'cancel':
      Object.assign(v, { title: '取消任务', text: card?.cancelText ?? '', confirm: '取消任务' });
      break;
    case 'defer':
      Object.assign(v, { title: '延后任务', text: '延后后它不再推进；恢复或取消之前，目标不能完成。', confirm: '延后任务' });
      break;
    case 'restore':
      Object.assign(v, { title: '恢复任务', text: '恢复后它回到目标里，平台照常安排领取。', confirm: '恢复任务' });
      break;
  }
  /* An act whose words go as its reason (the plan changes and the repair, GAPA1 T6/T6b) gets the reason box. */
  if (extra.wordsAsReason && key !== 'attest') {
    const repair = key === 'fix';
    v.reason = { label: repair ? '给修复任务的话（可选）' : '原因（可选）',
      ph: repair ? '写一句给执行者的话' : '写一句为什么，会记进这次计划改动的原因', maxLength: 2000 };
  }
  return v;
}
