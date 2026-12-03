import { Button } from '../Button/index.js';
import { Icon } from '../Icon/index.js';

export type ComposerRefProps = {
  /** The card's or task's square: the class the page gives (`sq z8 s-decide`). */
  square: string;
  /** 引用：〈卡〉, or what the draft is about. */
  text: string;
  /** The × button's name (不问了，回到决定卡; 移除引用). */
  clearLabel: string;
  onClear(): void;
};

/** The card or task this message is about (kit.css `.composer-ref`, Main:995-1003): one quiet line and its ×. */
export function ComposerRef({ square, text, clearLabel, onClear }: ComposerRefProps) {
  return (
    <div className="composer-ref">
      <span className={square} aria-hidden="true"></span>
      <span className="ellipsis">{text}</span>
      <Button size="xs" kind="icon" icon="close" aria-label={clearLabel} title={clearLabel} onClick={onClear} />
    </div>
  );
}

export type ComposerToProps = {
  /** 〈卡〉: 在对话里修改 (Plan:757); 发给：秘书（主对话）… (Goals:246). */
  text: string;
  /** The × button's name (不改了，作为普通消息发; 收起输入框). */
  clearLabel: string;
  onClear(): void;
};

/** Where this message goes, or the one card it changes (kit.css `.composer-to`). */
export function ComposerTo({ text, clearLabel, onClear }: ComposerToProps) {
  return (
    <div className="composer-to">
      <Icon name="talk" size="xs" />
      <span className="ellipsis">{text}</span>
      <Button size="xs" kind="icon" icon="close" aria-label={clearLabel} title={clearLabel} onClick={onClear} />
    </div>
  );
}

export type ComposerQuoteProps = {
  path: string;
  /** 第 3–8 行, as the file page wrote it when quoting. */
  lines: string;
  /** The quoted text was unsaved: 草稿快照. */
  snap: boolean;
  /** A short piece of the quoted text, when there is one. */
  snip: string | null;
  onRemove(): void;
};

/** One file quote waiting in the draft (引用到草稿, kit.css §15.5 `.composer-quote`); quoting never sends. */
export function ComposerQuote({ path, lines, snap, snip, onRemove }: ComposerQuoteProps) {
  return (
    <div className="composer-quote">
      <Icon name="file" size="xs" />
      <span className="cq-main">
        <span className="cq-path" title={path}>{path}</span>
        <span className="cq-lines">{lines}</span>
        {snap ? <span className="cq-snap">草稿快照</span> : null}
      </span>
      <Button size="xs" kind="icon" icon="close" aria-label="移除这条引用" title="移除引用" onClick={onRemove} />
      {snip ? <span className="cq-snip">{snip}</span> : null}
    </div>
  );
}
