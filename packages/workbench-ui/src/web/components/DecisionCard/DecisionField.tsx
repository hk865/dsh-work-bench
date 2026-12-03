import { useId } from 'react';

export type DecisionFieldProps = {
  label: string;
  value: string;
  onChange(value: string): void;
  /** The boards' fixed ids (dc-answer, dc-nr-note, dc-reason…); a box without one gets its own. */
  id?: string | undefined;
  /** A two-line box (`textarea`, the default) or a one-line one (`input`, Decide's annotations and step inputs). */
  kind?: 'area' | 'line' | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  maxLength?: number | undefined;
};

/** A card's text box under its label (`dc-field` + `dc-input`, styles/shared.css). */
export function DecisionField({ label, value, onChange, id, kind = 'area', placeholder, disabled, maxLength }: DecisionFieldProps) {
  const own = useId();
  const boxId = id ?? own;
  return (
    <div className="dc-field">
      <label htmlFor={boxId}>{label}</label>
      {kind === 'area' ? (
        <textarea id={boxId} className="dc-input" rows={2} placeholder={placeholder} maxLength={maxLength} disabled={disabled}
          value={value} onChange={(event) => onChange(event.target.value)}></textarea>
      ) : (
        <input id={boxId} className="dc-input" type="text" placeholder={placeholder} maxLength={maxLength} disabled={disabled}
          value={value} onChange={(event) => onChange(event.target.value)} />
      )}
    </div>
  );
}
