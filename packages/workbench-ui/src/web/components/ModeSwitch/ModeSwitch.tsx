import type { ReactNode } from 'react';
import type { HoverBind } from '../HoverCard/index.js';
import { Icon, type IconName } from '../Icon/index.js';

export type ModeOption<T extends string> = {
  value: T;
  /** The words; Settings adds its “ · 默认” after them. */
  label: ReactNode;
  /** The line composer's icons (问一问 `ask`, 直接干预 `intervene`); an option with an icon is a `.lv-mb` button. */
  icon?: IconName | undefined;
  /** Given, the button says whether it can be chosen (`aria-disabled`); an off one stays pale and choosing it does nothing. */
  off?: boolean | undefined;
  /** The option's hover card (what this way does), from `useHoverCard().bind`. */
  hover?: HoverBind | undefined;
};

export type ModeSwitchProps<T extends string> = {
  /** The group's `aria-label` (怎么发给 秘书 1; 结构提案自动批准). */
  label: string;
  value: T;
  options: ReadonlyArray<ModeOption<T>>;
  onChange(value: T): void;
  /** Settings puts the switch inside a line of words (`span.mode`); the line composer's is a block (`div.mode`). */
  inline?: boolean | undefined;
};

/** The kit's boxed switch (kit.css `.mode`/`.mode-btn`, §19.6): one chosen option of two or three, as radio buttons. */
export function ModeSwitch<T extends string>({ label, value, options, onChange, inline = false }: ModeSwitchProps<T>) {
  const Box = inline ? 'span' : 'div';
  return (
    <Box className="mode" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={option.value === value}
          className={'mode-btn' + (option.icon ? ' lv-mb' : '') + (option.value === value ? ' is-on' : '') + (option.off ? ' is-off' : '')}
          aria-disabled={option.off} onClick={() => { if (!option.off) onChange(option.value); }} {...option.hover}>
          {option.icon ? <Icon name={option.icon} size="sm" /> : null}
          {option.label}
        </button>
      ))}
    </Box>
  );
}
