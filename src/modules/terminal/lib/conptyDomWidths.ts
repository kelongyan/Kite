import type { Terminal } from "@xterm/xterm";

// xterm can merge adjacent cells with identical spacing, including a combining
// accent next to a variation selector or joiner.
const formatCell = /[\u200b-\u200d\u2060\p{Variation_Selector}]/u;
const markRun = /^[\p{Mn}\u200b-\u200d\u2060]+$/u;

function fitMarks(row: HTMLElement, cols: number): void {
  // xterm sets the row's CSS width from its grid. Reading the inline style
  // also works before paint and does not force layout.
  const cellWidth = Number.parseFloat(row.style.width) / cols;
  for (const span of row.querySelectorAll<HTMLSpanElement>(
    ":scope > span[style*='letter-spacing']",
  )) {
    const spacing = Number.parseFloat(span.style.letterSpacing);
    const text = span.textContent;
    // A full cell of requested spacing means xterm measured zero ink advance.
    // Blink can drop this spacing entirely when shaping a run of format marks.
    if (
      Math.abs(spacing - cellWidth) < 0.001 &&
      formatCell.test(text) &&
      markRun.test(text)
    ) {
      span.style.width = `${Array.from(text).length * cellWidth}px`;
    }
  }
}

export function bindConptyDomWidths(term: Terminal, visibleDom: () => boolean) {
  const unicode = term.unicode;
  const enabled = () =>
    visibleDom() && unicode.activeVersion === "conpty-console";
  let rows: HTMLElement | null = null;

  // xterm 6 replaces row children on focus, selection and link hover too.
  // Those repaints bypass its public onRender event.
  const observer = new MutationObserver((changes) => {
    if (!enabled()) {
      observer.disconnect();
      rows = null;
      return;
    }
    const dirty = new Set<HTMLElement>();
    for (const { target, addedNodes } of changes) {
      if (
        addedNodes.length &&
        target.parentNode === rows &&
        target instanceof HTMLElement
      ) {
        dirty.add(target);
      }
    }
    for (const row of dirty) fitMarks(row, term.cols);
  });

  const render = term.onRender(() => {
    if (!enabled()) {
      if (rows) observer.disconnect();
      rows = null;
      return;
    }
    if (rows?.isConnected) return;
    observer.disconnect();
    rows = term.element?.querySelector<HTMLElement>(".xterm-rows") ?? null;
    if (!rows) return;
    for (const row of rows.querySelectorAll<HTMLElement>(":scope > div")) {
      fitMarks(row, term.cols);
    }
    observer.observe(rows, { childList: true, subtree: true });
  });
  return () => {
    render.dispose();
    observer.disconnect();
  };
}
