import { Circle, CircleCheck } from "lucide-react";
import { WorkspaceLink as Link } from "./navigation";
import { checkOutcome } from "@/lib/ci";

// What a passing check writes in GitHub, from the code that writes it.
const [verdict, ...details] = checkOutcome(
  {
    id: "r-example",
    label: "a1b2c3d",
    status: "completed",
    datasetId: "d-example",
    datasetName: "Quiz answers",
    total: 10,
    completed: 10,
    answered: 10,
    passed: 9,
    topError: null,
  },
  8000,
  null,
).lines;

export type CiProgress = { datasets: number; chatbots: number; tokens: number };

// The CI/CD page's help: how a check works, what it says and, for an
// account, what is still missing before the first check can run.
export function CiHelp({ have }: { have?: CiProgress }) {
  const needs: [string, number, string, string][] | undefined = have && [
    ["A dataset", have.datasets, "/datasets/new", "Upload one"],
    ["A chatbot connection", have.chatbots, "/connections/new", "Add one"],
    ["An access token", have.tokens, "#ci-tokens", "Make one"],
  ];
  return (
    <aside className="panel ci-help" aria-labelledby="ci-help-title">
      <h2 id="ci-help-title">How CI/CD works</h2>
      <ol className="ci-flow" role="list">
        <li>
          <b>You open a pull request.</b> GitHub runs the workflow file saved in
          your repository.
        </li>
        <li>
          <b>WorkBench tests your chatbot.</b> It sends every row of the dataset
          and grades each reply.
        </li>
        <li>
          <b>GitHub shows the result.</b> The check passes or fails, and says
          why.
        </li>
      </ol>
      <div>
        <h3>A passing check says</h3>
        <pre className="ci-example">
          <b>{verdict}</b>
          {"\n" + details.join("\n")}
        </pre>
      </div>
      <div>
        <h3>It fails when</h3>
        <ul>
          <li>the pass rate is below your minimum,</li>
          <li>an answer that passed in the earlier run you chose fails, or</li>
          <li>the run stops, for example when the chatbot rejects its key.</li>
        </ul>
      </div>
      {needs && (
        <div>
          <h3>Before your first check</h3>
          <ul className="ci-needs" role="list">
            {needs.map(([what, count, href, action]) => (
              <li key={what}>
                {count ? (
                  <CircleCheck className="ci-done" aria-hidden />
                ) : (
                  <Circle aria-hidden />
                )}
                <span>
                  <span className="sr-only">
                    {count ? "Done: " : "To do: "}
                  </span>
                  {what}
                </span>
                {!count &&
                  (href.startsWith("#") ? (
                    <a className="accent" href={href}>
                      {action}
                    </a>
                  ) : (
                    <Link className="accent" href={href}>
                      {action}
                    </Link>
                  ))}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Link className="accent" href="/guide#ci-cd">
        Read the step-by-step CI/CD guide
      </Link>
    </aside>
  );
}
