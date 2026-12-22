// The overview's summary tiles and its two charts. Plain HTML and CSS with
// no browser code: each bar is a link, its tooltip shows on hover or
// keyboard focus, and a table with the same numbers is one click away.
import { WorkspaceLink as Link } from "./navigation";

const fmt = (n: number) => n.toLocaleString("en-US");
const ms = (n: number) => fmt(n) + " ms";

export type Tile = { label: string; value: string; note: string };
export function Tiles({ items }: { items: Tile[] }) {
  return (
    <div className="stat-tiles">
      {items.map((t) => (
        <div key={t.label} className="stat-tile">
          <small>{t.label}</small>
          <b>{t.value}</b>
          <small>{t.note}</small>
        </div>
      ))}
    </div>
  );
}

// A table with the chart's numbers, for screen readers and for anyone who
// wants exact values. Opening it hides the chart.
function ChartTable({
  labels,
  rows,
}: {
  labels: string[];
  rows: { key: string; cells: string[] }[];
}) {
  return (
    <details className="chart-table">
      <summary className="btn secondary">
        <span className="when-closed">Show table</span>
        <span className="when-open">Show chart</span>
      </summary>
      <div className="chart-table-scroll">
        <table>
          <thead>
            <tr>
              {labels.map((l) => (
                <th key={l} scope="col">
                  {l}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                {r.cells.map((c, i) => (
                  <td key={i}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export type ChartRun = {
  id: string;
  // The run's name, and the shorter one under its bar.
  name: string;
  short: string;
  rate: number;
  passed: number;
  completed: number;
  dataset: string;
  model: string;
};
// Bars go up to this many pixels at 100%.
const BAR_MAX = 180;
// runs: oldest first.
export function PassRateChart({ runs }: { runs: ChartRun[] }) {
  const lowest = Math.min(...runs.map((r) => r.rate));
  return (
    <section className="panel chart chart-pass" aria-labelledby="pass-title">
      <div className="chart-head">
        <h2 id="pass-title">Pass rate by run</h2>
        <p>
          {runs.length
            ? `Last ${runs.length === 1 ? "finished run" : runs.length + " finished runs"}, oldest on the left · Click a bar to open the run`
            : "Finished runs appear here, oldest on the left"}
        </p>
      </div>
      {runs.length ? (
        <>
          <ChartTable
            labels={["Run", "Pass rate", "Rows passed", "Model"]}
            rows={[...runs].reverse().map((r) => ({
              key: r.id,
              cells: [
                r.name,
                r.rate + "%",
                fmt(r.passed) + " of " + fmt(r.completed),
                r.model,
              ],
            }))}
          />
          <div className="plot-scroll">
            <div className="plot">
              <div className="plot-y" aria-hidden>
                {[100, 75, 50, 25, 0].map((v) => (
                  <span key={v}>{v}%</span>
                ))}
              </div>
              <div className="plot-main">
                <div className="plot-area">
                  {runs.map((r, i) => (
                    <Link
                      key={r.id}
                      href={"/runs/" + r.id}
                      // The tooltip opens away from the nearer edge.
                      className={
                        i < runs.length / 2 ? "plot-bar" : "plot-bar tip-left"
                      }
                      aria-label={`Open ${r.name}: ${r.rate}% passed, ${fmt(r.passed)} of ${fmt(r.completed)} rows, ${r.dataset}, ${r.model}`}
                    >
                      {/* Only the newest run and the lowest carry a
                          number. The axis and the tooltip give the rest. */}
                      <span className="plot-cap" aria-hidden>
                        {i === runs.length - 1 || r.rate === lowest
                          ? r.rate + "%"
                          : ""}
                      </span>
                      <span
                        className="plot-fill"
                        style={{ height: (r.rate * BAR_MAX) / 100 + "px" }}
                      />
                      <span className="chart-tip" aria-hidden>
                        <b>{r.rate}% passed</b>
                        <span>
                          {r.name} · {fmt(r.passed)} of {fmt(r.completed)} rows
                        </span>
                        <span className="muted">
                          {r.dataset} · {r.model}
                        </span>
                      </span>
                    </Link>
                  ))}
                </div>
                <div className="plot-x" aria-hidden>
                  {runs.map((r) => (
                    <span key={r.id} title={r.name}>
                      {r.short}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
        <p className="chart-empty">
          No finished runs yet. Start a run to see its pass rate here.
        </p>
      )}
    </section>
  );
}

export type ModelLatency = {
  key: string;
  model: string;
  href: string;
  // The average of the runs' medians, and the lowest and highest median.
  median: number;
  low: number;
  high: number;
  runs: number;
};
// rows: slowest first.
export function LatencyChart({ rows }: { rows: ModelLatency[] }) {
  const slowest = Math.max(1, ...rows.map((r) => r.median));
  const count = (n: number) => (n === 1 ? "1 run" : n + " runs");
  return (
    <section
      className="panel chart chart-latency"
      aria-labelledby="latency-title"
    >
      <div className="chart-head">
        <h2 id="latency-title">Median latency by model</h2>
        <p>Average of each run’s median, same runs · Shorter is faster</p>
      </div>
      {rows.length ? (
        <>
          <ChartTable
            labels={["Model", "Median latency", "Runs"]}
            rows={rows.map((r) => ({
              key: r.key,
              cells: [r.model, ms(r.median), String(r.runs)],
            }))}
          />
          <ul className="hbars">
            {rows.map((r) => (
              <li key={r.key}>
                <Link
                  href={r.href}
                  className="hbar"
                  aria-label={`${r.model}: ${ms(r.median)} median latency over ${count(r.runs)}. Show this model’s runs.`}
                >
                  <span className="hbar-name">{r.model}</span>
                  <span className="hbar-track" aria-hidden>
                    <span
                      className="hbar-fill"
                      style={{
                        width: `calc((100% - 76px) * ${(r.median / slowest).toFixed(4)})`,
                      }}
                    />
                    <b>{ms(r.median)}</b>
                  </span>
                  <span className="chart-tip" aria-hidden>
                    <b>{ms(r.median)}</b>
                    <span>
                      {count(r.runs)}
                      {r.runs > 1 && ` · from ${ms(r.low)} to ${ms(r.high)}`}
                    </span>
                    <span className="muted">
                      Click to see this model’s runs
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="chart-empty">
          No answer times yet. Runs that call a model or a chatbot show here.
        </p>
      )}
    </section>
  );
}
