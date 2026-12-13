import { useId, useLayoutEffect, useRef, type ReactNode } from "react";

// Only the open disclosure owns the ref. Removing an item also releases its trigger.
export function useReviewDisclosure(clear: () => void, saveError?: string) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const focusTrigger = () => trigger.current?.focus();
  const cancel = () => {
    focusTrigger();
    clear();
  };
  return {
    id, cancel, focusTrigger, saveError,
    button: (expanded: boolean, open: () => void) => ({
      ref: expanded ? trigger : undefined,
      "aria-expanded": expanded,
      "aria-controls": expanded ? id : undefined,
      onClick: expanded ? cancel : open
    })
  };
}

export type ReviewDisclosure = ReturnType<typeof useReviewDisclosure>;

export function ReviewConfirmation({
  review, label, wording, busy, children, disabled, destructive = false, onConfirm
}: {
  review: ReviewDisclosure;
  label: string;
  wording?: string[];
  busy: boolean;
  disabled: boolean;
  destructive?: boolean;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const failure = useRef<HTMLParagraphElement>(null);
  const errorId = review.saveError ? review.id + "-error" : undefined;
  const description = [wording?.length && review.id + "-wording", errorId].filter(Boolean).join(" ");
  useLayoutEffect(() => {
    const group = panel.current;
    // Keep a note field's autofocus. For decisions, start on the wording, never Confirm.
    if (!group || group.contains(document.activeElement)) return;
    group.focus({ preventScroll: true });
    group.scrollIntoView?.({ block: "start" });
  }, []);

  useLayoutEffect(() => {
    // Disabling Confirm can drop focus to the document during a write. Respect
    // a user who has moved on, and require a fresh Tab to retry the decision.
    if (review.saveError && document.activeElement === document.body) failure.current?.focus();
  }, [review.saveError]);

  return <div ref={panel} id={review.id} role="group" tabIndex={-1} aria-label={label} aria-busy={busy}
    aria-describedby={description || undefined}
    className="mt-3 scroll-mt-3 rounded-lg border border-[var(--border-soft)] bg-[var(--bg-inset)] p-3"
    onKeyDown={event => {
      if (busy || event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        review.cancel();
      } else if (event.key === "Tab" && event.shiftKey) {
        const group = event.currentTarget;
        const first = group.querySelector("textarea:enabled, input:enabled, button:enabled");
        if (event.target === group || event.target === first) {
          event.preventDefault();
          review.focusTrigger();
        }
      }
    }}>
    {wording?.length ? <div id={review.id + "-wording"}>
      {wording.map((line, index) => <p key={index} className="mb-2 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{line}</p>)}
    </div> : null}
    {children}
    {review.saveError && <p ref={failure} id={errorId} role="alert" tabIndex={-1}
      className="mt-3 rounded-lg bg-[var(--tint-red)] p-3 text-sm text-[var(--red-text)] [overflow-wrap:anywhere]">
      {review.saveError}
    </p>}
    <div className="mt-3 flex gap-2">
      <button type="button" disabled={busy || disabled} aria-describedby={errorId} onClick={onConfirm}
        className={destructive
          ? "rounded-lg border border-[var(--red-text)]/30 px-3 py-2 text-xs text-[var(--red-text)] disabled:opacity-50"
          : "rounded-lg bg-[var(--terracotta)] px-3 py-2 text-xs text-white disabled:opacity-50"}>
        {busy ? "Saving…" : "Confirm"}
      </button>
      <button type="button" disabled={busy} onClick={review.cancel}
        className="rounded-lg border border-[var(--border-soft)] px-3 py-2 text-xs text-[var(--text-default)]">Cancel</button>
    </div>
  </div>;
}
