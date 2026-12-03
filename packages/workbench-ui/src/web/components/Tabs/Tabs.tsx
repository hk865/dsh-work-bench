export type TabsProps<T extends string> = {
  /** The tab list's `aria-label` (对话视图, …). */
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange(value: T): void;
};

/** Quiet text tabs (kit.css §4 `.tabs/.tab`): 对话 / 轨迹; the shown one is selected and underlined. */
export function Tabs<T extends string>({ label, value, options, onChange }: TabsProps<T>) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          className={'tab' + (option.value === value ? ' is-on' : '')}
          type="button"
          role="tab"
          aria-selected={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
