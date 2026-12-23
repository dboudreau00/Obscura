/**
 * A question that has to be answered before anything else.
 *
 * The browser's own `<dialog>`: it keeps the focus inside, closes on Escape and gives the focus back, and it
 * puts everything behind it out of reach of a screen reader. Hand-made ones usually miss one of these.
 */

import { useEffect, useId, useRef, type FormEvent, type ReactNode } from "react";

import type { Action } from "./actions.ts";

export interface DialogProps {
  title: string;
  children?: ReactNode;
  /** The button that does it. */
  confirm: string;
  /** What it does cannot be undone. */
  danger?: boolean;
  disabled?: boolean;
  cancel?: string;
  action: Action;
  onConfirm: () => Promise<void>;
  /** For something that waits for somebody: gives up on it, so that the dialog can be left meanwhile. */
  onStop?: () => void;
  onClose: () => void;
}

export function Dialog({ title, children, confirm, danger, disabled, cancel = "Cancel", action, onConfirm, onStop, onClose }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const leave = () => {
    onStop?.();
    onClose();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await action.run(onConfirm)) onClose();
  };

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!action.busy || onStop) leave();
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <h2 id={titleId}>{title}</h2>
        {children}
        {action.error && (
          <p className="error" role="alert">
            {action.error}
          </p>
        )}
        <div className="actions">
          <button type="button" className="ghost" onClick={leave} disabled={action.busy && !onStop}>
            {cancel}
          </button>
          <button type="submit" className={danger ? "danger" : "primary"} disabled={disabled || action.busy}>
            {confirm}
          </button>
        </div>
      </form>
    </dialog>
  );
}
