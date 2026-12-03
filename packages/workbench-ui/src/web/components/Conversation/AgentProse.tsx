import { useMemo } from 'react';
import { Markdown, StructuredOutput } from '../Text/index.js';
import { structuredOf } from '../../view-model/text.js';

export type AgentProseProps = {
  text: string;
  /** Who answered (`.msg-from`), when the conversation names it. */
  from?: string | undefined;
  /** When, after `from` (`.msg-time`, shown on hover): a line's message has one. */
  time?: string | undefined;
};

/** An agent's answer (kit.css `.msg-agent`): Markdown, or the summary of the JSON a planning answer is (polish.md R1, R2). */
export function AgentProse({ text, from, time }: AgentProseProps) {
  const value = useMemo(() => structuredOf(text), [text]);
  return (
    <div className="msg-agent">
      {from ? <span className="msg-from">{from}{time ? <span className="msg-time">{time}</span> : null}</span> : null}
      {value.kind === 'text' ? <Markdown text={text} /> : <StructuredOutput value={value} />}
    </div>
  );
}
