"use client";

import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RotateCcw,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import shots from "./demo-shots.json";
import { demoImage, demoScreens, demoSteps, demoWidths } from "./demo-steps";

// The landing page's demo: pictures of the app that play by themselves like
// a short video. A ring marks where to look and a pointer what to click.
// It pauses under the mouse, while a key moves through its controls, off
// screen and in a hidden tab, and stays still until asked when the device
// asks for less motion. Back, Next, the dots and a swipe go through the
// steps by hand.

type Area = { ring: number[]; point: number[] };
const areas: Record<string, { desktop?: Area; phone?: Area }> = shots;

// The same width as the phone layout of the app, and as globals.css's.
const PHONE = "(max-width: 760px)";
const STILL = "(prefers-reduced-motion: reduce)";
function watchMotion(change: () => void) {
  const query = matchMedia(STILL);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}
const still = () => matchMedia(STILL).matches;
// The server can't know. It renders the demo as playing, and globals.css
// holds the progress bar still until the browser decides.
const onServer = () => false;

// Long enough to read the step's words and find the marked part.
const seconds = (title: string, text: string) =>
  Math.min(9, Math.max(5, 3 + (title.length + text.length) / 25));

const srcSet = (id: string, kind: "desktop" | "phone") =>
  demoWidths[kind].map((w) => `${demoImage(id, kind, w)} ${w}w`).join(", ");
// As wide as the window in globals.css, at most.
const SIZES = "(max-width: 760px) 420px, (max-width: 1130px) 100vw, 1066px";

const n = demoSteps.length;

export function Demo() {
  const reduce = useSyncExternalStore(watchMotion, still, onServer);
  const [step, setStep] = useState(0);
  // Pressing Play or Pause, or moving by hand, decides from then on.
  const [choice, setChoice] = useState<"play" | "pause" | null>(null);
  // The last step has played to its end.
  const [ended, setEnded] = useState(false);
  const [hover, setHover] = useState(false);
  const [keys, setKeys] = useState(false);
  const [seen, setSeen] = useState(true);
  // The pictures in the page: those shown so far and the next one.
  const [loaded, setLoaded] = useState<number[]>([0]);
  const root = useRef<HTMLElement>(null);
  const first = useRef<HTMLImageElement>(null);
  const dots = useRef<(HTMLButtonElement | null)[]>([]);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  const playing = choice ? choice === "play" : !reduce;
  const running = playing && !hover && !keys && seen;
  const current = demoSteps[step];
  const area = areas[current.id] ?? {};

  // At least 40% on the screen, in a tab that's showing.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let inView = true;
    const update = () => setSeen(inView && !document.hidden);
    const watch = new IntersectionObserver(
      ([entry]) => {
        inView = entry.intersectionRatio >= 0.4;
        update();
      },
      { threshold: [0, 0.4] },
    );
    watch.observe(el);
    document.addEventListener("visibilitychange", update);
    return () => {
      watch.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  // The second picture loads after the first, so it never slows the page.
  useEffect(() => {
    const img = first.current;
    if (!img) return;
    const next = () => setLoaded((list) => keep(list, [1]));
    if (img.complete) return next();
    img.addEventListener("load", next, { once: true });
    return () => img.removeEventListener("load", next);
  }, []);

  function go(to: number, byHand: boolean) {
    const next = (to + n) % n;
    setStep(next);
    setEnded(false);
    setLoaded((list) => keep(list, [next, (next + 1) % n]));
    if (byHand) setChoice("pause");
  }
  function finished() {
    if (step < n - 1) return go(step + 1, false);
    setChoice("pause");
    setEnded(true);
  }
  function toggle() {
    if (ended) {
      go(0, false);
      setChoice("play");
    } else setChoice(playing ? "pause" : "play");
  }
  // Arrow keys, Home and End move between the dots, as in any tab list.
  function onDots(e: KeyboardEvent) {
    const to =
      e.key === "ArrowRight"
        ? step + 1
        : e.key === "ArrowLeft"
          ? step - 1
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? n - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    const next = (to + n) % n;
    go(next, true);
    dots.current[next]?.focus();
  }

  const place = (prefix: string, a?: Area) =>
    a
      ? {
          [`--${prefix}x`]: a.ring[0] + "%",
          [`--${prefix}y`]: a.ring[1] + "%",
          [`--${prefix}w`]: a.ring[2] + "%",
          [`--${prefix}h`]: a.ring[3] + "%",
          [`--${prefix}px`]: a.point[0] + "%",
          [`--${prefix}py`]: a.point[1] + "%",
        }
      : {};
  const label = ended
    ? "Play the demo again"
    : playing
      ? "Pause the demo"
      : "Play the demo";

  return (
    <section
      ref={root}
      className="demo"
      aria-roledescription="carousel"
      aria-labelledby="demo-title"
      data-auto={choice ? undefined : ""}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHover(true)}
      onPointerLeave={() => setHover(false)}
      // Keyboard focus on a step control holds it; a click on Next leaves
      // focus on Next without holding it. Play itself never holds it, so
      // pressing it from the keyboard starts the demo.
      onFocus={(e) =>
        setKeys(
          e.target.matches(":focus-visible") && !("play" in e.target.dataset),
        )
      }
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setKeys(false);
      }}
    >
      <h2 id="demo-title">How it works</h2>
      <div
        id="demo-slide"
        className="demo-window"
        role="tabpanel"
        aria-roledescription="slide"
        aria-label={`${step + 1} of ${n}`}
      >
        <div className="demo-strip" aria-hidden="true">
          <span />
          <span />
          <span />
          <b>{current.page}</b>
        </div>
        <div
          className="demo-screen"
          data-click={current.click ? "" : undefined}
          data-marked={area.desktop && area.phone ? "" : undefined}
          style={
            {
              ...place("", area.desktop),
              ...place("m", area.phone),
            } as CSSProperties
          }
          onPointerDown={(e) => {
            if (e.pointerType !== "mouse")
              swipe.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerUp={(e) => {
            const start = swipe.current;
            swipe.current = null;
            if (!start) return;
            const dx = e.clientX - start.x;
            if (
              Math.abs(dx) > 40 &&
              Math.abs(dx) > 1.5 * Math.abs(e.clientY - start.y)
            )
              go(step + (dx < 0 ? 1 : -1), true);
          }}
          onPointerCancel={() => {
            swipe.current = null;
          }}
        >
          {demoSteps.map((s, i) =>
            loaded.includes(i) ? (
              <picture key={s.id} className={i === step ? "on" : undefined}>
                <source
                  media={PHONE}
                  srcSet={srcSet(s.id, "phone")}
                  sizes={SIZES}
                  width={demoScreens.phone.width}
                  height={demoScreens.phone.height}
                />
                <img
                  ref={i === 0 ? first : undefined}
                  src={demoImage(s.id, "desktop", demoWidths.desktop[0])}
                  srcSet={srcSet(s.id, "desktop")}
                  sizes={SIZES}
                  width={demoScreens.desktop.width}
                  height={demoScreens.desktop.height}
                  alt={i === step ? s.alt : ""}
                  decoding="async"
                  fetchPriority={i === 0 ? "high" : "low"}
                  draggable={false}
                />
              </picture>
            ) : null,
          )}
          <span className="demo-ring" aria-hidden="true" />
          <svg className="demo-pointer" viewBox="0 0 22 28" aria-hidden="true">
            <path d="M2 2v20.5l5.6-5.2 3.7 8.6 3.7-1.6-3.7-8.4H19z" />
          </svg>
          {current.click && running && (
            <span key={step} className="demo-tap" aria-hidden="true" />
          )}
        </div>
        <div className="demo-bar" aria-hidden="true">
          <span
            key={step}
            style={{
              animationDuration: seconds(current.title, current.text) + "s",
              animationPlayState: running ? "running" : "paused",
            }}
            onAnimationEnd={finished}
          />
        </div>
      </div>
      <div className="demo-foot">
        {/* Every caption takes the same place, so the page under the demo
            never moves when a longer one shows. */}
        <div className="demo-captions" aria-hidden="true">
          {demoSteps.map((s, i) => (
            <div key={s.id} className={i === step ? "on" : undefined}>
              <p className="demo-count">
                Step {i + 1} of {n}
                {s.account && (
                  <span className="demo-tag">Needs an account</span>
                )}
              </p>
              <h3>{s.title}</h3>
              <p>{s.text}</p>
            </div>
          ))}
        </div>
        <p className="sr-only" aria-live={running ? "off" : "polite"}>
          Step {step + 1} of {n}: {current.title}. {current.text}
          {current.account ? " Needs an account." : ""}
        </p>
        <div className="demo-controls">
          <button
            type="button"
            className="icon-button"
            data-play=""
            onClick={toggle}
            aria-label={label}
            title={label}
          >
            {ended ? <RotateCcw /> : playing ? <Pause /> : <Play />}
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => go(step - 1, true)}
            aria-label="Previous step"
            title="Previous step"
          >
            <ChevronLeft />
          </button>
          <div
            className="demo-dots"
            role="tablist"
            aria-label="Steps"
            onKeyDown={onDots}
          >
            {demoSteps.map((s, i) => (
              <button
                key={s.id}
                ref={(el) => {
                  dots.current[i] = el;
                }}
                type="button"
                role="tab"
                aria-selected={i === step}
                aria-controls="demo-slide"
                aria-label={`Step ${i + 1}: ${s.title}`}
                tabIndex={i === step ? 0 : -1}
                onClick={() => go(i, true)}
              />
            ))}
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => go(step + 1, true)}
            aria-label="Next step"
            title="Next step"
          >
            <ChevronRight />
          </button>
        </div>
      </div>
    </section>
  );
}

// The list with the new steps added, the same list if it has them all.
function keep(list: number[], add: number[]) {
  const missing = add.filter((i) => i < n && !list.includes(i));
  return missing.length ? [...list, ...missing] : list;
}
