export type SegOption<T extends string> = { value: T; label: string; title?: string | undefined };

export type SegProps<T extends string> = {
  /** The group's `aria-label` (视图, 显示范围, 时间范围, …). */
  label: string;
  value: T;
  options: ReadonlyArray<SegOption<T>>;
  onChange(value: T): void;
  /** Extra classes on `.seg` (`ov-view`). */
  className?: string | undefined;
};

/** The quiet text switch (kit.css §4 `.seg`): 树 / 大纲 / 轨道, groupings, time ranges; the chosen one is pressed. */
export function Seg<T extends string>({ label, value, options, onChange, className }: SegProps<T>) {
  return (
    <div className={'seg' + (className ? ' ' + className : '')} role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          className={'seg-btn' + (option.value === value ? ' is-on' : '')}
          type="button"
          aria-pressed={option.value === value}
          title={option.title}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
