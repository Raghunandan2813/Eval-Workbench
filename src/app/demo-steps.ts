// The landing page's demo: one step per picture of the app. Each step says
// where to go and what to click. The pictures in public/demo and the marked
// areas in demo-shots.json come from `npm run demo:shots`, which opens
// these same pages on the local test stack; run it again after changing
// one of them. tests/demo.test.ts checks that the steps, the pictures and
// the marked areas still match.
export type DemoStep = {
  id: string;
  // The page in the picture, shown above it like a window's title.
  page: string;
  title: string;
  text: string;
  // What the picture shows, for screen readers.
  alt: string;
  // The pointer clicks here, rather than pointing at something to read.
  click?: boolean;
  // Only an account can do this step; the free try can't.
  account?: boolean;
};

export const demoSteps: DemoStep[] = [
  {
    id: "datasets",
    page: "Datasets",
    title: "Open Datasets",
    text: "Click New dataset to add your test questions.",
    alt: "The Datasets page, with the New dataset button marked.",
    click: true,
  },
  {
    id: "upload",
    page: "New dataset",
    title: "Choose your CSV file",
    text: "Name the dataset and choose a CSV with your questions, the correct answers and your app’s answers.",
    alt: "The New dataset form, with the file box marked.",
    click: true,
  },
  {
    id: "columns",
    page: "New dataset",
    title: "Check the columns",
    text: "Eval Workbench guesses what each column holds. Change any guess, then click Create dataset.",
    alt: "The columns of the chosen file, each with its guessed role.",
  },
  {
    id: "grade",
    page: "Dataset",
    title: "Grade the answers",
    text: "Choose the answer columns and a grader, then click Grade now. No model or API key is needed.",
    alt: "The new dataset's page, with the Grade now button marked.",
    click: true,
  },
  {
    id: "results",
    page: "Run",
    title: "See the pass rate",
    text: "Each run shows how many answers passed, above a table of every row.",
    alt: "A run's page, with its pass rate and number of correct answers marked.",
  },
  {
    id: "why",
    page: "Run",
    title: "See why an answer failed",
    text: "Click a question to see its correct answers, your app’s answer and the reason it failed.",
    alt: "A row's side panel, with the app's answer and the reason it failed marked.",
  },
  {
    id: "compare",
    page: "Compare",
    title: "Compare two versions",
    text: "Put two runs side by side to see which answers got better or worse.",
    alt: "Two runs compared, with the verdict on which one did better marked.",
  },
  {
    id: "chatbot",
    page: "New connection",
    title: "Connect your chatbot",
    text: "In Connections, add your chatbot’s address. Eval Workbench sends it each question and grades the replies.",
    alt: "The New connection form, with the chatbot's address marked.",
    click: true,
    account: true,
  },
  {
    id: "run",
    page: "New run",
    title: "Test your chatbot",
    text: "In New run, choose a dataset and your chatbot, then click Start run.",
    alt: "The New run form, with the chatbot chosen and marked.",
    click: true,
    account: true,
  },
  {
    id: "ci",
    page: "CI/CD",
    title: "Check every pull request",
    text: "Make an access token and add the workflow file to GitHub. Each pull request then tests your chatbot.",
    alt: "The CI/CD page, with the workflow file for GitHub Actions marked.",
    account: true,
  },
];

// The two sets of pictures: a wide screen and a phone, in CSS pixels.
// Pictures are stored at twice these sizes, or less, as WebP.
export const demoScreens = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 520 },
} as const;

// Where each picture is served from. Wide screens get 1280 or 1920 pixels
// wide, depending on the screen's sharpness; phones 780.
export const demoImage = (id: string, kind: "desktop" | "phone", w: number) =>
  `/demo/${id}-${kind}-${w}.webp`;
export const demoWidths = { desktop: [1280, 1920], phone: [780] } as const;
