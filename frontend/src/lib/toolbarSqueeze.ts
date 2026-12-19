import { useLayoutEffect, type RefObject } from "react";

// The chart toolbar is one row that never wraps. When its controls do not fit,
// it folds them in steps instead (see the [data-sq*] rules in App.css):
//   1: the Study menu trigger drops its word
//   2: the panel toggles fold into the Panels menu
//   3: the timeframe quick-bar shows only the active timeframe (last, since
//      the timeframes are the most used control)
// The steps used to be fixed @container widths, but the toolbar's content
// changes a lot (signed in or not, broker, demo), so one set of widths was
// either too early for a short bar or too late for a long one. Here we measure
// instead: start unfolded and add steps until the last control fits.

export const SQUEEZE_STEPS = 3;

/** Right edge of the last visible direct child, relative to the toolbar's content box. */
function overflows(bar: HTMLElement): boolean {
  const kids = Array.from(bar.children) as HTMLElement[];
  let lastRight = -Infinity;
  for (const k of kids) {
    const r = k.getBoundingClientRect();
    if (r.width > 0 && r.right > lastRight) lastRight = r.right;
  }
  if (lastRight === -Infinity) return false;
  const box = bar.getBoundingClientRect();
  const padRight = parseFloat(getComputedStyle(bar).paddingRight) || 0;
  // 0.5px slack for sub-pixel rounding.
  return lastRight > box.right - padRight + 0.5;
}

export function applySqueeze(bar: HTMLElement): number {
  for (let i = 1; i <= SQUEEZE_STEPS; i++) bar.removeAttribute(`data-sq${i}`);
  let level = 0;
  while (level < SQUEEZE_STEPS && overflows(bar)) {
    level++;
    bar.setAttribute(`data-sq${level}`, "");
  }
  return level;
}

/** Keep the toolbar folded just enough to fit: on resize and on content changes. */
export function useToolbarSqueeze(ref: RefObject<HTMLElement | null>) {
  // Every render may add or remove controls, so re-check after each one.
  useLayoutEffect(() => {
    if (ref.current) applySqueeze(ref.current);
  });
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    // Only the bar itself is size-observed: its width comes from the layout
    // around it, not from its content, so folding inside the callback cannot
    // feed back into another resize notification.
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => applySqueeze(bar)) : null;
    ro?.observe(bar);
    // Controls inside child components can appear or change text without this
    // component rendering (a broker loads, a label changes).
    const mo = typeof MutationObserver === "function" ? new MutationObserver(() => applySqueeze(bar)) : null;
    mo?.observe(bar, { childList: true, subtree: true, characterData: true });
    // Web fonts finishing late change every label's width.
    let alive = true;
    document.fonts?.ready.then(() => { if (alive) applySqueeze(bar); });
    return () => {
      alive = false;
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [ref]);
}
