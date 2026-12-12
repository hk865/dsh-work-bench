/**
 * 工作区与权限 (`#g-ws`, Settings.dc.html:133-218): each workspace's two grants, and its installed checks with the
 * inline 撤回 and the 已撤回 fold. Writes `workspaces/access` and `checks/withdraw` (spec §4).
 */
import { useState } from 'react';
import { Code } from '../../components/Text/index.js';
import type { SettingsWorkspaceRow } from '../../view-model/settings.js';
import { useSettingWrite } from './actions.js';
import { BlockHead, Fold, Notes, RowPending, Section } from './parts.js';
import type { EditorSlot } from './RulesBlock.js';

const ACCESS_NOTES = [
  '正在跑的不受影响，下一次开工起生效；你在平台里保存、跑命令马上生效。',
  '跑命令要先允许改文件；关掉改文件，跑命令也一起关。',
  '关掉跑命令以后，已经批准的检查照跑；但批准新的检查、采用带检查的计划会被拒。',
  '秘书、参谋、书记只读，不受这里影响。',
];

type Access = { scope: SettingsWorkspaceRow['scope']; writeAllowed: boolean; commandsAllowed: boolean };

function AccessBlock({ rows }: { rows: readonly SettingsWorkspaceRow[] }) {
  const access = useSettingWrite('workspaces/access');
  const write = (row: SettingsWorkspaceRow, input: unknown) => void access.send(row.key, input, '下一次开工起生效');
  return (
    <div className="blk">
      <BlockHead name="执行者能做什么" scope="每个工作区" />
      <div className="ws-list">
        {rows.map((row) => {
          const state = access.state(row.key);
          /* Turning writing off turns commands off; commands cannot go on without writing (the draft's rule). */
          const toggleWrite = (next: boolean) =>
            write(row, { scope: row.scope, writeAllowed: next, commandsAllowed: next ? row.commandsAllowed : false } satisfies Access);
          const toggleCommands = (next: boolean) => {
            if (next && !row.writeAllowed) return;
            write(row, { scope: row.scope, writeAllowed: row.writeAllowed, commandsAllowed: next } satisfies Access);
          };
          return (
            <div className="ws" data-ws={row.key} key={row.key}>
              <div className="ws-id"><span className="ws-name">{row.name}</span><span className="ws-path">{row.path}</span></div>
              <div className="ws-acts">
                <label className={row.fixed ? 'ck is-dim' : 'ck'} title={row.fixed ? row.fixedText : ''}>
                  <input type="checkbox" checked={row.writeAllowed} disabled={row.fixed} onChange={(event) => toggleWrite(event.target.checked)} /> 允许改文件
                </label>
                <label className={row.commandDisabled ? 'ck is-dim' : 'ck'} title={row.fixed ? row.fixedText : row.writeAllowed ? '' : '要先允许改文件'}>
                  <input type="checkbox" checked={row.commandsAllowed} disabled={row.commandDisabled} onChange={(event) => toggleCommands(event.target.checked)} /> 允许跑命令
                </label>
              </div>
              <span className="ws-why">
                {state.error || row.fixedText}
                {state.saved === '' ? null : <> <span className="saved">{state.saved}</span></>}
                <RowPending state={state} onRetry={() => write(row, state.pending)} />
              </span>
            </div>
          );
        })}
      </div>
      <Notes items={ACCESS_NOTES} />
    </div>
  );
}

/** 备注 8: 撤回 asks in the row first; 取消 only closes the question. The one editor slot is shared with the rules. */
function ChecksBlock({ rows, editor }: { rows: readonly SettingsWorkspaceRow[]; editor: EditorSlot }) {
  const withdraw = useSettingWrite('checks/withdraw');
  const [open, setOpen] = useState<Readonly<Record<string, boolean>>>({});
  return (
    <div className="blk">
      <BlockHead name="当前检查与已撤回的检查" scope="每个工作区" />
      <p className="blk-desc">启动配置里的检查在启动配置里改；这里列的是在平台里装上的检查。</p>
      {rows.map((row) => {
        const keyOf = (checkId: string) => row.key + '\u0000' + checkId;
        const send = (checkId: string, input: unknown) => void withdraw.send(keyOf(checkId), input, '');
        /* A withdraw the Host saved but did not confirm sits in the fold after the reread: the fold stays open
           while it waits, so its 重试 can be reached (表一 2). */
        const forced = row.withdrawn.some((check) => withdraw.state(keyOf(check.checkId)).pending !== null);
        const shown = open[row.key] === true || forced;
        return (
          <div className="cl-ws" data-check-ws={row.key} key={row.key}>
            <div className="ws-id"><span className="ws-name">{row.name}</span><span className="ws-path">{row.path}</span></div>
            <div className="rl-list">
              {row.checks.map((check) => {
                const state = withdraw.state(keyOf(check.checkId));
                const slot = 'check:' + keyOf(check.checkId);
                return (
                  <div className="rl rl-check" data-check={check.checkId} data-source={check.source} key={check.checkId}>
                    <div className="rl-top">
                      <div className="rl-main">
                        <span className="rl-name">{check.checkId}</span>
                        <Code text={check.command} />
                        <span className="rl-sub">{check.tasksText} · {check.sourceText}</span>
                        <span className="rl-sub">{state.error}<RowPending state={state} onRetry={() => send(check.checkId, state.pending)} /></span>
                      </div>
                      <div className="rl-acts"><button className="btn-text" type="button" onClick={() => editor.open(slot)}>撤回</button></div>
                    </div>
                    {editor.slot !== slot ? null : (
                      <div className="rl-edit">
                        <span>撤回以后，这条检查不再跑；要用得重新加</span>
                        <button className="btn btn-sm btn-primary" type="button" onClick={() => {
                          editor.open(null);
                          send(check.checkId, { scope: row.scope, checkId: check.checkId });
                        }}>撤回</button>
                        <button className="btn btn-sm" type="button" onClick={() => editor.open(null)}>取消</button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {row.noChecks ? <p className="rl-empty">这个工作区没有在平台里装上的检查。</p> : null}
            {!row.hasWithdrawn ? null : <>
              <Fold open={shown} text={row.withdrawnText} onToggle={() => setOpen({ ...open, [row.key]: !shown })} />
              {!shown ? null : (
                <div className="rl-list">
                  {row.withdrawn.map((check) => {
                    const state = withdraw.state(keyOf(check.checkId));
                    return (
                      <div className="rl is-revoked rl-withdrawn" data-withdrawn={check.checkId} data-source={check.source} key={check.checkId}>
                        <div className="rl-main">
                          <span className="rl-name">{check.checkId}</span>
                          <span className="rl-sub">{check.sourceText} · {check.withdrawnText} 撤回<RowPending state={state} onRetry={() => send(check.checkId, state.pending)} /></span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>}
          </div>
        );
      })}
    </div>
  );
}

export function WorkspaceSection({ rows, editor }: { rows: readonly SettingsWorkspaceRow[]; editor: EditorSlot }) {
  return (
    <Section id="g-ws" title="工作区与权限" lead="执行者在每个工作区里能不能改文件、跑命令，以及装上了哪些检查。">
      <AccessBlock rows={rows} />
      <ChecksBlock rows={rows} editor={editor} />
    </Section>
  );
}
