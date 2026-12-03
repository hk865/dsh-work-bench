import { fmtCount, type Structured } from '../../view-model/text.js';
import { Code } from './Code.js';
import { Markdown } from './Markdown.js';

export type StructuredOutputProps = {
  /** `structuredOf`'s reading of the text; prose (`text`) is drawn by `Markdown` instead. */
  value: Exclude<Structured, { kind: 'text' }>;
  /** A check report's command: the report names only the check id, the page knows the command. */
  command?: string | null | undefined;
};

/** The whole JSON in a closed fold, pretty-printed in mono and scrolling inside. */
function Full({ label, text }: { label: string; text: string }) {
  return (
    <details className="so-full">
      <summary>{label}</summary>
      <pre>{text}</pre>
    </details>
  );
}

/** JSON an agent answered or a stored report (polish.md “文字件”; old timeline `renderAssistantContent`): a known kind
 * shows its summary first and keeps the whole output folded; any other JSON is one fold that says how long it is. */
export function StructuredOutput({ value, command }: StructuredOutputProps) {
  if (value.kind === 'json') return <div className="so"><Full label={'结构化输出（' + fmtCount(value.size) + ' 字）'} text={value.full} /></div>;
  if (value.kind === 'witness_report') return <div className="so"><Markdown text={value.text} /><Full label="报告原文" text={value.full} /></div>;
  if (value.kind === 'check_report') {
    const result = [value.result, value.exitCode === null ? '' : '退出码 ' + String(value.exitCode),
      value.seconds === null ? '' : String(value.seconds) + ' 秒'].filter((part) => part !== '').join('，');
    return (
      <div className="so">
        <dl className="so-kv">
          <dt>检查</dt><dd>{value.checkId}</dd>
          {command ? <><dt>命令</dt><dd><Code text={command} /></dd></> : null}
          <dt>结果</dt><dd>{result}</dd>
          {value.tail !== '' ? <><dt>输出尾部</dt><dd><Code text={value.tail} block /></dd></> : null}
        </dl>
        <Full label="报告原文" text={value.full} />
      </div>
    );
  }
  const planning = value.kind === 'plan';
  const listName = planning ? '候选任务' : '需要你确认';
  return (
    <div className="so">
      <p className="so-tag">{planning ? '计划候选 · 模型输出' : '待决问题 · 模型输出'}</p>
      <Markdown text={value.summary} />
      {value.items.length > 0 ? (
        <>
          <p className="so-tag">{listName}</p>
          <ol className="so-list" aria-label={listName}>{value.items.map((item, at) => <li key={at}><Markdown text={item} className="" /></li>)}</ol>
        </>
      ) : null}
      {value.checks > 0 ? <p className="so-tag">{'采用后会装上 ' + String(value.checks) + ' 条检查'}</p> : null}
      <Full label="完整结构化输出" text={value.full} />
    </div>
  );
}
