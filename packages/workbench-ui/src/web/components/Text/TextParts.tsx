import type { TextPart } from '../../view-model/text.js';

/** A platform sentence in the page's words (`textPartsOf`): a shortened id, path or time keeps its whole value in the
 * hover; the words between them are plain text. */
export function TextParts({ parts }: { parts: readonly TextPart[] }) {
  return <>{parts.map((part, at) => (part.full === undefined ? part.text : <span key={at} title={part.full}>{part.text}</span>))}</>;
}
