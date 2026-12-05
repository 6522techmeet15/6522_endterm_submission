import { useLayoutEffect, type RefObject } from "react";

/** Sizes a textarea to its text up to `max` px and scrolls only past that. It measures again when the box's width or
 *  the web font changes, since both rewrap the text without changing it. */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, value: string, max: number) {
  useLayoutEffect(() => fit(ref.current, max), [ref, value, max]);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    let live = true;
    void document.fonts?.ready.then(() => live && fit(box, max));
    // Every browser has ResizeObserver; the test DOM does not.
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => fit(box, max));
    resized?.observe(box);
    return () => {
      live = false;
      resized?.disconnect();
    };
  }, [ref, max]);
}

function fit(box: HTMLTextAreaElement | null, max: number) {
  if (!box) return;
  box.style.height = "auto";
  const height = box.scrollHeight;
  box.style.height = `${Math.min(height, max)}px`;
  // Hidden while the text fits: a rounded scrollHeight can be a fraction short of the content, which would show a scrollbar.
  box.style.overflowY = height > max ? "auto" : "hidden";
}
