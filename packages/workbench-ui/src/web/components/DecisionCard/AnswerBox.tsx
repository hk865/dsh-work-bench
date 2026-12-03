import { Button } from '../Button/index.js';
import { DecisionField } from './DecisionField.js';

export type AnnotationBoxProps = {
  /** The card's objects, each with its own note (Y11). */
  items: ReadonlyArray<{ objectKey: string; label: string; text: string }>;
  onText(objectKey: string, text: string): void;
  /** Decide folds them under 加批注（n） and gives each a one-line box; Main draws them open, two lines each. */
  fold?: { open: boolean; onToggle(): void } | null | undefined;
};

/** A note per object under the answer (Main:961-966, Decide:356-367). */
export function AnnotationBox({ items, onText, fold }: AnnotationBoxProps) {
  const boxes = items.map((item) => (
    <DecisionField key={item.objectKey} label={item.label} kind={fold ? 'line' : 'area'} value={item.text}
      onChange={(text) => onText(item.objectKey, text)} />
  ));
  if (!fold) return <>{boxes}</>;
  const count = '（' + String(items.length) + '）';
  return (
    <>
      <Button kind="text" className="dc-more" aria-expanded={fold.open} onClick={fold.onToggle}>
        {(fold.open ? '收起批注' : '加批注') + count}
      </Button>
      {fold.open ? boxes : null}
    </>
  );
}

export type AnswerBoxProps = {
  /** 你的话（可选）; Main: 你的话（写一句才能确定）when the words are the answer. */
  label: string;
  placeholder: string;
  value: string;
  onChange(value: string): void;
  /** Decide: which step the words go with (这段话跟着你点的那一步发出…). */
  hint?: string | null | undefined;
  annotations?: AnnotationBoxProps | null | undefined;
};

/** The card's answer words (M9/D42-1, Y11): the box, Decide's hint under it, and the per-object notes. */
export function AnswerBox({ label, placeholder, value, onChange, hint, annotations }: AnswerBoxProps) {
  return (
    <>
      <DecisionField id="dc-answer" label={label} placeholder={placeholder} value={value} onChange={onChange} />
      {hint ? <p className="dc-line">{hint}</p> : null}
      {annotations ? <AnnotationBox {...annotations} /> : null}
    </>
  );
}
