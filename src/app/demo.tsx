"use client";

import {
  BatteryFull,
  ChevronLeft,
  ChevronRight,
  Maximize,
  Monitor,
  Pause,
  Play,
  Signal,
  Smartphone,
  Wifi,
} from "lucide-react";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { FILE_LIMIT, GUEST_MAX_ROWS, MAX_CASES } from "@/lib/limits";
import data from "./demo-shots.json";
import {
  demoImage,
  demoPlan,
  demoRest,
  demoScreens,
  demoSteps,
  demoWidths,
  type Box,
  type DemoKind,
  type DemoShot,
  type Point,
} from "./demo-steps";
import { useDark } from "./theme";

// The landing page's demo: pictures of the app that play like a short
// screen recording. On each step a pointer moves, clicks, types and picks
// from lists, then the next page shows, and after the last step the first
// one again, so nobody has to click. It pauses while a key moves through
// its controls, off screen and in a hidden tab. Back, Next, the dots and a
// swipe show a step's end and stay there; Play, or the page's own link to
// the demo, plays it and goes on. A device that asks for less motion gets
// the first step's end, still, until then. The app is shown on an iPhone or,
// on a wide screen, on a desktop.

const shots = data as unknown as Record<string, DemoShot>;

// The same width as the phone layout of the app, and as globals.css's.
const PHONE = "(max-width: 760px)";
const STILL = "(prefers-reduced-motion: reduce)";
const watch = (query: string) => (change: () => void) => {
  const list = matchMedia(query);
  list.addEventListener("change", change);
  return () => list.removeEventListener("change", change);
};
const watchPhone = watch(PHONE);
const watchMotion = watch(STILL);
const isPhone = () => matchMedia(PHONE).matches;
const still = () => matchMedia(STILL).matches;
// The server can't know: it renders the demo playing on an iPhone.
const onServer = () => false;

const srcSet = (id: string, frame: number, kind: DemoKind, dark: boolean) =>
  demoWidths[kind]
    .map((w) => `${demoImage(id, frame, kind, w, dark)} ${w}w`)
    .join(", ");
// As wide as the window in globals.css, at most.
const SIZES = { phone: "300px", desktop: "(max-width: 1000px) 92vw, 62vw" };
const views = [
  ["phone", "iPhone", Smartphone],
  ["desktop", "Desktop", Monitor],
] as const;
const EASE = "cubic-bezier(0.45, 0, 0.2, 1)";
const spot = ([x, y]: Point) => `translate(${x}%, ${y}%)`;
const place = (b?: Box): CSSProperties | undefined =>
  b && {
    left: b[0] + "%",
    top: b[1] + "%",
    width: b[2] + "%",
    height: b[3] + "%",
  };

const n = demoSteps.length;

// The work in three steps, each with the first of the demo's screens that
// show it.
const parts = [
  {
    from: 0,
    title: "Upload your questions",
    text: `A CSV or JSON file with up to ${MAX_CASES.toLocaleString("en-US")} questions, ${FILE_LIMIT} at most. Without an account, a CSV with up to ${GUEST_MAX_ROWS}.`,
  },
  {
    from: 2,
    title: "See what’s wrong",
    text: "Every answer is marked Passed or Failed. Open one to see why it failed.",
  },
  {
    from: 4,
    title: "Fix it and test again",
    text: "Compare it with the last version, or let GitHub test every pull request.",
  },
];

export function Demo() {
  const reduce = useSyncExternalStore(watchMotion, still, onServer);
  const narrow = useSyncExternalStore(watchPhone, isPhone, onServer);
  const dark = useDark();
  const [view, setView] = useState<DemoKind>("phone");
  const kind = narrow ? "phone" : view;
  // Fills the page where the browser has no full screen, such as an iPhone.
  const [big, setBig] = useState(false);
  const [step, setStep] = useState(0);
  // Pressing Play or Pause, or moving by hand, decides from then on.
  const [choice, setChoice] = useState<"play" | "pause" | null>(null);
  const [keys, setKeys] = useState(false);
  const [seen, setSeen] = useState(true);
  // The steps in the page: those shown so far and the next one.
  const [loaded, setLoaded] = useState<number[]>([0]);
  const root = useRef<HTMLElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const first = useRef<HTMLImageElement>(null);
  const dots = useRef<(HTMLButtonElement | null)[]>([]);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  // The step's animations. Each step's pictures keep theirs until the step
  // comes again, so its last picture stays while it fades out.
  const anims = useRef<Animation[]>([]);
  const pictures = useRef(new Map<number, Animation[]>());
  // How far the step had played when the other screen was chosen.
  const moment = useRef<{ step: number; kind: DemoKind; part: number }>(null);

  const playing = choice ? choice === "play" : !reduce;
  const running = playing && !keys && seen;
  const current = demoSteps[step];
  const shot = shots[current.id];
  const part = parts.findLastIndex((p) => p.from <= step);
  // The pointer starts where the step before left it.
  const start = demoRest(shots[demoSteps[(step + n - 1) % n].id], kind);

  // At least 40% of the picture on the screen, in a tab that's showing.
  useEffect(() => {
    const el = screen.current;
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

  // A link to the demo plays it.
  useEffect(() => {
    const play = (e: MouseEvent) => {
      if ((e.target as Element).closest?.('a.btn[href="#tour"]'))
        setChoice("play");
    };
    document.addEventListener("click", play);
    return () => document.removeEventListener("click", play);
  }, []);

  // While it fills the page, nothing behind it can be reached, and Escape
  // closes it.
  useEffect(() => {
    if (!big) return;
    const behind = document.querySelectorAll(
      ".landing-top, .landing-footer, .landing > :not(#tour)",
    );
    const inert = (on: boolean) =>
      behind.forEach((el) => el.toggleAttribute("inert", on));
    const close = (e: { key: string }) => {
      if (e.key === "Escape") setBig(false);
    };
    inert(true);
    document.addEventListener("keydown", close);
    return () => {
      inert(false);
      document.removeEventListener("keydown", close);
    };
  }, [big]);

  // The second step loads after the first picture, so it never slows the
  // page.
  useEffect(() => {
    const img = first.current;
    if (!img) return;
    const next = () => setLoaded((list) => keep(list, [1]));
    if (img.complete) return next();
    img.addEventListener("load", next, { once: true });
    return () => img.removeEventListener("load", next);
  }, []);

  // The step as animations that all last as long as the progress bar, so
  // they pause, play and end together; the next step starts when the bar
  // is full. Made before the browser paints the step, so its first look is
  // never a still of the wrong moment.
  useLayoutEffect(() => {
    const box = screen.current;
    if (!box || !bar.current) return;
    const plan = demoPlan(shot, kind, start);
    const off = (t: number) => Math.min(1, Math.max(0, t / plan.ms));
    const timing = { duration: plan.ms, fill: "forwards" } as const;
    const list: Animation[] = [];
    const animate = (el: Element | null, frames: Keyframe[], to = list) => {
      if (el) to.push(el.animate(frames, timing));
    };
    const progress = bar.current.animate(
      [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      timing,
    );
    progress.onfinish = () => go(step + 1, false);
    list.push(progress);

    const last = plan.path[plan.path.length - 1].at;
    animate(box.querySelector(".demo-hand"), [
      ...plan.path.map(({ t, at }) => ({
        offset: off(t),
        opacity: 1,
        transform: spot(at),
        easing: EASE,
      })),
      { offset: 1, opacity: 1, transform: spot(last) },
    ]);
    // A click presses the pointer and sends a ring out from its tip.
    animate(box.querySelector(".demo-pointer"), [
      { offset: 0, transform: "scale(1)" },
      ...plan.presses.flatMap((t) => [
        { offset: off(t), transform: "scale(1)" },
        { offset: off(t + 70), transform: "scale(0.8)" },
        { offset: off(t + 150), transform: "scale(1)" },
      ]),
      { offset: 1, transform: "scale(1)" },
    ]);
    animate(box.querySelector(".demo-tap"), [
      { offset: 0, opacity: 0, transform: "scale(0.3)" },
      ...plan.presses.flatMap((t) => [
        { offset: off(t), opacity: 0, transform: "scale(0.3)" },
        { offset: off(t + 40), opacity: 0.9, transform: "scale(0.4)" },
        { offset: off(t + 450), opacity: 0, transform: "scale(1.5)" },
      ]),
      { offset: 1, opacity: 0, transform: "scale(1.5)" },
    ]);

    // Each later picture fades in after a click, shows at once after a
    // pick, or shows letter by letter in the box being typed into, with
    // the caret at the end of the words.
    pictures.current.get(step)?.forEach((a) => a.cancel());
    const shown: Animation[] = [];
    const scene = box.querySelector(`[data-step="${step}"]`);
    for (const s of plan.shows) {
      const el = scene?.querySelector(`[data-frame="${s.frame}"]`) ?? null;
      if (!s.text) {
        animate(
          el,
          [
            { offset: 0, opacity: 0 },
            { offset: off(s.t), opacity: 0 },
            { offset: off(s.t + s.ms), opacity: 1 },
            { offset: 1, opacity: 1 },
          ],
          shown,
        );
        continue;
      }
      const [x, y, w, h] = s.text;
      const typed = `steps(${s.chars ?? 1})`;
      const clip = (width: number) =>
        `inset(${y}% ${Math.max(0, 100 - x - width)}% ${Math.max(0, 100 - y - h)}% ${x}%)`;
      const whole = "inset(0% 0% 0% 0%)";
      const done = off(s.t + s.ms);
      animate(
        el,
        [
          { offset: 0, opacity: 1, clipPath: clip(0) },
          { offset: off(s.t), opacity: 1, clipPath: clip(0), easing: typed },
          { offset: done, opacity: 1, clipPath: clip(w) },
          { offset: done, opacity: 1, clipPath: whole },
          { offset: 1, opacity: 1, clipPath: whole },
        ],
        shown,
      );
      const gone = off(s.t + s.ms + 300);
      animate(box.querySelector(`[data-caret="${s.act}"]`), [
        { offset: 0, opacity: 0, left: x + "%" },
        { offset: off(s.t), opacity: 0, left: x + "%" },
        { offset: off(s.t), opacity: 1, left: x + "%", easing: typed },
        { offset: done, opacity: 1, left: x + w + "%" },
        { offset: gone, opacity: 1, left: x + w + "%" },
        { offset: gone, opacity: 0, left: x + w + "%" },
        { offset: 1, opacity: 0, left: x + w + "%" },
      ]);
    }
    pictures.current.set(step, shown);

    // Rings, focus and open lists, each while its act lasts; the list's
    // highlight follows the pointer to the picked option.
    for (const m of plan.marks) {
      const stays = m.to >= plan.ms;
      const frames: Keyframe[] = [
        { offset: 0, opacity: 0 },
        { offset: off(m.from), opacity: 0 },
        { offset: off(m.from + 150), opacity: 1 },
        ...(stays
          ? []
          : [
              { offset: off(m.to), opacity: 1 },
              { offset: off(m.to + 150), opacity: 0 },
            ]),
        { offset: 1, opacity: stays ? 1 : 0 },
      ];
      box
        .querySelectorAll(`[data-mark="${m.act}"]`)
        .forEach((el) => animate(el, frames));
      const { from = 0, to = 0 } = shot.acts[m.act];
      const row = (k: number) => `translateY(${k * 100}%)`;
      if (m.move)
        animate(box.querySelector(`[data-hover="${m.act}"]`), [
          { offset: 0, transform: row(from) },
          { offset: off(m.move[0]), transform: row(from), easing: EASE },
          { offset: off(m.move[1]), transform: row(to) },
          { offset: 1, transform: row(to) },
        ]);
    }

    const all = [...list, ...shown];
    anims.current = all;
    const was = moment.current;
    const kept =
      was?.step === step && was.kind !== kind ? was.part * plan.ms : null;
    moment.current = null;
    // Still until Play, or moved to by hand: the step's end, held. Paused
    // by Pause, it stays where it was.
    if ((!choice && reduce) || (!playing && kept === null))
      for (const a of all) {
        a.pause();
        a.currentTime = plan.ms;
      }
    else {
      if (kept !== null) for (const a of all) a.currentTime = kept;
      if (!running) for (const a of all) a.pause();
    }
    return () => {
      moment.current = {
        step,
        kind,
        part: Number(progress.currentTime ?? 0) / plan.ms,
      };
      for (const a of list) a.cancel();
    };
    // A new step, the other screen's pictures, or the device's motion
    // setting, which the server can't know, start a new timeline; the rest
    // it reads is the same for the step.
  }, [step, kind, reduce]);

  // Play from a held end plays the step again from its start.
  useEffect(() => {
    for (const a of anims.current) {
      if (running) a.play();
      else a.pause();
    }
  }, [running]);

  function go(to: number, byHand: boolean) {
    const next = (to + n) % n;
    setStep(next);
    setLoaded((list) => keep(list, [next, (next + 1) % n]));
    if (byHand) setChoice("pause");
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

  const label = playing ? "Pause the demo" : "Play the demo";

  return (
    <section
      ref={root}
      id="tour"
      className={big ? "demo big" : "demo"}
      data-view={kind}
      aria-roledescription="carousel"
      aria-labelledby="demo-title"
    >
      <div className="demo-side">
        <h2 id="demo-title">
          Watch it <em>in the app</em>
        </h2>
        <p>
          Follow one file from the upload to a check on GitHub. These are
          pictures of the real app, with test data.
        </p>
        <ol className="demo-parts">
          {parts.map(({ from, title, text }, i) => (
            <li key={from}>
              <button
                type="button"
                aria-current={i === part ? "step" : undefined}
                onClick={() => {
                  go(from, false);
                  setChoice(reduce ? "pause" : "play");
                }}
              >
                <span>{i + 1}</span>
                <b>{title}</b>
                {text}
              </button>
            </li>
          ))}
        </ol>
        {/* Keyboard focus on Back, Next or a dot holds the demo; a click on
            Next leaves focus on Next without holding it. Play itself never
            holds it, so pressing it from the keyboard starts the demo. */}
        <div
          className="demo-controls"
          onFocus={(e) =>
            setKeys(
              e.target.matches(":focus-visible") &&
                !("play" in e.target.dataset),
            )
          }
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setKeys(false);
          }}
        >
          <button
            type="button"
            className="icon-button"
            data-play=""
            onClick={() => setChoice(playing ? "pause" : "play")}
            aria-label={label}
            title={label}
          >
            {playing ? <Pause /> : <Play />}
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => go(step - 1, true)}
            aria-label="Previous screen"
            title="Previous screen"
          >
            <ChevronLeft />
          </button>
          <div
            className="demo-dots"
            role="tablist"
            aria-label="Screens"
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
                aria-label={`Screen ${i + 1}: ${s.title}`}
                tabIndex={i === step ? 0 : -1}
                onClick={() => go(i, true)}
              />
            ))}
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => go(step + 1, true)}
            aria-label="Next screen"
            title="Next screen"
          >
            <ChevronRight />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => {
              if (document.fullscreenElement) void document.exitFullscreen();
              else if (document.fullscreenEnabled)
                void root.current?.requestFullscreen();
              else setBig(!big);
            }}
            aria-label="Full screen"
            title="Full screen"
          >
            <Maximize />
          </button>
        </div>
      </div>
      <div className="demo-show">
        <div className="demo-views" role="group" aria-label="Show the app on">
          {views.map(([to, name, Icon]) => (
            <button
              key={to}
              type="button"
              aria-pressed={to === kind}
              onClick={() => {
                setView(to);
                setLoaded([step, (step + 1) % n]);
              }}
            >
              <Icon aria-hidden />
              {name}
            </button>
          ))}
        </div>
        <div
          id="demo-slide"
          className="demo-window"
          role="tabpanel"
          aria-roledescription="slide"
          aria-label={`${step + 1} of ${n}`}
        >
          <div className="demo-strip" aria-hidden="true">
            {kind === "phone" ? (
              <>
                <b>9:41</b>
                <Signal />
                <Wifi />
                <BatteryFull />
              </>
            ) : (
              <>
                <span />
                <span />
                <span />
                <b>{current.page}</b>
              </>
            )}
          </div>
          <div
            ref={screen}
            className="demo-screen"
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
                <div
                  key={s.id}
                  data-step={i}
                  className={i === step ? "demo-scene on" : "demo-scene"}
                >
                  {Array.from({ length: shots[s.id].frames }, (_, k) => (
                    <img
                      key={k + kind}
                      data-frame={k}
                      ref={i === 0 && k === 0 ? first : undefined}
                      src={demoImage(s.id, k, kind, demoWidths[kind][0], dark)}
                      srcSet={srcSet(s.id, k, kind, dark)}
                      sizes={SIZES[kind]}
                      width={demoScreens[kind].width}
                      height={demoScreens[kind].height}
                      alt={i === step && k === 0 ? s.alt : ""}
                      decoding="async"
                      loading="lazy"
                      draggable={false}
                    />
                  ))}
                </div>
              ) : null,
            )}
            {/* New for each step and screen, so no animation carries over. */}
            <div
              className="demo-marks"
              key={current.id + kind}
              aria-hidden="true"
            >
              {shot.acts.map((act, i) => {
                const at = act[kind];
                if (act.do === "point")
                  return (
                    <span
                      key={i}
                      className="demo-ring"
                      data-mark={i}
                      style={place(at.box)}
                    />
                  );
                if (act.do === "click") return null;
                return (
                  <Fragment key={i}>
                    <span
                      className="demo-focus"
                      data-mark={i}
                      style={place(at.box)}
                    />
                    {act.do === "type" ? (
                      <span
                        className="demo-caret"
                        data-caret={i}
                        style={{ ...place(at.text), width: undefined }}
                      />
                    ) : (
                      <span
                        className="demo-menu"
                        data-mark={i}
                        style={
                          {
                            ...place(at.menu),
                            "--rows": act.options?.length ?? 1,
                          } as CSSProperties
                        }
                      >
                        <b data-hover={i} />
                        {act.options?.map((option) => (
                          <span key={option}>{option}</span>
                        ))}
                      </span>
                    )}
                  </Fragment>
                );
              })}
            </div>
            <span
              className="demo-hand"
              aria-hidden="true"
              style={{ transform: spot(start) }}
            >
              <svg className="demo-pointer" viewBox="0 0 22 28">
                <path d="M2 2v20.5l5.6-5.2 3.7 8.6 3.7-1.6-3.7-8.4H19z" />
              </svg>
              <span className="demo-tap" />
            </span>
          </div>
        </div>
        <div className="demo-bar" aria-hidden="true">
          <span ref={bar} />
        </div>
        {/* Every caption takes the same place, so the page under the demo
            never moves when a longer one shows. */}
        <div className="demo-captions" aria-hidden="true">
          {demoSteps.map((s, i) => (
            <div key={s.id} className={i === step ? "on" : undefined}>
              <p className="demo-count">
                Screen {i + 1} of {n}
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
          Screen {step + 1} of {n}: {current.title}. {current.text}
          {current.account ? " Needs an account." : ""}
        </p>
      </div>
    </section>
  );
}

// The list with the new steps added, the same list if it has them all.
function keep(list: number[], add: number[]) {
  const missing = add.filter((i) => i < n && !list.includes(i));
  return missing.length ? [...list, ...missing] : list;
}
