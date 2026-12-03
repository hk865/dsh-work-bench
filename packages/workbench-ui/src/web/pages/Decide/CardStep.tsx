import { DecisionField, FactValue } from '../../components/DecisionCard/index.js';
import { Code } from '../../components/Text/index.js';
import type { StepForm, StepView } from './step-view.js';

export type CardStepProps = {
  view: StepView;
  form: StepForm;
  onForm(patch: Partial<StepForm>): void;
};

/**
 * One step of the decision card (Decide:380-453), drawn in the card's body: the title and words, then the step's
 * own fields (rule scope, known facts, repair name and checks, note, reason, budget) and its failure line. 返回 and
 * the confirm are the card foot's `step`.
 */
export function CardStep({ view, form, onForm }: CardStepProps) {
  const busy = form.busy === true;
  return (
    <div className="dc-step">
      <p className="dc-line"><span className="strong">{view.title}</span>：{view.text}</p>
      {view.rule ? (
        <>
          <dl className="dc-facts"><dt>这类</dt><dd>{view.rule.name}</dd></dl>
          {view.rule.scopes ? (
            <div className="dc-field">
              <span>范围</span>
              <div className="opts no-key" role="radiogroup" aria-label="规则范围">
                {view.rule.scopes.map((scope) => (
                  <div className={'opt' + (scope.key === form.ruleScope ? ' is-on' : '')} key={scope.key}>
                    <button className="opt-top" type="button" role="radio" aria-checked={scope.key === form.ruleScope} disabled={busy}
                      onClick={() => onForm({ ruleScope: scope.key })}>
                      <span className="radio" aria-hidden="true"></span><span className="opt-title">{scope.title}</span>
                    </button>
                    {scope.how ? <div className="opt-body"><p className="opt-how">{scope.how}</p></div> : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {view.rule.projectOnly ? <p className="dc-line">整个项目，包括以后新建的目标。</p> : null}
          <p className="dc-line t3">已经在等你的卡还要逐张答。规则不过期，你可以在设置页撤销或改有效期。</p>
        </>
      ) : null}
      {view.evidence ? (
        <>
          <dl className="dc-facts" aria-label="已知的事实">
            {view.evidence.map((row, index) => [<dt key={'k' + String(index)}>{row.k}</dt>, <dd key={'v' + String(index)}><FactValue row={row} /></dd>])}
          </dl>
          <p className="dc-line">{view.text2}</p>
        </>
      ) : null}
      {view.name !== null ? (
        <DecisionField id="dc-name" kind="line" label="修复任务" value={view.name} onChange={(name) => onForm({ name })} />
      ) : null}
      {view.checks ? (
        <>
          <div className="dc-field">
            <span>失败的检查（已预填，取消勾选的不修）</span>
            <div className="dc-checks">
              {/* polish 121-178 第 4 包: the command in `Code` under its box, the range as words beside it; the box is
                  named by its command and the range it shows (wave-2 B9), `Code`'s own buttons stay outside the label */}
              {view.checks.map((check, index) => (
                <div className="dc-check-row" key={index}>
                  <label className="dc-check">
                    <input type="checkbox" checked={check.on} aria-label={[check.command, check.range].filter(Boolean).join(' · ')} onChange={() => onForm({
                      checks: view.checks!.map((row, at) => (at === index ? !row.on : row.on)) })} />
                    <span>{check.range}</span>
                  </label>
                  {check.command !== null ? <Code text={check.command} /> : null}
                </div>
              ))}
            </div>
          </div>
          {/* Ruling 9: the report is named; its link was never connected and is not drawn as one. */}
          <dl className="dc-facts"><dt>报告</dt><dd>{view.report}</dd><dt>完成后</dt><dd>{view.after}</dd></dl>
        </>
      ) : null}
      {view.note ? (
        <DecisionField id="dc-note" label="说明" placeholder={view.note.ph} value={form.note ?? ''} onChange={(note) => onForm({ note })} />
      ) : null}
      {view.reason ? (
        <DecisionField id="dc-reason" label={view.reason.label} placeholder={view.reason.ph} maxLength={view.reason.maxLength}
          value={form.reason ?? ''} onChange={(reason) => onForm({ reason })} />
      ) : null}
      {form.failed ? <p className="dc-line"><span className="tx-failed">{form.failed}</span></p> : null}
      {view.budget ? (
        <div className="dc-field">
          <label htmlFor="dc-budget">预算（token）</label>
          <span className="dc-row2">
            <input id="dc-budget" className="dc-input" type="text" value={view.budget.value} onChange={(event) => onForm({ budget: event.target.value })} />
            <span className={view.budget.ok ? 't3' : 'tx-failed'}>{view.budget.hint}</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}
