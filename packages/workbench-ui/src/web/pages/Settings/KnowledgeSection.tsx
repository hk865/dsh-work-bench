/**
 * 架构图和注记 (`#g-know`, Settings.dc.html:491-526, 121-74): per workspace, keep the architecture and notes on
 * this machine only (git's info/exclude). Writes `knowledge-local` (spec §4); only the cell being written is
 * disabled while its write is out.
 */
import type { SettingsData } from '../../view-model/settings.js';
import { useSettingWrite } from './actions.js';
import { BlockHead, Notes, RowPending, Section } from './parts.js';

type LocalOnly = { projectId: string; workspaceId: string; localOnly: boolean };

export function KnowledgeSection({ data, onRetryGit }: { data: SettingsData; onRetryGit(): void }) {
  const save = useSettingWrite('knowledge-local');
  const send = (key: string, input: LocalOnly) => void save.send(key, input,
    input.localOnly ? '已写进 info/exclude' : '已从 info/exclude 去掉，之后会出现在 git 的改动里');
  const git = data.knowledgeGit;
  return (
    <Section id="g-know" title="架构图和注记" lead="平台把架构图和注记写在工作区的 .workbench/ 文件夹里，默认和代码一起进 git。">
      <div className="blk">
        <BlockHead name="只留在本机，不进 git" scope="每个 git 仓库" />
        <div className="ws-list">
          {data.workspaces.map((row) => {
            /* true: a git checkout; false: not a git repository (no such setting); null: not read this time. */
            const judged = git[row.key];
            const state = save.state(row.key);
            return (
              <div className="ws" data-know-ws={row.scope.projectId + '/' + row.scope.workspaceId} key={row.key}>
                <div className="ws-id">
                  <span className="ws-name">{row.name}</span>
                  <span className="ws-path">{row.path.replace(/\/+$/, '') + '/.workbench/'}</span>
                </div>
                <div className="ws-acts">
                  {judged === false ? null : (
                    <label className="ck">
                      <input type="checkbox" checked={row.knowledgeLocalOnly} disabled={state.busy} onChange={(event) =>
                        send(row.key, { projectId: row.scope.projectId, workspaceId: row.scope.workspaceId, localOnly: event.target.checked })} /> 只留在本机
                    </label>
                  )}
                </div>
                <span className="ws-why">
                  {judged === false ? '不在 git 仓库里，没有这一项。' : judged === null ? '暂时读不到这个工作区的 git 判断' : ''}
                  {state.saved === '' ? null : <> <span className="saved">{state.saved}</span></>}
                  <RowPending state={state} onRetry={() => send(row.key, state.pending as LocalOnly)} />
                  {state.error === '' ? null : <> <span className="err">{state.error}</span></>}
                </span>
              </div>
            );
          })}
        </div>
        {data.workspaces.some((row) => git[row.key] === null)
          ? <div className="blk-foot"><button className="btn-text" type="button" onClick={onRetryGit}>重试</button></div> : null}
        <Notes items={[
          '打开后用 git 的 info/exclude 忽略这些文件，不改你的 .gitignore。',
          '已经提交进 git 的架构图和注记不受影响，仍在 git 里。',
          '这一项跟着 git 仓库走：同一个仓库的其他检出、打开这个仓库的其他项目，也一起变。',
          '不在 git 仓库里的文件夹没有这一项。',
        ]} />
      </div>
    </Section>
  );
}
