import { useCallback, useState, type SyntheticEvent } from "react";

export type PassageSelection = { text: string; anchorId: string };
type SelectionBubble = PassageSelection & { x: number; y: number };

function passage(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>("[data-passage]");
}

export function useAddSelectionToChat(onAdd: (selection: PassageSelection) => void) {
  const [bubble, setBubble] = useState<SelectionBubble | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const clearSelectionBubble = useCallback(() => {
    setBubble(null);
    setNotice(null);
  }, []);

  const captureSelection = useCallback((event: SyntheticEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest("button, textarea")) {
      if (event.target.closest("textarea")) clearSelectionBubble();
      return;
    }
    clearSelectionBubble();
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    if (!selection || !text || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    const start = passage(range.startContainer);
    const anchorId = start?.dataset.passage;
    if (!start || !anchorId || selection.rangeCount !== 1 || start !== passage(range.endContainer) ||
        !event.currentTarget.contains(start)) {
      setNotice("Select text within one passage to add it to chat.");
      return;
    }
    if (text.length > 2000) {
      setNotice("Select up to 2,000 characters from one passage.");
      return;
    }
    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return;
    setBubble({
      text, anchorId,
      x: Math.min(window.innerWidth - 130, Math.max(12, rect.left + rect.width / 2 - 55)),
      y: Math.min(window.innerHeight - 56, Math.max(12, rect.top - 42)),
    });
  }, [clearSelectionBubble]);

  const bubbleElement = notice ? (
    <p role="status" className="fixed inset-x-6 bottom-6 z-[80] mx-auto max-w-md rounded-lg border border-[var(--desk-rule)] bg-[var(--bg-card)] p-3 text-sm text-[var(--text-default)] shadow-md">{notice}</p>
  ) : bubble ? (
    <button
      type="button"
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        onAdd({text: bubble.text, anchorId: bubble.anchorId});
        window.getSelection()?.removeAllRanges();
        clearSelectionBubble();
      }}
      className="desk-primary fixed z-[80] shadow-md"
      style={{ left: bubble.x, top: bubble.y }}
    >
      Add to chat
    </button>
  ) : null;

  return { captureSelection, clearSelectionBubble, bubbleElement };
}
