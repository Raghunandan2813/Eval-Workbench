// The landing page's demo: one step per page of the app, played like a
// short screen recording. Each step has one or more pictures of the page
// and the things done on it: the pointer moves, clicks, types into a box or
// picks from a list. The pictures in public/demo and the places in
// demo-shots.json come from `npm run demo:shots`, which does these same
// things on the local test stack; run it again after changing one of them.
// tests/demo.test.ts checks that the steps, the pictures and the places
// still match.
export type DemoStep = {
  id: string;
  // The page in the picture, shown above it like a window's title.
  page: string;
  title: string;
  text: string;
  // What the step shows, for screen readers.
  alt: string;
  // Only an account can do this step; the free try can't.
  account?: boolean;
};

export const demoSteps: DemoStep[] = [
  {
    id: "datasets",
    page: "Datasets",
    title: "Start in Datasets",
    text: "Click New dataset to add your test questions.",
    alt: "The Datasets page. The pointer clicks New dataset.",
    account: true,
  },
  {
    id: "upload",
    page: "New dataset",
    title: "Upload a CSV",
    text: "Name it and choose a CSV with your questions, the correct answers and your app’s answers. Each column’s role is guessed for you.",
    alt: "The New dataset form. A name is typed, a CSV file is chosen and its columns appear, then the pointer clicks Create dataset.",
    account: true,
  },
  {
    id: "grade",
    page: "Dataset",
    title: "Grade the answers",
    text: "Pick a grader, such as Contains, and click Grade now. No model or API key is needed.",
    alt: "The new dataset's page. Contains is picked from the list of graders, then the pointer clicks Grade now.",
  },
  {
    id: "results",
    page: "Run",
    title: "See why an answer failed",
    text: "A run marks every question Passed or Failed. Click one to see the correct answer, your app’s answer and why it failed.",
    alt: "A run's page. A failed question is clicked, and its side panel says why it failed.",
  },
  {
    id: "compare",
    page: "Compare",
    title: "Compare two versions",
    text: "Put two runs side by side to see which answers got better or worse.",
    alt: "Two runs compared, with the verdict on which one did better.",
  },
  {
    id: "chatbot",
    page: "New connection",
    title: "Connect your chatbot",
    text: "In Connections, type your chatbot’s name and address. Eval Workbench sends it each question and grades the replies.",
    alt: "The New connection form. A name and the chatbot's address are typed.",
    account: true,
  },
  {
    id: "run",
    page: "New run",
    title: "Test your chatbot",
    text: "In New run, pick your chatbot instead of a model and start the run.",
    alt: "The New run form. The chatbot is picked from the list of models.",
    account: true,
  },
  {
    id: "ci",
    page: "CI/CD",
    title: "Check every pull request",
    text: "Make an access token and copy the workflow file into GitHub. Each pull request then tests your chatbot.",
    alt: "The CI/CD page. The pointer clicks Copy file under the workflow for GitHub Actions.",
    account: true,
  },
];

// The two sets of pictures: a wide screen and a phone, in CSS pixels.
// Pictures are stored at twice these sizes, or less, as WebP.
export const demoScreens = {
  desktop: { width: 1024, height: 640 },
  phone: { width: 390, height: 740 },
} as const;
export type DemoKind = keyof typeof demoScreens;

// Where each picture is served from: a step's pictures are numbered from 0.
// Wide screens get 1024 or 1600 pixels wide, depending on the screen's
// sharpness; phones 780. Each is there by day and at night.
export const demoImage = (
  id: string,
  frame: number,
  kind: DemoKind,
  w: number,
  dark = false,
) => `/demo/${id}-${frame}-${kind}-${w}${dark ? "-dark" : ""}.webp`;
export const demoWidths = { desktop: [1024, 1600], phone: [780] } as const;

// Places on a picture, in percent of its width and height.
export type Point = [number, number];
export type Box = [number, number, number, number];
export type Place = {
  // Where the pointer goes.
  at: Point;
  // What it clicks, types into, picks from or points at.
  box: Box;
  // Typing: the typed words' place in the box.
  text?: Box;
  // Picking: the open list, and the option the pointer picks.
  menu?: Box;
  pick?: Point;
};
export type DemoAct = {
  do: "point" | "click" | "type" | "pick";
  // The picture that shows next: after a click or a pick, or as it's typed.
  frame?: number;
  chars?: number;
  // Picking: the list's options, the one chosen before and the one picked.
  options?: string[];
  from?: number;
  to?: number;
  desktop: Place;
  phone: Place;
};
export type DemoShot = { frames: number; acts: DemoAct[] };

// How long each part of a step takes, in milliseconds, close to how fast a
// person does it, so the whole demo lasts about half a minute.
const PAUSE = 400;
const PRESS = 150;
const FADE = 250;
const LOOK = 1100;
const CHAR = 55;
const TYPING = 1300;
const OPEN = 300;
const AFTER = 350;
const HOLD = 1300;
const LEAVE = 450;
const SHORTEST = 2800;
const glide = (a: Point, b: Point) =>
  Math.round(300 + Math.min(450, Math.hypot(b[0] - a[0], b[1] - a[1]) * 7));

export type DemoPlan = {
  ms: number;
  // The pointer's stops, in time order; it moves between them.
  path: { t: number; at: Point }[];
  presses: number[];
  // Each picture after the first: when it shows and how long it takes.
  shows: {
    act: number;
    frame: number;
    t: number;
    ms: number;
    text?: Box;
    chars?: number;
  }[];
  // When each act's ring, focus or open list shows. A pick's highlight
  // moves to the picked option between `move` times.
  marks: { act: number; from: number; to: number; move?: [number, number] }[];
};

// One step's timeline on one screen, starting from where the pointer was.
// The player turns it into animations that all last `ms`, so they pause,
// play and end together with the progress bar.
export function demoPlan(shot: DemoShot, kind: DemoKind, start: Point) {
  const build = (wait: number): DemoPlan => {
    let t = wait;
    let at = start;
    const plan: DemoPlan = {
      ms: 0,
      path: [{ t: 0, at }],
      presses: [],
      shows: [],
      marks: [],
    };
    const go = (to: Point) => {
      const from = t;
      plan.path.push({ t, at });
      t += glide(at, to);
      plan.path.push({ t, at: to });
      at = to;
      return [from, t] as [number, number];
    };
    const press = () => {
      plan.presses.push(t);
      t += PRESS;
    };
    shot.acts.forEach((act, i) => {
      const place = act[kind];
      go(place.at);
      const from = t;
      if (act.do === "point") {
        t += LOOK;
        // The last thing pointed at stays marked to the end.
        plan.marks.push({
          act: i,
          from,
          to: i === shot.acts.length - 1 ? -1 : t,
        });
        return;
      }
      press();
      if (act.do === "type") {
        const ms = Math.min(TYPING, (act.chars ?? 1) * CHAR);
        plan.shows.push({
          act: i,
          frame: act.frame!,
          t,
          ms,
          text: place.text,
          chars: act.chars,
        });
        t += ms + AFTER;
        plan.marks.push({ act: i, from, to: t });
      } else if (act.do === "pick") {
        t += OPEN;
        const move = go(place.pick!);
        t += 150;
        press();
        plan.marks.push({ act: i, from, to: t, move });
        plan.shows.push({ act: i, frame: act.frame!, t, ms: 1 });
        t += AFTER;
      } else if (act.frame !== undefined) {
        plan.shows.push({ act: i, frame: act.frame, t, ms: FADE });
        t += FADE + AFTER;
      }
    });
    // After a last click that opens another page, the next step soon shows
    // that page; otherwise there's time to see what happened.
    const last = shot.acts.at(-1);
    plan.ms =
      t + (last?.do === "click" && last.frame === undefined ? LEAVE : HOLD);
    for (const m of plan.marks) if (m.to < 0) m.to = plan.ms;
    return plan;
  };
  const plan = build(PAUSE);
  // A short step waits longer before the pointer moves, so its words can be
  // read first.
  return plan.ms < SHORTEST ? build(PAUSE + SHORTEST - plan.ms) : plan;
}

// Where the pointer rests at the end of a step.
export function demoRest(shot: DemoShot, kind: DemoKind): Point {
  const last = shot.acts.at(-1);
  if (!last) return [50, 50];
  return (last.do === "pick" ? last[kind].pick : undefined) ?? last[kind].at;
}
