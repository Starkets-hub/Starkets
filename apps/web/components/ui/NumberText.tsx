import { Fragment } from 'react';
import { SUBSCRIPT_DIGITS } from '../../lib/format.ts';

const SUBSCRIPT_RUN = new RegExp(`[${SUBSCRIPT_DIGITS}]+`, 'g');

/** A piece of the text, at its offset in it; sub marks a run of subscript digits. */
type Part = { at: number; text: string; sub: boolean };

/**
 * A formatted number as text, with a subscript zero count drawn as a <sub> of ordinary digits.
 * Geist Mono has no glyphs for the Unicode subscripts, so the browser would take them from
 * another font at a size that reads like commas. Give screen readers the full decimal
 * separately.
 */
export function NumberText({ text, className }: { text: string; className?: string | undefined }) {
  const parts: Part[] = [];
  let last = 0;
  for (const match of text.matchAll(SUBSCRIPT_RUN)) {
    if (match.index > last)
      parts.push({ at: last, text: text.slice(last, match.index), sub: false });
    const digits = [...match[0]].map((c) => SUBSCRIPT_DIGITS.indexOf(c)).join('');
    parts.push({ at: match.index, text: digits, sub: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ at: last, text: text.slice(last), sub: false });
  return (
    <span className={className}>
      {parts.map((part) =>
        part.sub ? (
          <sub key={part.at}>{part.text}</sub>
        ) : (
          <Fragment key={part.at}>{part.text}</Fragment>
        ),
      )}
    </span>
  );
}
