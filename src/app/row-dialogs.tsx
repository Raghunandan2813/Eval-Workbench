"use client";

import { useEffect } from "react";

// Opens the run page's row panels. Each question button names its panel
// in data-row, so the table and the panels stay server-rendered and the
// page needs this one listener. A modal dialog makes the page behind it
// inert: a click on the dimmed side closes the panel and reaches nothing
// else. Esc and the Close button close it natively.
export function RowDialogs() {
  useEffect(() => {
    // Close only for a click that both starts and ends outside the panel,
    // so selecting text inside it and letting go outside keeps it open.
    let outside = false;
    const isBackdrop = (target: EventTarget | null) =>
      target instanceof HTMLDialogElement &&
      target.classList.contains("row-panel");
    const down = (e: PointerEvent) => {
      outside = isBackdrop(e.target);
    };
    const click = (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return;
      const trigger = e.target.closest<HTMLElement>("[data-row]");
      if (trigger) {
        const panel = document.getElementById(trigger.dataset.row ?? "");
        if (panel instanceof HTMLDialogElement && !panel.open)
          panel.showModal();
      } else if (outside && isBackdrop(e.target)) {
        (e.target as HTMLDialogElement).close();
      }
      outside = false;
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("click", click);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("click", click);
    };
  }, []);
  return null;
}
