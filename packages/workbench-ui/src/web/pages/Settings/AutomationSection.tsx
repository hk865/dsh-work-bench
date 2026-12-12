/**
 * 自动化与规则 (`#g-auto`, Settings.dc.html:220-369): the two structural switches, 启动时自动续做 with 自动返工上限,
 * and the rules. Writes `structural-approval/save` and `automation/save` (spec §4); the rules are `RulesBlock`.
 */
import { useState } from 'react';
import { ModeSwitch } from '../../components/ModeSwitch/index.js';
import type { ResumeOnStartupMode } from '@dsh-workbench/workbench-contracts/task-requeue';
import type { SettingsData, StructuralApprovalMode } from '../../view-model/settings.js';
import { useSettingWrite } from './actions.js';
import { BlockHead, Field, Notes, SavedLine, Section, withDefault } from './parts.js';
import { RulesBlock, type EditorSlot } from './RulesBlock.js';

type Switch = 'proposals' | 'repairs';
const SWITCHES: ReadonlyArray<{ field: Switch; name: string; desc: string; notes: readonly string[] }> = [
  {
    field: 'proposals', name: '结构提案自动批准', desc: 'agent 提的结构提案；待审的注记卡跟着一起。',
    notes: ['改了只影响以后；已经在等的卡照旧。',
      '会盖掉不是平台写的文件（你的手改、没提交的改动）、或会新增冲突时照旧出卡，并在“请知悉”说明为什么没自动采用。',
      '初始架构照旧出卡。'],
  },
  {
    field: 'repairs', name: '结构修补自动批准', desc: '做修补时要动模块结构的那一类（结构性修补）。',
    notes: ['改了只影响以后；已经在等的卡照旧。',
      '会盖掉不是平台写的文件（你的手改、没提交的改动）、或会新增冲突时照旧出卡，并在“请知悉”说明为什么没自动采用。'],
  },
];

function StructuralBlock({ data }: { data: SettingsData }) {
  const save = useSettingWrite('structural-approval/save');
  /* One save names its own switch; the other one's line is cleared (only the last save speaks). The value always
     carries both modes: the other one at its current value. */
  const send = (field: Switch, input: { projectId: string; value: Record<Switch, StructuralApprovalMode> }) => {
    save.reset(field === 'proposals' ? 'repairs' : 'proposals');
    const what = field === 'proposals' ? '之后的结构提案' : '之后的结构修补';
    void save.send(field, input, what + (input.value[field] === 'auto' ? '自动采用' : '出卡问你') + '；已经在等的卡照旧');
  };
  const pick = (field: Switch, mode: StructuralApprovalMode) => {
    if (data.projectId === '') return;
    send(field, { projectId: data.projectId, value: { proposals: data.structural.proposals.mode, repairs: data.structural.repairs.mode, [field]: mode } });
  };
  return (
    <div className="blk">
      <BlockHead name="结构改动" scope="这个项目" />
      <p className="blk-desc">agent 提结构改动（加、拆、并模块，挪负责关系）时，平台照旧试算。设成“自动”时不出卡：试算通过就直接采用、写文件，事后在“请知悉”留一条“已自动采用”，写明改了什么。设成“出卡问我”就照旧出卡等你答。</p>
      <div className="sw-list">
        {SWITCHES.map(({ field, name, desc, notes }) => {
          const current = data.structural[field];
          const state = save.state(field);
          return (
            <div className="sw" data-sw={field} key={field}>
              <div className="sw-top">
                <span className="sw-name">{name}</span>
                <ModeSwitch inline label={name} value={current.mode} onChange={(mode) => pick(field, mode)} options={[
                  { value: 'auto', label: withDefault('自动', current.autoIsDefault) },
                  { value: 'ask', label: withDefault('出卡问我', current.askIsDefault) },
                ]} />
                <SavedLine className="sw-saved" state={state}
                  onRetry={() => send(field, state.pending as Parameters<typeof send>[1])} />
              </div>
              <p className="sw-desc">{desc}</p>
              <Notes items={notes} />
            </div>
          );
        })}
      </div>
      <span className="err">{save.state('proposals').error || save.state('repairs').error}</span>
    </div>
  );
}

const AUTO_DESC: Record<ResumeOnStartupMode, string> = {
  auto: '自动：Host 启动后直接续做被中断的目标，不记原因、不出卡。',
  ask: '问我：记下原因、给你一张卡，你点“继续”才续做；排队的请求和抓取照旧。',
  off: '关：同样记下原因、给卡；排队的请求等你下一次发请求才处理，也不重试抓取。',
};

/** 启动时自动续做 and 自动返工上限, saved together (5.8a-1 / 5.6-14); 0 to `automationMax`, checked here first. */
function AutoBlock({ data }: { data: SettingsData }) {
  const save = useSettingWrite('automation/save');
  const [pick, setPick] = useState<ResumeOnStartupMode | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  /* The page's own refusal (`.is-bad` and its sentence), apart from the Host's answer. */
  const [refusal, setRefusal] = useState('');
  const state = save.state();
  const { automation, automationDefaults: defaults, automationMax: max } = data;
  const mode = pick ?? automation.resumeOnStartup;
  const input = draft ?? String(automation.autoReworkLimit);
  /* A save (or a stored but unconfirmed one: the snapshot read again shows it) drops the drafts. */
  const send = (value: unknown) => void save.send('', value, '马上生效').then((outcome) => {
    if (outcome !== 'failed') { setPick(null); setDraft(null); }
  });
  const edited = () => { setRefusal(''); save.reset(); };
  const submit = () => {
    const raw = input.trim();
    if (!/^\d+$/.test(raw) || Number(raw) > max) {
      save.reset();
      setRefusal(`自动返工上限要 0 到 ${String(max)} 的整数`);
      return;
    }
    send({ autoReworkLimit: Number(raw), resumeOnStartup: mode });
  };
  /* 表二 8: nothing changed keeps 保存 off. */
  const unchanged = mode === automation.resumeOnStartup && input.trim() === String(automation.autoReworkLimit);
  return (
    <div className="blk">
      <BlockHead name="启动时自动续做" scope="这台机器上的所有项目" />
      <ModeSwitch inline label="启动时自动续做" value={mode} onChange={(next) => { setPick(next); edited(); }} options={[
        { value: 'auto', label: withDefault('自动', defaults.resumeOnStartup === 'auto') },
        { value: 'ask', label: withDefault('问我', defaults.resumeOnStartup === 'ask') },
        { value: 'off', label: withDefault('关', defaults.resumeOnStartup === 'off') },
      ]} />
      <p className="blk-desc">{AUTO_DESC[mode]}</p>
      <Notes items={['三档的启动核对报告都列出被中断的目标。', '模型服务连不上停下的，哪一档都等你点“继续”。']} />
      <div className="fld">
        <span className="fld-k">自动返工上限</span>
        <span className="fld-v">
          <Field width="s" bad={refusal !== ''} value={input} label="自动返工上限" onChange={(value) => { setDraft(value); edited(); }} />
          <span className="fld-hint">次 · 0 到 {max}，默认 {defaults.autoReworkLimit}</span>
        </span>
        <span></span>
        <span className="fld-hint">同一个任务没过检查，平台自动返工最多几次，到了出卡问你；0 是不自动返工。</span>
      </div>
      <div className="blk-foot">
        <button className="btn btn-sm btn-primary" type="button" disabled={state.busy || unchanged} onClick={submit}>保存</button>
        <SavedLine className="auto-saved" state={state} onRetry={() => send(state.pending)} />
        <span className="err">{refusal || state.error}</span>
      </div>
    </div>
  );
}

export function AutomationSection({ data, editor, onRetryRules }: { data: SettingsData; editor: EditorSlot; onRetryRules(): void }) {
  return (
    <Section id="g-auto" title="自动化与规则" lead="平台什么时候不问你、直接做。如果无人回复，平台不会自动放行；只有这里设成“自动”的和你存下的规则才直接做。">
      <StructuralBlock data={data} />
      <AutoBlock data={data} />
      <RulesBlock data={data} editor={editor} onRetry={onRetryRules} />
    </Section>
  );
}
