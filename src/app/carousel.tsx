"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

// A row of cards wider than the page that scrolls sideways: a swipe on a
// touch screen, the arrow keys once it has focus, the two buttons on any
// screen. The browser does the scrolling and stops on a card. The page
// only watches the first and the last card to know when a button has
// nowhere to go, so nothing runs while the row sits still.
export function Carousel({
  head,
  label,
  back,
  forward,
  children,
}: {
  head: ReactNode;
  label: string;
  back: string;
  forward: string;
  // A <ul> of cards.
  children: ReactNode;
}) {
  const id = useId();
  const track = useRef<HTMLDivElement>(null);
  // Showing the first card, the last card. Both: the row fits, no buttons.
  const [edge, setEdge] = useState({ start: true, end: false });

  useEffect(() => {
    const el = track.current;
    const cards = el?.querySelectorAll(":scope > ul > li");
    if (!el || !cards?.length) return;
    const first = cards[0];
    const last = cards[cards.length - 1];
    const watch = new IntersectionObserver(
      (entries) =>
        setEdge((was) => {
          let { start, end } = was;
          for (const e of entries) {
            // Nearly all of it: a card can sit a fraction of a pixel out.
            const shown = e.isIntersecting && e.intersectionRatio >= 0.9;
            if (e.target === first) start = shown;
            if (e.target === last) end = shown;
          }
          return start === was.start && end === was.end ? was : { start, end };
        }),
      { root: el, threshold: [0.9, 1] },
    );
    watch.observe(first);
    watch.observe(last);
    return () => watch.disconnect();
  }, []);

  // One card, plus the gap, at a time; a whole jump for less motion.
  function move(by: 1 | -1) {
    const el = track.current;
    const card = el?.querySelector<HTMLElement>(":scope > ul > li");
    if (!el || !card?.parentElement) return;
    const gap = parseFloat(getComputedStyle(card.parentElement).columnGap);
    el.scrollBy({
      left: by * (card.offsetWidth + (gap || 0)),
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  }

  // aria-disabled, not disabled: a button that stops working while it has
  // focus keeps it.
  const button = (by: 1 | -1, name: string, blocked: boolean) => (
    <button
      type="button"
      className="icon-button"
      aria-label={name}
      title={name}
      aria-controls={id}
      aria-disabled={blocked || undefined}
      onClick={() => {
        if (!blocked) move(by);
      }}
    >
      {by < 0 ? <ChevronLeft /> : <ChevronRight />}
    </button>
  );

  return (
    <>
      <div className="carousel-head">
        {head}
        <div className="carousel-controls" hidden={edge.start && edge.end}>
          {button(-1, back, edge.start)}
          {button(1, forward, edge.end)}
        </div>
      </div>
      <div
        ref={track}
        id={id}
        className="carousel-track"
        role="region"
        aria-label={label}
        tabIndex={0}
      >
        {children}
      </div>
    </>
  );
}
