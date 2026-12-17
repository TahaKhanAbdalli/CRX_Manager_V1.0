import { useState, type ComponentProps } from 'react';

/**
 * A number box that keeps what is typed while it has focus (the repo's draft-text pattern, as invoices/PriceInput).
 * Showing the settled number after each key rewrote the text under the rep: 0.09 became $9 and 1.9999 became 29
 * (Mason's QA, 2026-12-16). Every change passes the WHOLE text; leaving the box shows the settled number. A number
 * changed from outside (Reset, a new customer) replaces the typed text at once. Give it a `key` per product, so typed
 * text never moves to another product.
 */
export default function NumberBox({ value, onText, onBlur, ...rest }: Omit<ComponentProps<'input'>, 'type' | 'value' | 'onChange'> & {
  value: number | string;
  onText: (text: string) => void;
}) {
  const [draft, setDraft] = useState<{ text: string; justTyped: boolean } | null>(null);
  const [seen, setSeen] = useState(value);
  // A change that comes with the typing is its own result; any later one is from outside.
  if (draft?.justTyped) {
    setDraft({ ...draft, justTyped: false });
    setSeen(value);
  } else if (!Object.is(value, seen)) {
    setDraft(null);
    setSeen(value);
  }

  return (
    <input
      {...rest}
      type="number"
      value={draft ? draft.text : value}
      onChange={(e) => {
        setDraft({ text: e.target.value, justTyped: true });
        // Half a number ("1e", "-") reads as blank: keep the last good one instead of clearing it.
        if (!e.target.validity.badInput) onText(e.target.value);
      }}
      onBlur={(e) => { setDraft(null); onBlur?.(e); }}
    />
  );
}
