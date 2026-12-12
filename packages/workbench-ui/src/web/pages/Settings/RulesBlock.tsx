/**
 * 规则 (Settings.dc.html:297-368, D62-2): the project's live rules with 改有效期 and 撤销, and the 已撤销 fold.
 * Writes `autonomy-rules/update` and `autonomy-rules/revoke` (spec §4). The one editor slot is the page's: a
 * check's 撤回 question, a rule's expiry form and its revoke question; opening one closes the others.
 */
import { useEffect, useRef, useState, type Ref } from 'react';
import type { CoreRouteSuffix } from '@dsh-workbench/workbench-contracts/host-http';
import { ModeSwitch } from '../../components/ModeSwitch/index.js';
import { ruleExpiresAtOf, type SettingsData } from '../../view-model/settings.js';
import { useProjectWrite } from './actions.js';
import { BlockHead, Field, Fold } from './parts.js';

/** The page's one editor slot (spec §5 `openEditor`): `check:<key>`, `rule-expiry:<id>`, `rule-revoke:<id>`. */
export type EditorSlot = { slot: string | null; open(slot: string | null): void };

/**
 * Focus after a write whose button goes away (保存 in a closing editor): the write names the control that takes
 * its place, and it is focused once it is drawn (item 11). Rows keep stable keys, so a row that stays is not
 * drawn anew and keeps its own focus (⑦c2).
 */
export function useFocusAfter(): { ref(name: string): Ref<HTMLButtonElement>; next(name: string): void } {
  const elements = useRef(new Map<string, HTMLButtonElement>());
  const [next, setNext] = useState<string | null>(null);
  useEffect(() => {
    const target = next === null ? undefined : elements.current.get(next);
    if (target === undefined) return;
    target.focus();
    setNext(null);
  });
  return {
    ref: (name) => (element) => {
      if (element === null) elements.current.delete(name);
      else elements.current.set(name, element);
    },
    next: setNext,
  };
}

const RULE_READS: readonly CoreRouteSuffix[] = ['autonomy-rules'];
const expiryKey = (ruleId: string) => 'rule-expiry:' + ruleId;
const revokeKey = (ruleId: string) => 'rule-revoke:' + ruleId;
type Expiry = { mode: 'none' | 'date'; date: string };

export function RulesBlock({ data, editor, onRetry }: { data: SettingsData; editor: EditorSlot; onRetry(): void }) {
  const rules = data.rules;
  const update = useProjectWrite('autonomy-rules/update', RULE_READS);
  const revoke = useProjectWrite('autonomy-rules/revoke', RULE_READS);
  /* The expiry form's one draft and the rules' one failure line, both shown in whichever row has the slot. */
  const [expiry, setExpiry] = useState<Expiry>({ mode: 'none', date: '' });
  const [error, setError] = useState('');
  const [foldOpen, setFoldOpen] = useState(false);
  const focus = useFocusAfter();
  /* A write keeps the slot it was sent from: another row may take the slot while it is in flight. */
  const slotNow = useRef(editor.slot);
  slotNow.current = editor.slot;
  const busy = update.busy || revoke.busy;

  /** A success closes only its own row's slot (a revoke also closes its rule's expiry form) and focuses `target`. */
  const done = (ruleId: string, key: string, target: string) => {
    const slot = slotNow.current;
    setError('');
    if (slot === key || (key === revokeKey(ruleId) && slot === expiryKey(ruleId))) {
      focus.next(target);
      editor.open(null);
    }
  };
  /** A failure gives the slot, and the date it was sent with, back to the row that sent it. */
  const failed = (key: string, message: string, sent: Expiry | null) => {
    setError(message);
    editor.open(key);
    if (sent !== null) setExpiry(sent);
  };
  const rowOf = (ruleId: string) => rules!.active.find((rule) => rule.ruleId === ruleId)!;
  const saveExpiry = async (ruleId: string) => {
    const sent = expiry;
    setError('');
    const result = await update.run({ scope: data.scope!, input: {
      ruleId, expectedRevision: rowOf(ruleId).revision, expectedSetRevision: rules!.setRevision,
      expiresAt: sent.mode === 'date' ? ruleExpiresAtOf(sent.date) : null,
    } });
    if (result.ok) done(ruleId, expiryKey(ruleId), 'edit:' + ruleId);
    else failed(expiryKey(ruleId), result.error.message, sent);
  };
  const confirmRevoke = async (ruleId: string) => {
    setError('');
    const result = await revoke.run({ scope: data.scope!, input: {
      ruleId, expectedRevision: rowOf(ruleId).revision, expectedSetRevision: rules!.setRevision,
    } });
    if (result.ok) done(ruleId, revokeKey(ruleId), 'fold');
    else failed(revokeKey(ruleId), result.error.message, null);
  };

  const cancel = <button className="btn btn-sm" type="button" disabled={busy} onClick={() => editor.open(null)}>取消</button>;
  return (
    <div className="blk">
      <BlockHead name="规则" scope="这个项目" />
      <p className="blk-desc">你答完卡时确认存下的“以后这类都这样”。平台照规则直接做，事后进“请知悉”。这里能看、改有效期、撤销；撤销只管以后，已经做了的不追溯。</p>
      {rules === null ? (
        /* 7D2 G: with no project open nothing was read, so there is nothing to retry. */
        <p className="rl-empty">
          {data.scope === null ? '还没有打开的项目。' : '暂时读不到规则。'}
          {data.scope === null ? null : <> <button className="btn-text" type="button" onClick={onRetry}>重试</button></>}
        </p>
      ) : <>
        <div className="rl-list">
          {rules.active.map((rule) => (
            <div className="rl" data-rule={rule.ruleId} key={rule.ruleId}>
              <div className="rl-top">
                <div className="rl-main"><span className="rl-name">{rule.name}</span><span className="rl-sub">{rule.sub}</span></div>
                <div className="rl-acts">
                  <button className="btn-text" type="button" ref={focus.ref('edit:' + rule.ruleId)} onClick={() => {
                    editor.open(expiryKey(rule.ruleId));
                    setExpiry({ mode: rule.expiryDate === null ? 'none' : 'date', date: rule.expiryDate ?? '' });
                    setError('');
                  }}>改有效期</button>
                  <button className="btn-text" type="button" onClick={() => { editor.open(revokeKey(rule.ruleId)); setError(''); }}>撤销</button>
                </div>
              </div>
              {editor.slot !== expiryKey(rule.ruleId) ? null : (
                <div className="rl-edit">
                  <span>有效期</span>
                  <ModeSwitch inline label="有效期" value={expiry.mode} onChange={(mode) => { setExpiry({ ...expiry, mode }); setError(''); }}
                    options={[{ value: 'none', label: '不过期' }, { value: 'date', label: '到某天' }]} />
                  {expiry.mode !== 'date' ? null : (
                    <Field width="l" date value={expiry.date} label="到哪天" onChange={(date) => { setExpiry({ ...expiry, date }); setError(''); }} />
                  )}
                  <button className="btn btn-sm btn-primary" type="button" disabled={busy || (expiry.mode === 'date' && expiry.date === '')}
                    onClick={() => void saveExpiry(rule.ruleId)}>保存</button>
                  {cancel}
                  <span className="t3">改了只管以后。</span>
                  <span className="err">{error}</span>
                </div>
              )}
              {editor.slot !== revokeKey(rule.ruleId) ? null : (
                <div className="rl-edit">
                  <span>撤销以后，这类事又会先问你；已经照这条做了的不变。</span>
                  <button className="btn btn-sm btn-primary" type="button" disabled={busy} onClick={() => void confirmRevoke(rule.ruleId)}>撤销</button>
                  {cancel}
                  <span className="err">{error}</span>
                </div>
              )}
            </div>
          ))}
        </div>
        {rules.active.length > 0 ? null : <p className="rl-empty">还没有规则。答完派活、叫停的卡时，平台会问你‘以后这类都这样吗’。</p>}
        {rules.revoked.length === 0 ? null : <>
          <Fold open={foldOpen} text={`已撤销 ${String(rules.revoked.length)} 条`} onToggle={() => setFoldOpen(!foldOpen)} buttonRef={focus.ref('fold')} />
          {!foldOpen ? null : (
            <div className="rl-list">
              {rules.revoked.map((rule) => (
                <div className="rl is-revoked" data-rule={rule.ruleId} key={rule.ruleId}>
                  <div className="rl-main"><span className="rl-name">{rule.name}</span><span className="rl-sub">{rule.sub}</span></div>
                </div>
              ))}
            </div>
          )}
        </>}
      </>}
    </div>
  );
}
