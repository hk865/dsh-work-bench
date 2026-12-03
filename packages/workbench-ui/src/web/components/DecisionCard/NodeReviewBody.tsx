import { Button } from '../Button/index.js';
import { DecisionField } from './DecisionField.js';
import type { NodeReviewFacts } from './node-review.js';

export type NodeReviewBodyProps = {
  /** What the delivery read says about the first pending node (`nodeReviewFactsOf`). */
  facts: NodeReviewFacts;
  /** The 提交说明 as it stands: the person's edit, else the secretary's draft. */
  note: string;
  onNote(text: string): void;
  onOpenFile(path: string): void;
  /** 退回去改 is open, with its 哪里不对. */
  rework: { open: boolean; reason: string };
  onReason(text: string): void;
  onReworkStart(): void;
  onReworkBack(): void;
  onReworkGo(): void;
  onPrimary(): void;
  onAsk(): void;
  /** A node write is in flight: the boxes lock and the buttons wait. */
  busy: boolean;
  /** The last write's connection dropped: that button says 再点一次 and replays it. */
  retry: 'commit' | 'rework' | null;
  /** A write's refusal, and the Host's own words under it (a git refusal). */
  error: string;
  errorDetail: string;
  /** 重试 the delivery read after it failed. */
  onReadRetry(): void;
  /** The node receipts could not be read. */
  receiptsUnreadable: boolean;
};

/**
 * The node review card's body (121-45, 121-173; Main:887-930): the files the node changed, the commit note, 退回去改
 * with its reason, and 认可 / 通过并提交. The words, offs and tips of its buttons are the card's own rules (Main:4757-4795).
 */
export function NodeReviewBody(props: NodeReviewBodyProps) {
  const { facts, note, busy, retry, rework } = props;
  const noNote = !facts.allClean && note.trim() === '';
  const primaryOff = facts.readFailed || (retry === 'commit' ? false : busy || noNote);
  const reworkOff = busy || facts.readFailed;
  const reworkGoOff = facts.readFailed || (retry === 'rework' ? false : busy || rework.reason.trim() === '');
  const error = props.error || facts.readError;
  return (
    <>
      <div className="dc-body">
        <p className="dc-title">{facts.title}</p>
        <p className="dc-line">{facts.line}</p>
        {facts.files.length > 0 ? (
          <div className="dc-files">
            {facts.files.map((file) => (
              <button className="frow" type="button" key={file.path} title={file.path} onClick={() => props.onOpenFile(file.path)}>
                <span className="fname">{file.name}</span><span className="fdir">{file.dir}</span>
                <span className="fmeta">{file.lines}</span>
                {file.changed ? <span className="tx-decide">刚变了</span> : null}
                {file.note !== '' ? <span className="t3">{file.note}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
        {!facts.readFailed && !facts.allClean ? (
          <DecisionField id="dc-nr-note" label={facts.noteLabel} value={note} disabled={busy} onChange={props.onNote} />
        ) : null}
        <p className="dc-line">{facts.changed ? '说明是按改之前的内容写的，可以改一改，或点“问秘书”' : ''}</p>
        {facts.next !== '' ? <p className="dc-line">{facts.next}</p> : null}
        {rework.open ? (
          <DecisionField id="dc-nr-reason" label="哪里不对" placeholder="写哪里不对，退回时交给秘书" maxLength={2000}
            value={rework.reason} disabled={busy} onChange={props.onReason} />
        ) : null}
        {error !== '' ? <p className="dc-line"><span className="tx-failed">{error}</span></p> : null}
        {props.errorDetail !== '' ? <p className="dc-line">{props.errorDetail}</p> : null}
      </div>
      <div className="dc-foot">
        <Button size="sm" className="first" icon="talk" busy={busy} title="" onClick={props.onAsk}>问秘书</Button>
        <Button size="sm" kind="line" busy={reworkOff} title={reworkOff ? '' : '退回去改：这一步回到待执行，改动留在工作区'}
          onClick={props.onReworkStart}>退回去改</Button>
        {rework.open ? (
          <>
            <Button size="sm" onClick={() => { if (!busy) props.onReworkBack(); }}>返回</Button>
            <Button size="sm" kind="primary" busy={reworkGoOff} onClick={props.onReworkGo}
              title={rework.reason.trim() === '' ? '先写哪里不对，才能退回重做' : ''}>
              {retry === 'rework' ? '再点一次' : '退回重做'}
            </Button>
          </>
        ) : (
          <Button size="sm" kind="primary" busy={primaryOff} onClick={props.onPrimary}
            title={busy || facts.readFailed ? '' : noNote ? '先写提交说明' : ''}>
            {retry === 'commit' ? '再点一次' : busy ? '提交中…' : facts.allClean ? '认可' : '通过并提交'}
          </Button>
        )}
      </div>
      {facts.readError !== '' ? <Button kind="text" onClick={props.onReadRetry}>重试</Button> : null}
      {props.receiptsUnreadable ? <p className="dc-line"><span className="tx-failed">回执暂时读不到</span></p> : null}
    </>
  );
}
