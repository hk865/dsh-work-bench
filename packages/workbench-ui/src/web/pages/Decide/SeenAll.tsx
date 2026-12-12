import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { Button } from '../../components/Button/index.js';
import { SeenAllConfirm, useSeenAll } from '../../components/DecisionCard/index.js';
import type { DecideData } from '../../view-model/decide.js';

/**
 * The 请知悉 head with 全部标为已读（n 条） (`useSeenAll`, the same as Main's notice card): it asks first while a shown
 * notice can still recover files; the write's failure stays under the head.
 */
export function SeenAll({ data, scope, onDone }: { data: DecideData; scope: CoreScope; onDone(): void }) {
  const model = useSeenAll(data, scope, (failed) => { if (failed === null) onDone(); });
  if (model === null) return null;
  const failed = model.failed === null ? null : <p className="dc-line"><span className="tx-failed">{model.failed}</span></p>;
  return (
    <>
      <div className="dq-label">
        <span>请知悉</span>
        <Button kind="text" ref={model.focus.openerRef} busy={model.busy} onClick={model.start}>{model.label}</Button>
      </div>
      {model.asking ? <SeenAllConfirm model={model}>{failed}</SeenAllConfirm> : failed}
    </>
  );
}
