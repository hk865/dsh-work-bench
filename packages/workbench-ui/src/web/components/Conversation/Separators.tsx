/** The rule between two attempts of a line's work, its words in the middle (kit.css `.attempt-sep`). */
export function AttemptSep({ text }: { text: string }) {
  return <div className="attempt-sep">{text}</div>;
}

/** A day's heading in a line's record (kit.css `.lv-day`). */
export function DayLine({ text }: { text: string }) {
  return <div className="lv-day">{text}</div>;
}
