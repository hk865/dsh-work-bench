/**
 * Two record blocks only this page draws (Member.dc.html:456-552): the continuation brief at the head of the record,
 * and an earlier record viewed in the middle — one right-panel group's rows under 回到这条工作线, from rows already
 * read (§2.9: opening and leaving it reads nothing).
 */
import { Fragment, useState } from 'react';
import type { MemberItem, MemberRecordGroup } from '../../view-model/member.js';
import { ReadColumn } from '../../components/AppShell/index.js';
import { AgentProse } from '../../components/Conversation/index.js';
import { Icon } from '../../components/Icon/index.js';
import { RunBlock, densityFlags, type Density } from '../../components/RunBlock/index.js';
import { TextParts } from '../../components/Text/index.js';

/** 接续说明: what the requeued Run was given, only from saved facts (Member:484-494). */
export function BriefBlock({ rows }: { rows: ReadonlyArray<{ k: string; v: string }> }) {
  return (
    <div className="brief-blk">
      <div className="sys-line"><Icon name="history" size="sm" /><span>接续说明：只用已保存的事实组装</span></div>
      <dl className="d-dl">{rows.map((row) => <Fragment key={row.k}><dt>{row.k}</dt><dd>{row.v}</dd></Fragment>)}</dl>
    </div>
  );
}

/** A message's delivery track, read-only (Member:2582-2593). */
function trackOf(item: Extract<MemberItem, { kind: 'message' }>): string[] {
  const words: string[] = [];
  if (item.track.delivery === 'queued') words.push('已排队');
  if (item.track.delivery === 'delivered') words.push('已送达');
  if (item.track.appliedAt !== null) words.push('已生效');
  if (item.track.rejectedAt !== null) words.push('被拒绝');
  return words;
}

function Track({ head, words, rejected }: { head: string; words: readonly string[]; rejected: boolean }) {
  return (
    <span className={'deliv' + (rejected ? ' is-rejected' : '')} aria-label="消息状态：只读">
      <span>{head}</span><span className="sep">·</span>
      {words.map((word, index) => (
        <Fragment key={word}>{index > 0 ? <span className="sep">→</span> : null}<span className={index === words.length - 1 ? 'on' : ''}>{word}</span></Fragment>
      ))}
    </span>
  );
}

export function PastRecord({ group, id, density, onBack, onOpenPath }: {
  group: MemberRecordGroup; id: string; density: Density; onBack(): void; onOpenPath(path: string): void;
}) {
  const [open, setOpen] = useState<Readonly<Record<string, boolean>>>({});
  const picked = group.rows[Number(id.slice(group.key.length + 1))];
  const name = picked === undefined ? '' : picked.kind === 'run' ? '工作记录 · ' + picked.head : picked.kind === 'message' ? picked.voice.line
    : picked.kind === 'ask' ? picked.question : picked.kind === 'brief' ? '接续说明' : 'text' in picked ? picked.text : '';
  return (
    <div className="thread">
      <ReadColumn>
        <div className="sys-line">
          <Icon name="history" size="sm" /><span>{name}</span>
          <button className="btn-text t" type="button" onClick={onBack}>回到这条工作线</button>
        </div>
        {group.rows.map((item, index) => {
          const key = String(index);
          switch (item.kind) {
            case 'run': {
              /* Member:2557-2569: a live Run opens by default and says 正在执行：…; one sentence draws no steps. */
              const steps = item.runSteps;
              const live = steps?.live === true;
              const sentence = steps !== null && steps.sentence !== '';
              const head = steps === null ? item.head : sentence ? steps.sentence : steps.head;
              return (
                <RunBlock key={key} head={(live ? '正在执行：' : '') + head} word={live ? '' : item.word} tx="tx-plain"
                  time={steps !== null ? steps.time : item.at} live={live} open={!sentence && (open[key] ?? (live || densityFlags(density).autoOpen))}
                  onToggle={() => setOpen((was) => ({ ...was, [key]: !(was[key] ?? (live || densityFlags(density).autoOpen)) }))}
                  sentenceOnly={sentence} steps={steps} density={density} onOpenPath={onOpenPath} onStop={() => undefined}
                  rawTo={steps?.rawHref ?? null} />
              );
            }
            case 'message': {
              /* whose words decide the drawing, as in the line's record (line-view.ts): yours in your bubble, an agent's as
                 Markdown, the platform's as a system line; each keeps its delivery track (yours headed 直接干预) */
              const { voice } = item;
              const track = <Track head={voice.kind === 'person' ? voice.from : '投递'} words={trackOf(item)} rejected={item.track.rejectedAt !== null} />;
              const said = voice.kind === 'person' ? (
                <div className="msg-user">
                  <div className="bubble">{voice.text}</div>
                  <span className="lv-rt">
                    <span className="lv-dot" aria-hidden="true">·</span><span className="lv-w tx-plain">{item.replyWord}</span>
                    <span className="lv-dot" aria-hidden="true">·</span><span className="lv-w tx-plain">{item.wakeWord}</span>
                  </span>
                  <span className="msg-time">{item.at}</span>
                  {track}
                </div>
              ) : voice.kind === 'agent' ? <><AgentProse text={voice.text} from={[voice.from, item.replyWord, item.wakeWord].join(' · ')} time={item.at} />{track}</>
                : <><div className="sys-line" title={voice.text}><span><TextParts parts={voice.parts} /></span><span className="t">{item.at}</span></div>{track}</>;
              return <Fragment key={key}>{said}{item.reply !== null ? <AgentProse text={item.reply} /> : null}</Fragment>;
            }
            case 'ask':
              return (
                <Fragment key={key}>
                  <div className="msg-user">
                    <div className="bubble">{item.question}</div>
                    <span className="msg-time">{item.at}</span>
                    <Track head="咨询" words={item.phase === null ? [] : [item.phase]} rejected={false} />
                    {item.answer === null ? <p className="pnote">还没回答</p> : null}
                  </div>
                  {item.answer !== null ? <AgentProse text={item.answer} /> : null}
                </Fragment>
              );
            case 'brief': return <BriefBlock key={key} rows={item.rows} />;
            case 'sep': return <div className="attempt-sep" key={key}>{item.text}</div>;
            case 'day': return <div className="lv-day" key={key}>{item.text}</div>;
            default: return <div className="sys-line" key={key}><span>{item.text}</span><span className="t">{item.at}</span></div>;
          }
        })}
      </ReadColumn>
    </div>
  );
}
