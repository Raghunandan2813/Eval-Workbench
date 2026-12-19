# Eval Workbench

Compare prompts and models across the same dataset. The 20 built-in support tickets and three simulated runs are shared examples. Compare Sample 2 with Sample 3 to see four fixes, one regression and fifteen unchanged cases.

## Local demo

Use Node 24. Run `npm ci` then `npm run dev -- -H 127.0.0.1`. Open http://127.0.0.1:3000 without configuring the database or Supabase. The single-user demo stores files in .local. Upload [three questions](data/sample-upload.csv) or try the [support tickets](data/demo-dataset.csv).

For a local production build only, set LOCAL_DEMO=1 and bind next start to 127.0.0.1. Never expose this mode through a proxy. Local uploads stay on disk when switching to Postgres.

## Multi-user staging

1. Copy .env.example to .env.local. Use a dedicated Supabase staging project. Set SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY and DATABASE_URL. Never commit secrets. Configure email and password sign-in, email confirmation, the site URL and an outbound mail provider for real users. See [Supabase email configuration](https://supabase.com/docs/guides/auth/auth-smtp).
2. Use a direct or session connection for schema setup. On a new empty database run `npm run db:push` and review the plan, or apply the baseline SQL in drizzle once. Do not run both. For existing installations, back up first and review the schema diff. Old records default to owner unassigned. Assign only verified records manually and review old running jobs before starting workers.
3. For serverless web requests use a [Supabase transaction pooler](https://supabase.com/docs/guides/database/connecting-to-postgres). The web server and worker use trusted database connections. Enable RLS on all five tables with no direct client policies. Owner checks run on the server using the verified Supabase user. Recheck the installed RLS settings before deployment. Access cookies expire with the Supabase access token and users then sign in again.
4. Set GROQ_API_KEY and the limits in the web and worker environments. Start the web app with `npm run build` then `npm start`. A Vercel deployment needs the same web environment variables. Never set LOCAL_DEMO in hosting.
5. Start `npm run worker` as a separate, continuously running Node service with the repository files and production dependencies. The worker needs DATABASE_URL, GROQ_API_KEY, MODEL_CALLS_PER_MINUTE and WORKER_CONCURRENCY. Without it, jobs remain queued. Use a process supervisor with automatic restart. Keep queue settings identical across replicas.
6. Test two confirmed accounts in separate browser profiles. Upload a dataset with one account, verify its private URL is unavailable to the other, then run both models on the same 20 cases. Compare two prompt versions. Restart a worker mid-run and verify recovery. Check real quota and latency before enabling signups.

## Data access

The hosted application uses one shared database. Verified Supabase user IDs scope private datasets and runs. The server selects cases and results through the owner's records. The built-in support tickets and three example runs are shared. New runs on those tickets stay private. The local file demo is a single workspace and must stay on loopback.

Operators can set the following optional property in the user's [Supabase app metadata](https://supabase.com/docs/guides/database/postgres/row-level-security). Use trusted administrative tooling. The server checks this on the verified user and ignores user-editable profile fields.

```json
{ "workbench": { "role": "member", "runs": 3, "uploads": 2 } }
```

- Default members can read their own history, upload and start runs. The optional daily limits above can lower the global per-account defaults. Zero disables the action.
- The viewer role allows reading and comparing the account's own data. It prevents uploads and new evaluations.
- The disabled role blocks workspace access. Invalid overrides also block access. Already submitted jobs continue.
- There is no cross-user browsing role or permissions dashboard. Operator access to the database is privileged. RLS blocks direct client queries by default. The server still needs explicit owner checks because its database role can bypass RLS.

## Web traffic

See [the load test report and self-hosting instructions](docs/load-test.md) for the separate Caddy deployment option, account isolation checks and the measured 1,000 and 10,000 request bursts. No traffic is sent to a remote environment by the supplied burst tests.

## Capacity planning

The first target is 1,000 registered accounts. Actual capacity depends on simultaneous activity, cases per run, latency and provider limits. Example defaults are deliberately conservative.

| Setting | Default | Scope |
|---|---:|---|
| DAILY_RUN_LIMIT | 10 | Each owner per UTC day |
| DAILY_UPLOAD_LIMIT | 20 | Each owner per UTC day |
| GLOBAL_DAILY_CASE_LIMIT | 10,000 | Cases accepted across all owners per UTC day |
| MODEL_CALLS_PER_MINUTE | 8 | Shared fixed-minute dispatch allowance, including retries |
| WORKER_CONCURRENCY | 2 | Parallel worker loops per process |

At 20 cases per run the default global cap admits 500 runs per day. For 1,000 people running 20 cases twice daily, plan for 40,000 cases per day. Evenly spread over eight hours, this requires at least 84 requests per minute plus headroom. Check [Groq limits](https://console.groq.com/settings/limits) including tokens, daily budgets and model-specific limits before raising caps. The case cap counts submissions. A restarted worker may repeat an interrupted provider call. These settings do not cap billed currency.

Each claim locks one run with SKIP LOCKED, leases one case for 90 seconds and releases the database connection before inference. Expired leases can be reclaimed. Stale workers cannot commit a result after reassignment. Results are unique per case and run. Monitor oldest queued age, error ratios, database pool saturation, daily usage and provider throttling. Increase worker replicas when queue age rises and database and provider capacity allow it. Archive old usage counters and historical results according to your retention requirements.

### Handling model limits

Existing deployments retain their configured limit. Check [Groq account limits](https://console.groq.com/settings/limits) and set `MODEL_CALLS_PER_MINUTE` on every worker. Use 8 as a starting point for a 10 RPM allowance. Requests also consume token and daily quotas. Redeploy after changing settings and stop any older workers using the same queue.

The database worker spaces out consecutive cases within a run. HTTP 429, 498 and 503 responses pause dispatch for the affected model across workers. The worker uses the provider's retry delay when available and retries the unfinished case for up to three total attempts, including abandoned leases. Longer waits (over five minutes), exhausted attempts and HTTP 401, 403 or 404 stop the run. Local file demos stop on these provider errors without scheduling a retry. Completed runs keep their recorded results.

Overall pass rate counts every processed case. Answer accuracy counts only graded responses. A high accuracy with many request errors says little about the ungraded cases.

## Checks

- `npm test` runs parser, grading, comparison and embedded Postgres integration tests.
- `npm run test:scale` creates a temporary in-memory PostgreSQL database with 1,000 owners, 2,000 runs and 40,000 results. It verifies 1,000 sequential dashboard queries. It does not simulate concurrent browsers, real auth or model requests.
- `npm run test:activity` exercises sign-in, CSV upload and private dataset reads for 1,000 simultaneous synthetic users. `npm run test:activity:10k` runs a separate overload check. See the [local prerequisites, results and interpretation](docs/load-test.md) before running either command.
- `npm run test:dataset:10k` uses the same local prerequisites and production build to submit a 10,000-question CSV through the web form and process one full run with simulated answers. It checks owner isolation, live progress, pagination, full-run totals and comparison counts without calling Groq.
- `npm run build` then `node tests/smoke.mjs` checks local demo pages and the unauthenticated sign-in gate using placeholder settings on loopback ports 3112 and 3113.
- Before launch, ramp controlled staging traffic with synthetic data and a stub provider. Measure concurrent users, p95 page latency, failed requests, queue delay and worker throughput. Repeat a small bounded run with real Groq calls. The local checks do not establish a production concurrency rating.

## Evaluation rules

Upload one CSV with an `input` header or a JSON array of objects with an `input` property. A dataset can have 1–10,000 questions, up to 4 MiB per file and 4,000 characters per field. A CSV header does not count as a question. Oversized datasets are rejected in full. Each database upload reserves one upload slot and all rows commit in one transaction.

Include exactly one `{{input}}` placeholder in the prompt. Exact and contains ignore case and surrounding whitespace and require `expected` on every row. Valid JSON checks syntax only. Pass rate includes errors in the denominator. Latency excludes errors. Comparisons separate request failures from regressions.

The hosted worker processes one question at a time within each run. It saves every result and records a checkpoint every 50 questions in the existing usage table. A 10,000-question dataset runs as one job with 200 batches. Dataset, run and comparison pages show 50 cases at a time. Progress, score and comparison totals cover the whole run. Reopen the same run after signing back in to check its progress.

A 10,000-question submission needs the entire default shared daily allowance available at launch. At 8 model calls per minute, budget at least 20 hours and 50 minutes plus time for responses, other jobs and retries. Check provider token and daily quotas as well. The web app and worker should use the same rate setting. Keep the worker running. File-only demos require the local server to stay up and only save progress at batch boundaries on large runs.

Deploy the updated web app and worker together. No schema migration is required. For self-hosting, reload the updated Caddy configuration so the proxy accepts multipart requests containing a 4 MiB file.
