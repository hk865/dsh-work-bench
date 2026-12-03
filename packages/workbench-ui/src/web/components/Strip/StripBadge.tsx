import './strip.css';

/** A count in the corner of a strip icon (layout 121-176): warm (the kit's 要决定 yellow) for what waits for you, grey
 * for the rest. The icon's own label says the number; this tag is only drawn. */
export function StripBadge({ text, warm }: { text: string; warm: boolean }) {
  return <span className={'strip-n' + (warm ? ' is-warm' : '')} aria-hidden="true">{text}</span>;
}
