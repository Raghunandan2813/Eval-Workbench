import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Brand } from "../brand";
import { Theme } from "../theme";
import {
  aiModelNames,
  haiku,
  luna,
  opus,
  groupLimits,
  rowLimits,
  sol,
  typicalRowUsd,
} from "@/lib/ai-models";
import {
  codeFee,
  judgeModel,
  MAX_QUESTION,
  MAX_TRIES,
  tryLimits,
  typicalTry,
} from "@/lib/ai-test";
import {
  API_RPM,
  CHECK_INTERVAL,
  checkOutcome,
  MAX_TOKENS,
  workflowYaml,
} from "@/lib/ci";
import { MAX_COLUMN_NAME, MAX_COLUMNS, MAX_FILE_COLUMNS } from "@/lib/columns";
import { FILE_KINDS, MAX_FILES, MAX_PAGES, MAX_STORED_MB } from "@/lib/files";
import {
  CHATBOT_RPM,
  CHATBOT_TIMEOUT_SECONDS,
  defaultBody,
  MAX_ANSWER_CHARS,
  MAX_CHATBOT_RPM,
  MAX_CONNECTIONS,
  MAX_PRICE,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
} from "@/lib/connections";
import {
  decisionModel,
  instantGraders,
  MAX_LABEL_LENGTH,
  formatCost,
  verdict,
} from "@/lib/eval";
import {
  CASE_RANGE,
  FILE_LIMIT,
  GUEST_FILE_LIMIT,
  GUEST_HOURS,
  GUEST_MAX_ROWS,
  GUEST_RUNS,
  groupLimit,
  LARGE_GROUP_SIZE,
  QUESTIONS_PER_REQUEST,
} from "@/lib/limits";
import { promptProblem, rowSlots } from "@/lib/prompt";
import {
  MAX_LINES,
  MAX_PROMPT,
  MAX_TASKS,
  points,
  typicalAttemptUsd,
  typicalCheckUsd,
} from "@/lib/task";
import { rowReason } from "@/lib/why";

export const metadata: Metadata = {
  title: "Guide · Eval Workbench",
  description: "How to use every part of Eval Workbench, step by step.",
};

// A public page with no data, built once. Its limits and messages come
// from the code that applies them, so the guide can't drift from the app.
const sections = [
  ["start", "Start here"],
  ["quick-start", "Your first test in 5 minutes"],
  ["datasets", "Datasets"],
  ["graders", "How answers are graded"],
  ["grade-outputs", "Grade answers you already have"],
  ["model-runs", "Test a model with a prompt"],
  ["results", "Read the results"],
  ["compare", "Compare two runs"],
  ["test-against-ai", "Test against AI"],
  ["tasks", "Tasks"],
  ["connections", "Connect your chatbot"],
  ["chatbot-runs", "Test your chatbot"],
  ["ci-cd", "CI/CD: test every pull request"],
  ["api", "The API"],
  ["api-keys", "API keys"],
  ["free-try", "Free try"],
  ["limits", "Limits"],
  ["problems", "Common problems"],
] as const;
type Id = (typeof sections)[number][0];
const titles = Object.fromEntries(sections) as Record<Id, string>;

function Section({ id, children }: { id: Id; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={id + "-title"}>
      <h2 id={id + "-title"}>{titles[id]}</h2>
      {children}
    </section>
  );
}

// Long lines scroll inside the box, so it can be scrolled by keyboard.
const Code = ({ children }: { children: string }) => (
  <pre className="guide-code" tabIndex={0}>
    <code>{children}</code>
  </pre>
);

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="guide-table">
      <table>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, k) => (
                <td key={k}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const n = (x: number) => x.toLocaleString("en-US");
const tag = (name: string) => <code>{"{{" + name + "}}"}</code>;

// The examples below are what the app itself writes.
const report = (passed: number, label: string, broken: number) =>
  checkOutcome(
    {
      id: "r-example",
      label,
      status: "completed",
      datasetId: "d-quiz",
      datasetName: "Quiz answers",
      total: 10,
      completed: 10,
      answered: 10,
      passed,
      topError: null,
      baseline: {
        id: "r-v1",
        label: "v1",
        datasetId: "d-quiz",
        completed: true,
        changes: {
          Fixed: 1,
          Broken: broken,
          Unchanged: 9 - broken,
          Error: 0,
          lost: 0,
        },
      },
    },
    8000,
    "r-v1",
  ).lines.join("\n");
const workflowTop =
  workflowYaml({
    site: "https://your-workbench.example.com",
    dataset: "d-1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d",
    connection: "0b6f3c2e-8d41-4f7a-9b2c-6e5d4c3b2a19",
    minRate: "80",
    baseline: "",
    minutes: 20,
  })
    .split("\n")
    .slice(0, 19)
    .join("\n") + "\n          …";
const regression = verdict(
  { Fixed: 1, Broken: 3, Unchanged: 1, Error: 0 },
  "v1",
  "v2",
);
const failedReason = rowReason(
  { grader: "contains", model: "uploaded:output_v1", prompt: "{}" },
  "Failed",
  1,
);
const twoInputs = ["question", "context"];

export default function Guide() {
  const toc = (
    <ol>
      {sections.map(([id, title]) => (
        <li key={id}>
          <a href={"#" + id}>{title}</a>
        </li>
      ))}
    </ol>
  );
  return (
    <>
      <header className="topbar landing-bar">
        <Link href="/">
          <Brand />
        </Link>
        <span className="landing-actions">
          <Theme />
          <Link className="btn secondary" href="/">
            Open WorkBench
          </Link>
        </span>
      </header>
      <main className="guide">
        <nav className="guide-toc" aria-label="On this page">
          <p className="guide-toc-title">On this page</p>
          {toc}
        </nav>
        <article className="guide-body">
          <h1>Guide</h1>
          <p className="guide-lead">
            How to use every part of Eval Workbench, step by step, with examples
            you can copy. Start at the top if you’re new, or jump to a section.
          </p>
          <details className="guide-toc-phone">
            <summary>On this page</summary>
            <nav aria-label="On this page">{toc}</nav>
          </details>

          <Section id="start">
            <p>
              Eval Workbench checks your AI app’s answers against the answers
              you expect. You give it a list of questions with their correct
              answers, called a dataset. It gets an answer to every question,
              grades each one and shows which failed and why.
            </p>
            <h3>Three ways to test</h3>
            <Table
              head={["You have", "What to do", "What you need"]}
              rows={[
                [
                  "A file that already has your app’s answers",
                  <>
                    <a href="#grade-outputs">Grade them</a>. Results appear at
                    once.
                  </>,
                  "Nothing. The free try does this too.",
                ],
                [
                  "A prompt you want to try on a model",
                  <>
                    <a href="#model-runs">Start a model run</a> with GPT,
                    Claude, Gemini or GPT-OSS.
                  </>,
                  "An account and a key from the model’s company",
                ],
                [
                  "A chatbot with a web address",
                  <>
                    <a href="#connections">Connect it</a>, then{" "}
                    <a href="#chatbot-runs">start a chatbot run</a>.
                  </>,
                  "An account and the chatbot’s https address",
                ],
              ]}
            />
            <p>
              After that, <a href="#compare">compare two runs</a> to see what a
              change fixed or broke, and{" "}
              <a href="#ci-cd">let GitHub run the test</a> on every pull
              request.
            </p>
            <p>
              The sun or moon at the top changes how the pages look: light,
              dark, or the same as your device.
            </p>
            <h3>Words used in this guide</h3>
            <dl className="guide-terms">
              <dt>Dataset</dt>
              <dd>Your test cases: one row per question, with its answer.</dd>
              <dt>Run</dt>
              <dd>
                One pass over a dataset. Every row gets an answer and a pass or
                fail.
              </dd>
              <dt>Grader</dt>
              <dd>
                The rule that decides pass or fail, such as Exact match or
                Contains.
              </dd>
              <dt>Pass rate</dt>
              <dd>Passed rows out of all rows, as a percent.</dd>
              <dt>Connection</dt>
              <dd>Your chatbot’s address and how to send it a message.</dd>
              <dt>Version label</dt>
              <dd>
                A short name for a run, like v2, so you can tell runs apart.
              </dd>
            </dl>
          </Section>

          <Section id="quick-start">
            <p>
              No account or API key needed. You’ll grade two versions of an
              app’s answers and see which one is better.
            </p>
            <ol className="guide-steps">
              <li>
                Download the{" "}
                <a href="/sample-outputs.csv" download>
                  sample CSV with outputs
                </a>
                . It has 5 questions, their correct answers and two versions of
                an app’s answers: <code>output_v1</code> and{" "}
                <code>output_v2</code>.
              </li>
              <li>
                Choose the file. Without an account, use <b>Check a CSV</b> on
                the home page. With an account, open{" "}
                <b>Datasets → New dataset</b> and give it a name.
              </li>
              <li>
                Check the <b>Columns</b> box that appears: <code>question</code>{" "}
                and <code>context</code> are Input, <code>expected</code> and{" "}
                <code>expected_2</code> are Correct answer, and the two output
                columns are Output to grade. WorkBench guesses these from the
                names. Then click <b>Upload and continue</b>, or{" "}
                <b>Create dataset</b> with an account.
              </li>
              <li>
                On the dataset page, under <b>Grade uploaded outputs</b>, keep
                both output columns ticked, choose <b>Contains</b> and click{" "}
                <b>Grade now</b>.
              </li>
              <li>
                WorkBench grades both columns and opens Compare, with{" "}
                <code>output_v1</code> as A and <code>output_v2</code> as B.
                Version 2 fixed Jupiter but broke three answers, so it reports a
                regression.
              </li>
              <li>
                Open the <code>output_v1</code> run from <b>Runs</b>. 4 of 5
                rows pass: it said Saturn instead of Jupiter. Click that row to
                see why it failed.
              </li>
            </ol>
          </Section>

          <Section id="datasets">
            <p>
              A dataset is a CSV or JSON file of test cases, one per row:{" "}
              {CASE_RANGE} rows and up to {FILE_LIMIT}. Upload one in{" "}
              <b>Datasets → New dataset</b>.
            </p>
            <h3>The smallest file</h3>
            <Code>{`input,expected
What is the capital of France?,Paris
What is 2 + 2?,4
Which planet is the largest?,Jupiter`}</Code>
            <p>
              <code>input</code> is the question and <code>expected</code> is
              the correct answer.{" "}
              <a href="/sample-upload.csv" download>
                Download this file
              </a>
              .
            </p>
            <h3>What each column does</h3>
            <p>
              When you choose a file, WorkBench guesses a role for each column
              from its name. The <b>Columns</b> box shows the guesses, and you
              can change any of them before you upload.
            </p>
            <Table
              head={["Role", "What it holds", "Guessed from names like"]}
              rows={[
                [
                  "Input",
                  "The question, or any text the model or chatbot needs.",
                  <>
                    Any other name: <code>question</code>, <code>context</code>,{" "}
                    <code>ticket</code>
                  </>,
                ],
                [
                  "Correct answer",
                  "An answer that passes. Add more columns for more accepted answers.",
                  <>
                    <code>expected</code>, <code>expected_2</code>,{" "}
                    <code>answer</code>, <code>correct</code>, <code>gold</code>
                    , <code>label</code>, <code>target</code>,{" "}
                    <code>reference</code>
                  </>,
                ],
                [
                  "Output to grade",
                  "Your app’s answer, when you already have it.",
                  <>
                    <code>output</code>, <code>output_v2</code>,{" "}
                    <code>response</code>, <code>reply</code>,{" "}
                    <code>prediction</code>, <code>model_answer</code>
                  </>,
                ],
                [
                  "Ignore",
                  "Not used.",
                  <>
                    <code>#</code>, <code>latency_ms</code>,{" "}
                    <code>tokens_in</code>, <code>tokens_out</code>
                  </>,
                ],
              ]}
            />
            <h3>Several correct answers</h3>
            <Code>{`input,expected,expected_2
What is 2 + 2?,4,four
Who wrote Hamlet?,William Shakespeare,Shakespeare`}</Code>
            <p>
              A row passes when the answer matches any of its correct answers.
              Leave a cell empty when a row has fewer answers than others.
            </p>
            <h3>Several inputs</h3>
            <Code>{`question,context,expected
What is the refund window?,Refunds are accepted within 30 days.,30 days`}</Code>
            <p>
              Each input column gets its own placeholder for prompts, here{" "}
              {tag("question")} and {tag("context")}. {tag("input")} works for
              every dataset: it means the column named input, or else the first
              input column.
            </p>
            <h3>Answers you already have</h3>
            <Code>{`question,expected,output_v1,output_v2
What is the capital of France?,Paris,Paris,paris
Which planet is the largest?,Jupiter,Saturn,Jupiter`}</Code>
            <p>
              Each Output to grade column can be graded right away, with no
              model and no key. See{" "}
              <a href="#grade-outputs">Grade answers you already have</a>.
            </p>
            <h3>JSON files</h3>
            <Code>{`[
  { "input": "What is the capital of France?", "expected": "Paris" },
  { "input": "What is 2 + 2?", "expected": 4 }
]`}</Code>
            <p>
              A list of objects with <code>input</code> and, if you like,{" "}
              <code>expected</code>, which can be text, a number or true/false.
              JSON files have only these two fields. For more columns, use CSV.
            </p>
            <h3>Rules for CSV files</h3>
            <ul>
              <li>
                The first line holds the column names. Each must be unique.
              </li>
              <li>
                Every row needs text in its input. A cell holds up to 4,000
                characters.
              </li>
              <li>
                Put quotes around a cell that has a comma or a line break:{" "}
                <code>&quot;Hello, world&quot;</code>. Write a quote inside a
                cell as two quotes.
              </li>
              <li>
                Use up to {MAX_COLUMNS} columns and set the rest to Ignore. A
                file can have {MAX_FILE_COLUMNS} columns, with names up to{" "}
                {MAX_COLUMN_NAME} characters.
              </li>
              <li>
                A run’s <b>Export CSV</b> can be uploaded again. WorkBench skips
                its row numbers and the old run’s results.
              </li>
            </ul>
          </Section>

          <Section id="graders">
            <p>
              A grader decides whether an answer passes. Most graders compare
              the answer with the row’s correct answers, and the row passes when
              any of them matches.
            </p>
            <Table
              head={["Grader", "Passes when", "Example"]}
              rows={[
                [
                  instantGraders.exact,
                  "The answer is the same text. Capital letters and spaces at the ends don’t count.",
                  <>
                    Answer <code>Paris</code>: “paris” passes. “Paris.” and
                    “It’s Paris” fail.
                  </>,
                ],
                [
                  instantGraders.contains,
                  "The answer includes a correct answer anywhere. Capital letters don’t count.",
                  <>
                    Answer <code>Paris</code>: “The capital of France is Paris.”
                    passes. “Lyon” fails.
                  </>,
                ],
                [
                  instantGraders.json_valid,
                  "The answer is valid JSON. Correct answers aren’t used.",
                  <>
                    <code>{'{"city": "Paris"}'}</code> passes.{" "}
                    <code>city: Paris</code> fails.
                  </>,
                ],
                [
                  instantGraders.number,
                  "The last number in the answer is within the tolerance (±) of the number in a correct answer.",
                  <>
                    Answer <code>100</code>, tolerance 0.5: “It boils at 100.2
                    degrees” passes. “212 °F” fails.
                  </>,
                ],
                [
                  instantGraders.regex,
                  "The answer matches the pattern in a correct answer, anywhere, ignoring case.",
                  <>
                    Pattern <code>\b(30|thirty) days\b</code>: “You have 30
                    days” passes. “3 days” fails.
                  </>,
                ],
                [
                  instantGraders.fuzzy,
                  "The answer is at least as similar as the minimum you set, 50–100% (80% to start). Capital letters and extra spaces don’t count.",
                  <>
                    Answer <code>Shakespeare</code>: “Shakspeare” (91% similar)
                    passes. “Marlowe” fails.
                  </>,
                ],
              ]}
            />
            <ul>
              <li>
                <b>Number:</b> commas between thousands are ignored, so
                “1,234.5” reads 1234.5. Use a dot for decimals.
              </li>
              <li>
                <b>Regular expression:</b> supports{" "}
                <code>{". [ ] ( ) | * + ? {n,m} ^ $ \\d \\w \\s \\b"}</code>.
                Lookarounds and backreferences aren’t supported.
              </li>
              <li>
                <b>Contains</b> passes “14” for the answer “4”, because 14
                includes 4. For numbers, use Number within a tolerance or the
                pattern <code>\b4\b</code>.
              </li>
            </ul>
            <h3>Which graders each run can use</h3>
            <ul>
              <li>
                Grading answers you already have: all six. Results are instant.
              </li>
              <li>
                Model runs and chatbot runs: Exact match, Contains and Valid
                JSON. Chatbot runs start with Contains, because chatbots answer
                in full sentences.
              </li>
              <li>
                Gemini Decision 2: a Yes / No, a choice from a list, or a rubric
                score. See <a href="#decision">Gemini Decision 2</a>.
              </li>
            </ul>
            <h3>Which one to choose</h3>
            <Table
              head={["Your answers are", "Use"]}
              rows={[
                ["Short and fixed: a city, a label, yes or no", "Exact match"],
                ["Full sentences from a chatbot", "Contains"],
                ["Amounts and calculations", "Number within a tolerance"],
                [
                  "A fixed format, like an order number or a date",
                  "Regular expression",
                ],
                ["Names that may be misspelled", "Fuzzy match"],
                ["JSON for another program", "Valid JSON"],
                [
                  "Good or bad in a way no rule can check, like helpfulness",
                  "Rubric score with Gemini Decision 2",
                ],
              ]}
            />
          </Section>

          <Section id="grade-outputs">
            <p>
              If your app has already answered the questions, you only need
              WorkBench to grade the answers. Nothing is sent to a model.
            </p>
            <ol className="guide-steps">
              <li>
                Put your app’s answers in a column named <code>output</code>{" "}
                next to the questions and correct answers. For several versions,
                use <code>output_v1</code>, <code>output_v2</code> and so on.
              </li>
              <li>
                Upload the file in <b>Datasets → New dataset</b> and check that
                those columns say Output to grade.
              </li>
              <li>
                On the dataset page, under <b>Grade uploaded outputs</b>, tick
                the columns to grade, choose a grader and click <b>Grade now</b>
                .
              </li>
            </ol>
            <p>
              Each output column becomes its own run, so grading two columns
              uses two of today’s runs.
            </p>
            <p className="guide-tip">
              <b>Tip:</b> keep every version as its own column in one file. Runs
              of the same dataset can be compared; runs of two uploads can’t.
            </p>
          </Section>

          <Section id="model-runs">
            <p>
              WorkBench sends every row to a model with your prompt, then grades
              the answers. You need an account and a key for the model you
              choose. <a href="#api-keys">API keys</a> lists which key each
              model needs. Your workspace may already have a Groq or Gemini key.
              If not, add your own.
            </p>
            <ol className="guide-steps">
              <li>
                Open <b>Runs → New run</b> and choose the dataset.
              </li>
              <li>
                Choose a model, such as <b>Groq · GPT-OSS 20B</b>, and a key:
                your own (“My Groq key”) or the workspace’s.
              </li>
              <li>
                Optional: a version label such as{" "}
                <code>v2 · shorter prompt</code>. It’s shown instead of the run
                ID, which makes Compare easier to read.
              </li>
              <li>
                Write the prompt. Put {tag("input")} where the question goes.
              </li>
              <li>
                Choose a grader and an evaluation mode, then click{" "}
                <b>Start run</b>. You can leave the page; the run keeps going.
              </li>
            </ol>
            <h3>Prompt examples</h3>
            <Code>{`Answer with just the answer.
{{input}}`}</Code>
            <Code>{`Classify this ticket as Billing, Shipping or Account. Return only the label.
{{input}}`}</Code>
            <p>With several input columns, use their names:</p>
            <Code>{`Answer the question using only the context.
Context: {{context}}
Question: {{question}}`}</Code>
            <ul>
              <li>Use each placeholder once, and at least one of them.</li>
              <li>
                Only lowercase letters, numbers and underscores between double
                braces count as a placeholder. Other braces, like JSON in an
                example, stay plain text.
              </li>
              <li>
                A name that isn’t a column is refused with a message like “
                {promptProblem("{{city}}", twoInputs)}”
              </li>
            </ul>
            <h3>Evaluation modes</h3>
            <Table
              head={["Mode", "How it works", "Use it for"]}
              rows={[
                [
                  "Independent",
                  "One question per request.",
                  "Most tests. Rows can’t affect each other.",
                ],
                [
                  "Grouped",
                  `Up to ${QUESTIONS_PER_REQUEST} short questions per request.`,
                  "Short answers, labels and sums, with fewer requests.",
                ],
                [
                  "Large group",
                  `Up to ${n(LARGE_GROUP_SIZE)} questions per request (${n(groupLimit("large", decisionModel))} with Gemini Decision 2).`,
                  "Short, trusted inputs. A response can take minutes and may miss answers.",
                ],
              ]}
            />
            <p>
              Questions in the same request can influence each other. If your
              Groq plan allows only 8,000 tokens a minute, use Grouped rather
              than Large group. Chatbots always get one question at a time.
            </p>
            <h3>OpenAI and Claude models</h3>
            <ul>
              <li>
                They use your own key, and OpenAI or Anthropic charges your
                account. 100 short questions cost about{" "}
                {formatCost(100 * typicalRowUsd(luna))} on {luna.name} or{" "}
                {haiku.name}, {formatCost(100 * typicalRowUsd(sol))} on{" "}
                {sol.name} and {formatCost(100 * typicalRowUsd(opus))} on{" "}
                {opus.name}. Long or hard questions cost more.
              </li>
              <li>
                New run shows a rough cost before you start, and the run’s page
                shows the estimated cost of what it used.
              </li>
              <li>
                A run stops before it could pass your monthly limit.{" "}
                <a href="#test-against-ai">Test against AI</a> counts toward the
                same limit.
              </li>
              <li>
                These models think before they answer. A row on its own gets up
                to {n(rowLimits.maxTokens)} tokens and{" "}
                {rowLimits.timeoutMs / 60_000} minutes, and a group{" "}
                {n(groupLimits.maxTokens)} tokens and{" "}
                {groupLimits.timeoutMs / 60_000} minutes. Test very hard
                questions with Test against AI instead.
              </li>
            </ul>
            <h3>Run status</h3>
            <Table
              head={["Status", "Meaning"]}
              rows={[
                ["Queued", "Waiting for a worker to pick it up."],
                ["Running", "Answers are coming in."],
                ["Retrying", "A request failed and will be tried again."],
                ["Completed", "Every row has a result."],
                [
                  "Failed",
                  "The run stopped. The page shows the most common error.",
                ],
              ]}
            />
            <h3 id="decision">Gemini Decision 2</h3>
            <p>
              A model made for decisions. Instead of a grader, you choose a
              decision type and write a question template, with the same
              placeholders as a prompt. For open-ended answers or calculations,
              use Gemini 3.5 Flash-Lite instead.
            </p>
            <ul>
              <li>
                <b>Yes / No:</b> the expected column holds Yes or No. A Yes
                probability of 50% or more counts as Yes.
              </li>
              <li>
                <b>Multiple choice or classification:</b> list the choices one
                per line, like Billing, Shipping and Account. Every expected
                answer must be one of them.
              </li>
              <li>
                <b>Rubric score:</b> list 2–10 levels from lowest to highest and
                set the minimum passing score. Scores run from 0 to the top
                level and can have decimals. The minimum replaces the expected
                column, so put the question and the reply to judge in each
                input.
              </li>
            </ul>
            <Code>{`input
"Question: Can I return shoes after 40 days?
Reply: Yes, you can return them any time."`}</Code>
            <p>
              With the levels “Incorrect or unhelpful”, “Partially correct” and
              “Correct and helpful”, scores run from 0 to 2, and a minimum of
              1.5 passes only good replies. <b>Shared context</b> (optional) is
              text that applies to every row, like your returns policy.
            </p>
          </Section>

          <Section id="results">
            <p>Every run page starts with these numbers:</p>
            <Table
              head={["Number", "What it means"]}
              rows={[
                [
                  "Overall pass rate",
                  "Passed rows out of all rows. Request errors count as failures.",
                ],
                ["Correct answers", "Passed rows out of rows with an answer."],
                [
                  "Answer accuracy",
                  "The same as a percent: only answers that could be graded.",
                ],
                [
                  "Request errors",
                  "Rows whose request failed, so there was no answer to grade.",
                ],
                [
                  "Median and P95 latency",
                  "The typical time to answer, and the time 95% of answers beat.",
                ],
                ["Total tokens", "Tokens sent and received."],
                [
                  "Estimated cost",
                  "Only for chatbot runs whose connection has prices.",
                ],
              ]}
            />
            <p>
              Below them, every row shows Passed, Failed, Error (the request
              failed), Skipped (the run stopped first) or Pending. Click a row
              to open its details: the question, the answer, the correct answers
              and the reason, such as:
            </p>
            <p className="guide-quote">{failedReason}</p>
            <ul>
              <li>
                <b>Export CSV</b> downloads every row with its result, error,
                latency and tokens.
              </li>
              <li>
                The <b>Runs</b> page finds runs by text and status. On{" "}
                <b>Overview</b>, click a model in the latency chart to see only
                its runs.
              </li>
            </ul>
          </Section>

          <Section id="compare">
            <p>
              Compare shows what changed between two completed runs of the same
              dataset: run A (before) and run B (after). Open <b>Compare</b>, or
              click <b>Compare</b> on a run’s page.
            </p>
            <Table
              head={["Change", "Meaning"]}
              rows={[
                [
                  <span className="Fixed">Fixed</span>,
                  "Failed in A, passes in B.",
                ],
                [
                  <span className="Broken">Broken</span>,
                  "Passed in A, fails in B. This is a regression.",
                ],
                [
                  <span className="Unchanged">Unchanged</span>,
                  "The same result in both runs.",
                ],
                [
                  <span className="Error">Error</span>,
                  "A request error in either run, so it can’t be compared.",
                ],
              ]}
            />
            <p>
              The top of the page sums it up in plain words. For runs labeled v1
              and v2, where version 2 broke three answers and fixed one, it
              reads:
            </p>
            <p className="guide-quote">
              <b>{regression.title}.</b> {regression.text}
            </p>
            <p>
              The other verdicts are No regressions, No changes and Check the
              errors.
            </p>
          </Section>

          <Section id="test-against-ai">
            <p>
              Write a question from your own field with one exact answer, and
              see if the newest AI models can solve it. If they can’t, you’ve
              found something AI can’t do yet.
            </p>
            <ol>
              <li>
                Save an OpenAI key, an Anthropic key or both on the{" "}
                <b>API keys</b> page.
              </li>
              <li>
                Open <b>Test against AI</b>. Write the question with every
                detail needed to work it out, then its exact answer.
              </li>
              <li>
                Click <b>Test against AI</b>. {sol.name} tries first.{" "}
                {opus.name} costs more, so it only tries if {sol.name} doesn’t
                solve it.
              </li>
              <li>
                Wait for the result, or leave the page and come back. A model
                usually needs a minute or two, and{" "}
                {tryLimits.timeoutMs / 60_000} minutes at most.
              </li>
            </ol>
            <Table
              head={["Result", "Meaning"]}
              rows={[
                [
                  "Solved",
                  "A model’s answer is the same as yours. To make the question harder, click Edit as a new question.",
                ],
                [
                  "Stumped",
                  "The model gave a wrong answer. One try can be luck, so test it again before you rely on it.",
                ],
                [
                  "Needs your check",
                  "WorkBench couldn’t tell if the two answers mean the same. You decide.",
                ],
                [
                  "No result yet",
                  "No model gave an answer. The page says why, such as no credit left.",
                ],
              ]}
            />
            <ul>
              <li>
                The models being tested never see your answer. They only get
                your question.
              </li>
              <li>
                <b>AI may run code</b> is on to start. A model then gets a small
                computer without internet access, so a long calculation doesn’t
                stop it. Open its reply to see the code it ran. Turn this off to
                test thinking alone.
              </li>
              <li>
                Numbers and fractions are compared by exact value: 0.5, 1/2 and
                50% are the same. Formulas and words are compared by{" "}
                {judgeModel.name} if you have an Anthropic key, or by you.
              </li>
              <li>
                You have the last word. <b>Mark as right</b>,{" "}
                <b>Mark as wrong</b> and <b>It gave no answer</b> change a
                result. A model that gave no answer isn’t counted as stumped.
              </li>
              <li>
                OpenAI and Anthropic charge your own accounts, usually about{" "}
                {formatCost(typicalTry.openai)} for {sol.name} and{" "}
                {formatCost(typicalTry.anthropic)} for {opus.name}. OpenAI adds{" "}
                {formatCost(codeFee.openai)} when it runs code. The page shows
                what you’ve used this month and stops at your monthly limit,
                which your runs on these models share.
              </li>
            </ul>
          </Section>

          <Section id="tasks">
            <p>
              A task is a piece of real work from your own field, with your best
              answer and the rubric it is graded with. A free review shows what
              is missing and what nobody has proven yet. Then an AI grades your
              answer three times, and does the task itself. A few tries show
              what this model did, not how hard the task is for every AI.
            </p>
            <ol>
              <li>
                Open <b>Tasks</b>. Write the task with every fact a colleague
                would need, in up to {n(MAX_PROMPT)} characters.
              </li>
              <li>
                Add the files they would need as <b>input files</b>, if there
                are any, such as a spreadsheet or a lease.
              </li>
              <li>
                Write your golden answer: the one you would call perfect. Files
                that belong to it go under <b>golden files</b>.
              </li>
              <li>
                Write the rubric, one line for each thing to look for. Start a
                line with its points, from 1 to 10: + for something the answer
                must have, − for a mistake it must not make.
              </li>
              <li>
                Save it, then click <b>Review task</b> below the form. It’s free
                and no AI is asked.
              </li>
              <li>
                Click <b>Check my answer</b>. {sol.name} grades it three
                separate times, with a reason for every line.
              </li>
              <li>
                After full marks every time, click <b>Let AI try it</b>.{" "}
                {sol.name} gets only the task and its input files, and writes
                its own answer, which is graded with your rubric. If it gets
                full marks and you have an Anthropic key, {opus.name} tries too.
              </li>
            </ol>
            <Code>{`+5 Gives $4,446 as the total to pay.
+2 Names at least one assumption.
-3 Adds a fee that the task doesn't mention.`}</Code>
            <Table
              head={["Result", "Meaning"]}
              rows={[
                [
                  "Full marks 3 of 3 times",
                  "The AI gave your answer the same grade every time. That doesn’t prove the answer is right.",
                ],
                [
                  "Full marks 0, 1 or 2 of 3 times",
                  "Look at the lost lines. A line that is lost every time is usually missing from the answer. A line that is lost only sometimes can be read in two ways, so write it more exactly.",
                ],
                [
                  "Changed since its check",
                  "The grades are for an earlier text. Check it again when it’s ready.",
                ],
                [
                  "Not finished",
                  "A grading failed or was stopped. When you check again, only the missing ones run.",
                ],
                [
                  sol.name + " lost points in 1 of 1 tries",
                  "One observation, which can be luck. Let AI try again. If it loses points every time, that is repeatable for this model, and still says nothing about others.",
                ],
                [
                  sol.name + " got full marks in 1 of 1 tries",
                  "By your rubric, AI can already do this task. Make it harder and check it again.",
                ],
              ]}
            />
            <h3>What Review task finds</h3>
            <p>
              It keeps a copy of this version of the task that never changes, so
              a report always belongs to the text and files it is about. Every
              check says one of four things:
            </p>
            <Table
              head={["Result", "Meaning"]}
              rows={[
                ["Pass", "The check ran and found what it expected."],
                [
                  "Fail",
                  "The check ran and found a mistake. It says where, what it expected and what it found. Correct it, save the task and review it again.",
                ],
                [
                  "Needs review",
                  "The check ran, and only you can decide. If it’s fine, accept it with a reason. The result stays the same: accepted isn’t passed.",
                ],
                [
                  "Untested",
                  "Nobody knows yet, because WorkBench can’t check this or couldn’t open a file. You can’t accept it, and a task with gaps like this is never called ready.",
                ],
              ]}
            />
            <p>
              A <b>rule set</b> works the answer out again from your input files
              and compares your golden workbook with it. There is one so far,
              for a stock handoff between two counts. You choose it yourself,
              and say what each file is and which check proves which rubric
              line. It reads CSV, text, JSON, XML, Word and Excel files. It
              reads the formulas of a workbook, but doesn’t calculate them.
            </p>
            <p>
              WorkBench can’t look for private data, judge the wording, compare
              tasks or measure how hard one is yet. Those checks are listed as
              untested, so today no task is called ready.
            </p>
            <h3>Good to know</h3>
            <ul>
              <li>
                Saving is free, and an unfinished task only needs a title. Any
                change to the task, the answer, the rubric or a file needs a new
                check and a new try by AI.
              </li>
              <li>
                When AI does the task, it never sees your answer, a golden file
                or your rubric. It can run code in a small computer without
                internet access.
              </li>
              <li>
                AI can only answer with text for now. Let the rubric ask for
                what is in a file, such as “Gives $4,446 as the total”, and not
                for the file itself.
              </li>
              <li>
                A task can have up to {MAX_FILES} files, {FILE_LIMIT} together:{" "}
                {FILE_KINDS}. AI can read about {MAX_PAGES} PDF pages in one go.
                All tasks and their reviewed versions can take up{" "}
                {MAX_STORED_MB} MB. A file that stays the same counts once for
                the task, and once for all of its versions together.
              </li>
              <li>
                With {sol.name}, a check costs about{" "}
                {formatCost(typicalCheckUsd(sol))} and a try by AI about{" "}
                {formatCost(typicalAttemptUsd("openai"))}, which OpenAI charges
                to your own account. Files cost extra, because AI reads them
                each time. If you only have an Anthropic key, {opus.name} does
                both. They count toward the same monthly limit as Test against
                AI.
              </li>
            </ul>
          </Section>

          <Section id="connections">
            <p>
              A connection tells WorkBench where your chatbot is and how to send
              it a message. Add one in <b>Connections → New connection</b>. The
              chatbot must be online at a public address that starts with{" "}
              <code>https://</code>. WorkBench runs on the internet, so it can’t
              reach localhost, your computer or a private network.
            </p>
            <h3>OpenAI-compatible chat</h3>
            <p>
              For Groq, OpenAI and most chat APIs, and chatbots built to the
              same format.
            </p>
            <Table
              head={["Field", "What to enter"]}
              rows={[
                ["Name", "Any name, like Test bot."],
                [
                  "Address",
                  <>
                    The full chat address, like{" "}
                    <code>https://api.groq.com/openai/v1/chat/completions</code>
                  </>,
                ],
                [
                  "Key",
                  "Optional. Encrypted, and only ever sent to this address. If you change the address, enter the key again.",
                ],
                [
                  "Model",
                  <>
                    The model name, like <code>openai/gpt-oss-20b</code>
                  </>,
                ],
                [
                  "Instructions",
                  "Optional. Sent as the system message before every test message.",
                ],
                [
                  "Input and output price",
                  `Optional. Dollars per million tokens, from 0 to ${n(MAX_PRICE)}, from your provider’s price list. Runs then show an estimated cost.`,
                ],
              ]}
            />
            <p>For each row, WorkBench sends:</p>
            <Code>{`POST https://api.groq.com/openai/v1/chat/completions
Authorization: Bearer <your key>

{
  "model": "openai/gpt-oss-20b",
  "messages": [
    { "role": "system", "content": "You are the support assistant of a shoe shop. Answer in one short sentence." },
    { "role": "user", "content": "What is your return policy?" }
  ]
}`}</Code>
            <p>
              It reads the answer from <code>choices[0].message.content</code>{" "}
              and the token counts from <code>usage</code>.
            </p>
            <p className="guide-tip">
              <b>No chatbot yet?</b> Use the example above with your own Groq
              key. With those instructions it behaves like a small support bot.
              When your real chatbot is online, change the address.
            </p>
            <h3>Custom JSON</h3>
            <p>For any other chatbot that takes JSON.</p>
            <Table
              head={["Field", "What to enter"]}
              rows={[
                [
                  "Request body",
                  <>
                    The JSON to send, with {tag("message")} inside quotes where
                    the test message goes. It starts as{" "}
                    <code>{defaultBody}</code>.
                  </>,
                ],
                [
                  "Answer field",
                  <>
                    Where the answer is in the reply, like <code>reply</code>,{" "}
                    <code>data.answer</code> or{" "}
                    <code>choices[0].message.content</code>. Leave it empty if
                    the chatbot replies with plain text.
                  </>,
                ],
                [
                  "Key header",
                  <>
                    <code>Authorization</code> sends “Bearer” and the key. Any
                    other header, like <code>x-api-key</code>, sends the key
                    alone.
                  </>,
                ],
              ]}
            />
            <p>Say your chatbot takes this request and reply:</p>
            <Code>{`POST https://support-bot.example.com/chat
{"message": "Where is my order?", "channel": "web"}

{"data": {"answer": "Your order ships tomorrow."}}`}</Code>
            <p>
              Then set the request body to{" "}
              <code>{'{"message": "{{message}}", "channel": "web"}'}</code> and
              the answer field to <code>data.answer</code>.
            </p>
            <h3>Speed and waiting</h3>
            <ul>
              <li>
                <b>Messages per minute</b> (1–{n(MAX_CHATBOT_RPM)},{" "}
                {CHATBOT_RPM} to start): WorkBench never sends more than this,
                across all your runs. Keep it at or below your chatbot’s limit.
              </li>
              <li>
                <b>Timeout</b> ({MIN_TIMEOUT_SECONDS}–{MAX_TIMEOUT_SECONDS}{" "}
                seconds, {CHATBOT_TIMEOUT_SECONDS} to start): how long to wait
                for each reply.
              </li>
              <li>
                Replies over 1 MB fail. Answers longer than{" "}
                {n(MAX_ANSWER_CHARS)} characters are cut.
              </li>
              <li>Redirects aren’t followed, so use the final address.</li>
            </ul>
            <h3>Test it before a run</h3>
            <p>
              Open the connection and use <b>Test this connection</b>. Send a
              message like “Hello! What can you help me with?” and check the
              reply. Saving changes, except a new name or prices, stops
              unfinished runs that use the connection. Deleting it keeps
              finished runs.
            </p>
          </Section>

          <Section id="chatbot-runs">
            <ol className="guide-steps">
              <li>
                Open <b>Runs → New run</b> and choose the dataset.
              </li>
              <li>
                Under <b>Model or chatbot</b>, choose your chatbot, listed as{" "}
                <b>Chatbot · Test bot</b>.
              </li>
              <li>
                Check the <b>Message</b>: the text sent for each row. It starts
                as {tag("input")}, the row’s question. You can add words around
                it, like <code>Answer in one sentence: {"{{input}}"}</code>.
              </li>
              <li>
                Keep the grader on <b>Contains</b>, or pick another, and click{" "}
                <b>Start run</b>.
              </li>
            </ol>
            <p>With two input columns, the message starts as:</p>
            <Code>{rowSlots(twoInputs, twoInputs)}</Code>
            <p>
              Each row is one message, so the time depends on the connection’s
              messages per minute: 100 rows at 30 a minute take about 4 minutes.
              If the chatbot keeps failing, for example with a wrong key, the
              run stops early and says why. See{" "}
              <a href="#problems">Common problems</a>.
            </p>
          </Section>

          <Section id="ci-cd">
            <p>
              Test your chatbot on every pull request. GitHub starts a chatbot
              run, waits for the result, and passes or fails the check. You need
              a dataset, a chatbot connection and a GitHub repository where you
              can add secrets.
            </p>
            <ol className="guide-steps">
              <li>
                <b>Make a token.</b> On the <b>CI/CD</b> page, type a name like
                GitHub Actions and click <b>Make token</b>. Copy it now; it’s
                shown only once. An account can have {MAX_TOKENS} tokens, and
                deleting one stops it at once.
              </li>
              <li>
                <b>Add it to GitHub.</b> In your repository, open{" "}
                <b>
                  Settings → Secrets and variables → Actions → New repository
                  secret
                </b>
                . Name it <code>WORKBENCH_TOKEN</code> and paste the token.
              </li>
              <li>
                <b>Choose what to test.</b> Under <b>GitHub Actions</b>, choose
                the dataset, the chatbot, the lowest pass rate that passes (like
                80) and, if you like, an earlier run to compare with.
              </li>
              <li>
                <b>Add the workflow file.</b> Click <b>Copy file</b>, save it in
                your repository as <code>.github/workflows/workbench.yml</code>{" "}
                and push it.
              </li>
              <li>
                <b>Open a pull request.</b> The check “WorkBench evaluation”
                runs. You can also start it by hand:{" "}
                <b>Actions → WorkBench evaluation → Run workflow</b>.
              </li>
            </ol>
            <h3>When the check passes</h3>
            <ul>
              <li>The run completes.</li>
              <li>
                The pass rate is at least your minimum. Request errors count as
                failures, and the rate is rounded down, so 79.99% never shows as
                80%.
              </li>
              <li>
                If you chose an earlier run, no answer that passed in it fails
                or gets an error now.
              </li>
            </ul>
            <p>GitHub shows the reasons on the run’s summary page:</p>
            <Code>{report(9, "a1b2c3d", 0)}</Code>
            <Code>{report(7, "e4f5a6b", 2)}</Code>
            <p>
              The run’s version label is the first 7 characters of the commit,
              so you can find it on the Runs page.
            </p>
            <h3>The workflow file</h3>
            <Code>{workflowTop}</Code>
            <Table
              head={["Value", "What it is"]}
              rows={[
                ["WORKBENCH_URL", "The address of this site."],
                [
                  "WORKBENCH_TOKEN",
                  "Read from the GitHub secret. Never put the token in the file.",
                ],
                ["DATASET, CONNECTION", "The IDs of what you chose."],
                [
                  "MIN_PASS_RATE",
                  "The lowest pass rate that passes. Empty for no minimum.",
                ],
                [
                  "BASELINE",
                  "The earlier run to compare with. Empty for none.",
                ],
                ["LABEL", "The commit, used as the run’s version label."],
              ]}
            />
            <p>
              The rest of the file starts the run, then checks it every{" "}
              {CHECK_INTERVAL} seconds. GitHub stops the job after{" "}
              <code>timeout-minutes</code>, which is set from the number of rows
              and the chatbot’s messages per minute.
            </p>
            <p className="guide-tip">
              <b>Changing something?</b> Copy a new file from the CI/CD page. If
              you delete a dataset or upload it again, or make a connection
              again, its ID changes and the old file stops working.
            </p>
          </Section>

          <Section id="api">
            <p>
              For other CI systems and scripts. Send every request with{" "}
              <code>Authorization: Bearer &lt;token&gt;</code>, using a token
              from the CI/CD page. An account can make {API_RPM} requests a
              minute. Dataset, connection and run IDs are in the address of each
              page, and in the workflow file.
            </p>
            <h3>Start a chatbot run</h3>
            <Code>{`curl -X POST "$WORKBENCH_URL/api/v1/runs" \\
  -H "Authorization: Bearer $WORKBENCH_TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: build-1234" \\
  -d '{"dataset": "d-…", "connection": "…", "label": "v2"}'`}</Code>
            <ul>
              <li>
                <code>dataset</code> and <code>connection</code> are required.
              </li>
              <li>
                <code>label</code>: optional, up to {MAX_LABEL_LENGTH}{" "}
                characters.
              </li>
              <li>
                <code>prompt</code>: optional. The message for each row; it’s
                the row’s input unless you send one.
              </li>
              <li>
                <code>grader</code>: optional. <code>exact</code>,{" "}
                <code>contains</code> (the default) or <code>json_valid</code>.
              </li>
              <li>
                With an <code>Idempotency-Key</code>, sending the same request
                again returns the same run instead of starting another.
              </li>
            </ul>
            <p>
              It answers 201 with the run’s <code>id</code> and <code>url</code>
              .
            </p>
            <h3>Check a run</h3>
            <Code>{`curl "$WORKBENCH_URL/api/v1/runs/r-…/check?min_pass_rate=80&baseline=r-…" \\
  -H "Authorization: Bearer $WORKBENCH_TOKEN"`}</Code>
            <p>
              It answers 200 when the run passed, 202 while it’s still going and
              422 when it failed, with the reasons as text. Both settings are
              optional. <code>GET /api/v1/runs/r-…</code> returns the run’s
              status, counts and pass rate as JSON.
            </p>
          </Section>

          <Section id="api-keys">
            <p>
              Model runs need a key from the model’s provider. Chatbot runs
              don’t: they use the connection’s own key.
            </p>
            <Table
              head={["Key", "Used for"]}
              rows={[
                ["Groq", "GPT-OSS 20B and GPT-OSS 120B"],
                ["Gemini", "Gemini 3.5 Flash-Lite and Gemini Decision 2"],
                [
                  "OpenAI",
                  `${aiModelNames("openai")}, Test against AI and Tasks`,
                ],
                [
                  "Anthropic",
                  `${aiModelNames("anthropic")}, Test against AI and Tasks`,
                ],
              ]}
            />
            <ul>
              <li>
                A <b>workspace key</b> is set up by your administrator for
                everyone. OpenAI and Anthropic keys are only ever personal.
              </li>
              <li>
                A <b>personal key</b> is yours. Add it on the <b>API keys</b>{" "}
                page; the “Get a key” link there opens the provider’s site. It’s
                encrypted on the server and used only for your runs and tests.
                Your provider may charge you for it.
              </li>
              <li>
                Replacing or removing a key stops unfinished runs using it.
              </li>
              <li>
                The token for GitHub is something else. Make it on the CI/CD
                page.
              </li>
            </ul>
          </Section>

          <Section id="free-try">
            <ul>
              <li>
                No account needed. Upload a CSV that already has your app’s
                answers, in an Output to grade column, and grade it at once.
              </li>
              <li>
                Up to {GUEST_MAX_ROWS} rows and {GUEST_FILE_LIMIT}, one dataset,{" "}
                {GUEST_RUNS} gradings a day.
              </li>
              <li>
                The file and its results are deleted {GUEST_HOURS} hours after
                the upload. Sign in or create an account to keep them: they move
                into your account.
              </li>
              <li>Model runs, chatbots and CI/CD need an account.</li>
              <li>
                Each network gets a few free tries a day. If they’re used up,
                try again tomorrow or create an account.
              </li>
            </ul>
          </Section>

          <Section id="limits">
            <Table
              head={["What", "Limit"]}
              rows={[
                ["Rows in a dataset", CASE_RANGE],
                [
                  "File size",
                  `${FILE_LIMIT} (free try: ${GUEST_FILE_LIMIT} and ${GUEST_MAX_ROWS} rows)`,
                ],
                ["Text in one cell", "4,000 characters"],
                [
                  "Columns",
                  `${MAX_COLUMNS} in use, ${MAX_FILE_COLUMNS} in the file, names up to ${MAX_COLUMN_NAME} characters`,
                ],
                ["Prompt or message", "4,000 characters"],
                [
                  "Test against AI",
                  `Questions up to ${n(MAX_QUESTION)} characters, ${MAX_TRIES} tries per model`,
                ],
                [
                  "Tasks",
                  `${MAX_TASKS} per account, with up to ${n(MAX_PROMPT)} characters and ${MAX_LINES} rubric lines each`,
                ],
                ["Version label", `${MAX_LABEL_LENGTH} characters`],
                ["Chatbot connections", `${MAX_CONNECTIONS} per account`],
                [
                  "Messages per minute",
                  `1–${n(MAX_CHATBOT_RPM)} per connection`,
                ],
                [
                  "Reply timeout",
                  `${MIN_TIMEOUT_SECONDS}–${MAX_TIMEOUT_SECONDS} seconds`,
                ],
                [
                  "Chatbot reply",
                  `1 MB; answers are cut at ${n(MAX_ANSWER_CHARS)} characters`,
                ],
                ["Access tokens", `${MAX_TOKENS} per account`],
                ["API requests", `${API_RPM} a minute per account`],
                [
                  "Runs, uploads and rows a day",
                  "Shown at the top of the upload and run forms. They reset at midnight UTC.",
                ],
              ]}
            />
          </Section>

          <Section id="problems">
            <Table
              head={["You see", "What to do"]}
              rows={[
                [
                  "Use a public address. WorkBench runs online, so it can't reach this computer or a private network.",
                  "Put the chatbot online at an https address first. localhost and addresses like 192.168.1.20 can’t be reached.",
                ],
                [
                  "The chatbot rejected the key (HTTP 401). Check the key in Connections.",
                  "Open the connection, click Replace key and paste a key that works.",
                ],
                [
                  "Not found (HTTP 404). Check the chatbot address and model in Connections.",
                  "The address or the model name is wrong. For Groq, the address ends in /openai/v1/chat/completions.",
                ],
                [
                  "The chatbot's rate limit was reached (HTTP 429).",
                  "Lower Messages per minute in the connection, or check whether the chatbot’s daily limit is used up.",
                ],
                [
                  "The chatbot did not reply within 30 seconds.",
                  `Raise the connection’s timeout, up to ${MAX_TIMEOUT_SECONDS} seconds.`,
                ],
                [
                  promptProblem("Answer this.", []),
                  <>Add {tag("input")} where the question goes.</>,
                ],
                [
                  promptProblem("{{city}}", twoInputs),
                  "Use one of the placeholders listed, spelled the same way.",
                ],
                [
                  "Row 3 has no correct answer. Add one, or choose Valid JSON.",
                  "Fill in the correct answer for that row and upload again.",
                ],
                [
                  "Check the CSV columns and quotes.",
                  "A row has more or fewer cells than the header, or a quote isn’t closed. Save the file from a spreadsheet as CSV again.",
                ],
                [
                  "You have no runs left today.",
                  "Your allowance resets at midnight UTC.",
                ],
                [
                  "This run stopped because it could pass your $20 limit for this month.",
                  "The limit starts again on the 1st. Until then, use a cheaper model or fewer rows, or ask your administrator to raise it.",
                ],
                [
                  `${luna.name} reached its limit before finishing its answer.`,
                  "The question needs more thinking than a run allows. Try it in Test against AI.",
                ],
                [
                  "Could not start the run (HTTP 401) in GitHub",
                  "The token is wrong or deleted. Make a new one and update the WORKBENCH_TOKEN secret.",
                ],
                [
                  "Dataset not found or Connection not found in GitHub",
                  "Copy a new workflow file from the CI/CD page.",
                ],
                [
                  "WorkBench is busy (HTTP 503). Trying again.",
                  "Nothing. The check keeps trying on its own.",
                ],
              ]}
            />
          </Section>
          <footer className="guide-footer">
            <a href="#top">Back to the top</a>
            <Link href="/privacy">Privacy</Link>
          </footer>
        </article>
      </main>
    </>
  );
}
