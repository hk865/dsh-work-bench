/**
 * The Member page's own writes (boot `attestLine` :1973-1989, `reactivateLine` :2102-2125, `archiveLine`
 * :2126-2180, `handoffLine` :2181-2200; Member.dc.html `memberLifecycle` :2342-2418), with the same routes, pins and
 * words. The line view's controls and sends are the shared `useLineActions`; these share one in-flight state of their
 * own (a second click sends nothing, the page greys their buttons). A refusal goes to the composer's foot and closes
 * the card that sent it; the partial-archive card and the attest card keep their failure inside (Member:2397-2403).
 */
import { useRef, useState } from 'react';
import type { SessionRecord, SessionWorkLink } from '@dsh-workbench/workbench-contracts/core/session';
import type { ArchiveWaitChoiceV1 } from '@dsh-workbench/workbench-contracts/core/session-archive';
import type { CoreRouteSuffix, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { RouteError, committedValue, readyValue, type HostClient, type RouteReply } from '../../api/client.js';
import { archiveWriteTextOf, attestWriteTextOf, logReadError, pageTextOf, writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { reworkRefusalTextOf } from '../../view-model/decide.js';
import type { MemberLine } from '../../view-model/member.js';
import type { LineKey } from '../../view-model/nav.js';
import { archiveResponsibilities, type ArchiveDraft } from './lifecycle.js';

type ArchiveResult = { state: 'archived' | 'pending' | 'partial'; message: string; session: SessionRecord; requeueRefusals: unknown[] };

/** The card in the dock: 核对未知结果, 归档这条工作线？, the partial archive's recovery, or 换手. */
export type MemberCard =
  | { kind: 'attest' }
  | { kind: 'archive'; draft: ArchiveDraft; sessionRef: LineKey; record: SessionRecord }
  | { kind: 'recovery'; title: string; details: string[]; sessionRef: LineKey; requestId: string; session: SessionRecord }
  | { kind: 'handoff' };

/** A line under the record: the receipt of a write; a handoff names its successor once the rail lists it. */
export type MemberNote = string | { successor: LineKey | null };

type Op = (client: HostClient, reread: () => void) => Promise<void>;
const requestId = () => globalThis.crypto.randomUUID();

/** boot `readMemberSession`: the session read the lifecycle writes pin. */
async function sessionOf<T>(client: HostClient, scope: CoreScope, ref: LineKey, route: 'sessions/read' | 'sessions/facts'): Promise<T> {
  try {
    return readyValue<T>(await client.post(route, scope, ref), route);
  } catch (error) {
    logReadError(error);
    throw new Error(error instanceof RouteError && error.code === 'not_found' ? '找不到这条工作线。' : pageTextOf(error));
  }
}

const sessionRefOf = (line: MemberLine, kind: 'reactivate' | 'archive') =>
  line.controls.find((control) => control.kind === kind)?.target.sessionRef ?? line.key;

export function useMemberWrites(scope: CoreScope, line: MemberLine | null) {
  const write = useCheckedWrite<{ scope: CoreScope; op: Op }, void>((client, input, reread) => input.op(client, reread));
  const look = useCheckedWrite<{ scope: CoreScope; op: Op }, void>((client, input, reread) => input.op(client, reread), { reread: false });
  const [card, setCard] = useState<MemberCard | null>(null);
  const [notes, setNotes] = useState<MemberNote[]>([]);
  const [error, setError] = useState('');
  const [cardError, setCardError] = useState('');
  const [reason, setReason] = useState('');
  /* The guard reads the live state, so two clicks in one turn send one write (B1-2, ⑥). */
  const inFlight = useRef(false);

  const go = async (which: typeof write, op: Op, failed: (text: string) => void): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setError('');
    setCardError('');
    const result = await which.run({ scope, op });
    inFlight.current = false;
    if (!result.ok) failed(result.error.message);
    return result.ok;
  };
  const toFoot = (text: string) => { setCard(null); setError(text); };

  /* What one archive write answered: done (its receipt under the record) or partial (the recovery card). */
  const archived = (sessionRef: LineKey, value: ArchiveResult) => {
    const refusals = value.requeueRefusals.map((refusal) => reworkRefusalTextOf('requeue', refusal));
    const id = value.session.archiveRequest?.requestId;
    if (value.state === 'partial' && id !== undefined) {
      setCard({ kind: 'recovery', title: value.message + '。', details: refusals, sessionRef, requestId: id, session: value.session });
    } else {
      setCard(null);
      setNotes([value.message, ...refusals]);
    }
  };
  const archiveSend = (sessionRef: LineKey, send: (client: HostClient) => Promise<RouteReply>, route: string): Op => async (client) => {
    let value: ArchiveResult;
    try {
      value = readyValue<ArchiveResult>(await send(client), route);
    } catch (thrown) {
      throw new Error(archiveWriteTextOf(thrown));
    }
    archived(sessionRef, value);
  };

  return {
    busy: write.busy || look.busy,
    card, notes, error, cardError, reason, setReason,
    /** Every other write of the line clears this page's failure first (one foot, Member:2443-2453). */
    clearError: () => setError(''),
    openAttest: () => { setError(''); setCardError(''); setReason(''); setCard({ kind: 'attest' }); },
    openHandoff: () => { setError(''); setCardError(''); setCard({ kind: 'handoff' }); },
    close: () => { setCard(null); setCardError(''); setReason(''); },

    attest: () => {
      const attest = line?.attest ?? null;
      const why = reason.trim();
      if (attest === null || why === '') return;
      void go(write, async (client) => {
        const target = attest.target;
        const input = target.queryRunRef !== undefined ? { queryRunRef: target.queryRunRef, reason: why }
          : target.runRef !== undefined ? { runRef: target.runRef, reason: why } : null;
        if (input === null) throw new Error(writeTextOf(new Error('this attestation names no Run')));
        try {
          committedValue(await client.write(attest.route as CoreRouteSuffix, scope, { input, meta: { requestId: requestId(), expected: attest.pins } }),
            attest.route);
        } catch (thrown) {
          throw new Error(attestWriteTextOf(thrown));
        }
      }, setCardError).then((ok) => { if (ok) { setCard(null); setReason(''); } });
    },

    reactivate: () => {
      if (line === null) return;
      const open = line;
      void go(write, async (client, reread) => {
        const sessionRef = sessionRefOf(open, 'reactivate');
        const { record } = await sessionOf<{ record: SessionRecord }>(client, scope, sessionRef, 'sessions/read');
        try {
          committedValue(await client.write('sessions/reactivate', scope, { input: { sessionRef, reason: '在工作线页面重新启用' },
            meta: { requestId: requestId(), expected: [{ ref: record.ref, revision: record.revision }] } }), 'sessions/reactivate');
        } catch (thrown) {
          if (thrown instanceof RouteError && thrown.code === 'invalid') {
            reread();
            throw new Error('这条线已经回到活跃的工作线里。');
          }
          if (thrown instanceof RouteError && thrown.code === 'capacity') {
            throw new Error(open.duty.word + '工作线已到上限。先归档一条，或到设置里调高上限。');
          }
          throw new Error(writeTextOf(thrown));
        }
        setNotes(['已重新启用']);
      }, setError);
    },

    /** 归档: read the session and its open wait first, then ask (boot `archiveLine`'s first half). */
    openArchive: () => {
      if (line === null) return;
      const open = line;
      void go(look, async (client) => {
        const sessionRef = sessionRefOf(open, 'archive');
        const [{ record, links }, facts] = await Promise.all([
          sessionOf<{ record: SessionRecord; links: SessionWorkLink[] }>(client, scope, sessionRef, 'sessions/read'),
          sessionOf<{ wait: Pick<ArchiveWaitChoiceV1, 'runRef' | 'messageRef'> | null }>(client, scope, sessionRef, 'sessions/facts'),
        ]);
        const wait: ArchiveWaitChoiceV1 | null = facts.wait === null ? null
          : { kind: 'cancel', runRef: facts.wait.runRef, messageRef: facts.wait.messageRef };
        setCard({ kind: 'archive', sessionRef, record, draft: {
          tasks: archiveResponsibilities(open, links), wait, running: open.status.live,
          unknownStopped: open.attest?.target.runRef != null, secretary: open.duty.code === 'secretary',
        } });
      }, setError);
    },

    /** The card's own button: 归档, the recovery's 再试一次 (archive-continue) or 不归档了 (archive-release), 换手. */
    confirm: (shown: MemberCard) => {
      if (shown.kind === 'archive') {
        const { draft, sessionRef, record } = shown;
        void go(write, archiveSend(sessionRef, (client) => client.write('sessions/archive-line', scope, {
          input: { sessionRef, reason: '在工作线页面归档', tasks: draft.tasks.map((task) => task.choice), wait: draft.wait,
            confirmUnknownStopped: draft.unknownStopped },
          meta: { requestId: requestId(), expected: [{ ref: record.ref, revision: record.revision }] },
        }), 'sessions/archive-line'), toFoot);
      } else if (shown.kind === 'recovery') {
        void go(write, archiveSend(shown.sessionRef, (client) => client.post('sessions/archive-continue', scope,
          { sessionRef: shown.sessionRef, archiveRequestId: shown.requestId }), 'sessions/archive-continue'), setCardError);
      } else if (shown.kind === 'handoff' && line !== null) {
        const key = line.key;
        void go(write, async (client, reread) => {
          let progress: { stage: string; successor: LineKey | null; archived: boolean };
          try {
            progress = readyValue(await client.post('secretaries/handoff', scope, { commandId: requestId(), session: key }), 'secretaries/handoff');
          } catch (thrown) {
            throw new Error(thrown instanceof RouteError && thrown.code === 'busy'
              ? '这条线上还有一项交接或归档没做完，等它做完。' : writeTextOf(thrown));
          }
          reread();
          setCard(null);
          if (progress.archived) setNotes([{ successor: progress.successor }]);
          else if (progress.stage !== 'finished') setNotes(['换手进行中，平台会接着做完。']);
        }, toFoot);
      }
    },

    /** The recovery card's 不归档了: give the accepted archive request back (boot `release`). */
    release: (shown: Extract<MemberCard, { kind: 'recovery' }>) => {
      void go(write, async (client) => {
        try {
          committedValue(await client.write('sessions/archive-release', scope, {
            input: { sessionRef: shown.sessionRef, archiveRequestId: shown.requestId, reason: '你在成员页取消了归档' },
            meta: { requestId: requestId(), expected: [{ ref: shown.session.ref, revision: shown.session.revision }] },
          }), 'sessions/archive-release');
        } catch (thrown) {
          throw new Error(writeTextOf(thrown));
        }
        setCard(null);
        setNotes(['已取消归档']);
      }, setCardError);
    },
  };
}

export type MemberWrites = ReturnType<typeof useMemberWrites>;
