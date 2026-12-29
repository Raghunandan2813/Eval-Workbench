# Eval Workbench

For the 500-account launch, see the [V1.1 deployment guide](docs/v1.1-release.md) for the background worker, personal keys, question caching, local tests, monitoring and rollback. For multi-column CSVs, instant grading and CSV export, see the [V1.2 guide](docs/v1.2-release.md). To test your own chatbot, see [Chatbot connections](#chatbot-connections).

Compare prompts and models across the same dataset. The 20 built-in support tickets and three simulated runs are shared examples. Compare Sample 2 with Sample 3 to see four fixes, one regression and fifteen unchanged cases.

## Local demo

Use Node 24. Run `npm ci` then `npm run dev -- -H 127.0.0.1`. Open http://127.0.0.1:3000 without configuring the database or Supabase. The single-user demo stores files in .local. Upload [three questions](data/sample-upload.csv) or try the [support tickets](data/demo-dataset.csv).

For a local production build only, set LOCAL_DEMO=1 and bind next start to 127.0.0.1. Never expose this mode through a proxy. Local uploads stay on disk when switching to Postgres.

## Multi-user staging

1. Copy .env.example to .env.local. Use a dedicated Supabase staging project. Set SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY, SITE_URL and DATABASE_URL, and follow [Sign-in, Google and password reset](#sign-in-google-and-password-reset). Never commit secrets. Configure email and password sign-in, email confirmation, the site URL and an outbound mail provider for real users. See [Supabase email configuration](https://supabase.com/docs/guides/auth/auth-smtp).
2. Use a direct or session connection for schema setup. On a new empty database run `npm run db:push` and review the plan, or apply [the baseline](drizzle/0000_even_mauler.sql), [the key migration](drizzle/0001_provider_keys.sql), [the import migration](drizzle/0002_dataset_imports.sql), [the extra columns migration](drizzle/0003_case_extras.sql), [the chatbot connections migration](drizzle/0004_chatbot_connections.sql), [the access tokens migration](drizzle/0005_api_tokens.sql), [the Test against AI migration](drizzle/0006_ai_tests.sql), [the tasks migration](drizzle/0007_tasks.sql), [the task files migration](drizzle/0008_task_files.sql) and [the task reviews migration](drizzle/0009_task_reviews.sql) in order. Choose one schema setup method. For existing installations, back up first and apply only missing migrations. Then install the [Supabase registration limit](deploy/supabase-account-limit.sql) separately on a dedicated Auth project. Follow the [500-account launch guide](docs/launch-500.md) before deploying.
3. For serverless web requests use a [Supabase transaction pooler](https://supabase.com/docs/guides/database/connecting-to-postgres). The web server and worker use trusted database connections. Keep RLS enabled on every table, with no direct client policies. Owner checks run on the server using the verified Supabase user. Recheck the installed RLS settings before deployment. Access cookies expire with the Supabase access token and users then sign in again.
4. Follow [Provider keys](#provider-keys) to configure key storage and optional workspace keys. Set the same limits on the web app and every worker. Start the web app with `npm run build` then `npm start`. A Vercel deployment needs the same web environment variables. Never set LOCAL_DEMO in hosting.
5. Start `npm run worker` as a separate, continuously running Node service with the repository files and production dependencies. The worker needs DATABASE_URL, the same provider settings as the web app and WORKER_CONCURRENCY. Without it, jobs remain queued. Use a process supervisor with automatic restart. Keep queue settings identical across replicas.
6. Test two confirmed accounts in separate browser profiles. Upload a dataset with one account, verify its private URL is unavailable to the other, then compare the available models on a small dataset. Compare two prompt versions. Restart a worker mid-run and verify recovery. Check real quota and latency before enabling signups.

## Provider keys

WorkBench supports GPT-OSS 20B and 120B on Groq, [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite) and [Gemini Decision 2](https://aistudio.google.com/docs/decisions-api) on Google, GPT-6 Luna and GPT-6.2 Sol from OpenAI, and Claude Haiku 5.5 and Claude Opus 5.6 from Anthropic. Google sign-in authenticates your WorkBench account. Both Gemini models use the existing personal or workspace Gemini key.

### Deploying this upgrade

1. Stop the old worker processes before allowing personal-key runs. Older code cannot honor the selected key. Back up the database. If the baseline five tables already exist, apply only [0001_provider_keys.sql](drizzle/0001_provider_keys.sql) once in Supabase SQL Editor. This adds the RLS-protected `provider_keys` table and a nullable `runs.provider_key_id`. Existing runs keep their workspace source.
2. Generate one private encryption secret per environment. Run the following command in a private terminal and save the result securely.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

3. Set `PROVIDER_KEY_ENCRYPTION_KEY` to that same value on Vercel and each worker sharing the database. For local development with a private database use `.env.local`. The server uses AES-256-GCM and binds each encrypted value to its owner, provider and key version. Losing or changing this secret makes existing keys unreadable. Keep it separate from database backups. Leave it unset to disable saving personal keys.
4. Optionally set `GROQ_API_KEY` and/or `GEMINI_API_KEY` on the web app and workers to offer workspace-funded calls. Leave each unset to require a personal key for that provider. OpenAI and Anthropic keys are only ever personal. Keep all secrets server-side and out of source control, request logs and `NEXT_PUBLIC_` variables. The file-only demo supports workspace keys only.
5. Deploy the updated web app and worker together. The worker image is `Dockerfile.worker`, and production runs it on Railway ([setup guide](docs/railway-worker.md)). Until the move is finished, `vercel.json` also starts it as the `evaluations` daemon. On a local development database, start `npm run worker` in a second terminal. Every worker connected to the same database can pick up eligible jobs, even if the web app runs on localhost.
6. Test a small run on each configured provider first. Confirm the selected billing source in the run details. Verify that a second account cannot see the saved key.

New Gemini and personal-key jobs use a `v2:` prefix on active database statuses. The app and progress API display the usual queued, running and retrying states. The original Groq-only worker cannot claim these jobs, even after a retry or an expired lease. Until a compatible worker starts, these jobs remain queued. OpenAI and Claude runs use an `ai:` prefix in the same way. Previously submitted jobs retain their stored statuses. Stop older workers before the upgrade and check the queue before restarting. Failed runs are never automatically resubmitted.

### Using your own key

Sign in as a member and open **API keys**. Save a [Groq key](https://console.groq.com/keys), a [Gemini key](https://aistudio.google.com/apikey), an [OpenAI key](https://platform.openai.com/settings/organization/api-keys) or an [Anthropic key](https://platform.claude.com/keys/api-keys). WorkBench checks the format on save. The provider validates credentials during a run. Only the saved date and key status are displayed.

In **New run**, choose a model and review **API key**. A personal key is preselected when available. The selected provider receives the prompt with each case input and may charge its account. WorkBench still enforces daily member and shared case limits. Each run keeps its original key selection. Replacing or removing a personal key causes pending work using that version to stop at its next dispatch. In-flight calls may finish. Removal deletes the WorkBench copy. Revoke the original through the provider to disable it elsewhere.

## Sign-in, Google and password reset

For the public Eval Workbench site, follow [the branded sign-in setup](docs/branded-sign-in.md). The instructions below also cover the original provider-hosted flow for local testing and existing installations.

Returning users sign in at `/`. New users choose **Create account** to open `/create-account`. Both pages offer Google when the provider is enabled. Email sign-in and registration have separate form actions, so submitting with Enter uses the action for the current page.

### Email registration

1. Enable the email provider and new registrations in Supabase Auth. For public users configure [custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp). The built-in sender is for project team testing.
2. In Authentication → URL Configuration, allow the WorkBench host's `/auth/callback?flow=signup` redirect, including the query string. The existing trusted host entry ending in `/**` also covers this path. Keep the default confirmation email link using `{{ .ConfirmationURL }}`. Use the same host for the initial request and return. Set `SITE_URL` to the canonical public origin in production. For a Preview using its own allowed host, remove any production `SITE_URL` override.
3. With confirmation enabled, open the newest link in the browser that requested it. The server uses a separate one-hour HTTP-only verifier for registration. A failed or expired link returns to sign-in with instructions. Signing in with the correct password before email verification reopens the confirmation screen. A resend shares the registration rate limits. When auto-confirm is enabled the provider can return a session immediately.
4. Check **Authentication → Users** in the matching project when troubleshooting. Supabase can return a generic response for an existing address. A confirmation prompt alone does not establish that a new account was created or an email was delivered. Recreating a deleted Auth identity creates a new owner, even if the same email is used. Existing private data stays with the original ID.

Run `npm run build` and then `npm run test:auth:smoke` for a disposable local registration, confirmation, re-registration, resend and account-isolation test. The test sends no email.

### Google

1. In Google Cloud, open Google Auth Platform. Under Data Access, add the `openid` scope (email and profile are included). Under Clients, create an OAuth client of type Web application. Add your site's address as an authorized JavaScript origin and `https://<project-ref>.supabase.co/auth/v1/callback` as an authorized redirect URI. While the app is in Testing under Audience, only the test users listed there can sign in. Publish it to open sign-in to everyone.
2. In Supabase, open Authentication → Sign In / Providers → Google, turn it on and enter the client ID and secret.
3. In Authentication → URL Configuration, set the Site URL to your public address. Add `https://<your-domain>/**` to the Redirect URLs, plus `http://localhost:3000/**` if you test locally. Use the `/**` form: the app's return links carry a query string, which an exact entry does not match.
4. Set SITE_URL to the same public address.

The Google button appears once Supabase reports the provider as enabled. The app checks this every five minutes. A first Google sign-in creates the account.

### Password reset

Forgot password emails a link. It opens a form to choose a new password. Saving it signs the person in and signs out their other sessions.

- The link only works in the browser that requested it, for one hour, because a PKCE verifier is kept in an HTTP-only cookie there. To allow opening it on another device, change the link in the Reset Password email template to `{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=recovery`.
- Supabase's built-in email service is for testing and sends only a few messages per hour. Before launch, configure [custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp) and raise the email limit under Authentication → Rate Limits.

### Repeated attempts

| Action | Per email address | Per network address |
|---|---|---|
| Wrong password | 5 per 15 minutes, then that account's sign-in pauses | 30 wrong passwords per 15 minutes, across all accounts |
| Create account | 3 per hour | 20 per hour |
| Reset email | 3 per hour | 10 per hour |

- Counters live in the shared usage table, so every server instance enforces the same totals. Windows are fixed: a pause ends at the next quarter hour, and the message shows the minutes left.
- A correct password or a completed reset clears that account's failures. A refused attempt never reaches Supabase. Sign-in and reset replies are the same whether or not an account exists.
- People behind one shared address, such as an office or campus network, share the per-address allowance. Adjust `authRules` in [src/lib/attempts.ts](src/lib/attempts.ts).

### Supabase's own limits

Supabase Auth also limits requests per IP address. Without the following setup, it counts every request as coming from your server. A busy launch then exhausts one shared allowance and everyone is told to wait.

1. Create a secret API key under Project Settings → API Keys. Set it as SUPABASE_SECRET_KEY in the web environment only, never with a NEXT_PUBLIC_ prefix.
2. Turn on Enable IP address forwarding under Authentication → Rate Limits.

The server then sends each visitor's address in the `sb-forwarded-for` header. It reads that address from X-Forwarded-For, which Vercel and the supplied Caddy configuration overwrite. Never expose `next start` directly to the internet. `npm run test:auth -- --no-forwarding` reproduces the shared limit locally.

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

The initial limit is **500 accounts** after installing the Supabase registration trigger. The trigger counts all non-deleted Auth accounts in the dedicated project, including unconfirmed accounts. Existing users can still sign in at capacity. [Raise the limit](docs/launch-500.md#raising-the-limit) with one database update. Check worker throughput, database headroom and provider budgets separately.

| Setting | Default | Scope |
|---|---:|---|
| DAILY_RUN_LIMIT | 10 | Each owner per UTC day |
| DAILY_UPLOAD_LIMIT | 20 | Each owner per UTC day |
| GLOBAL_DAILY_CASE_LIMIT | 10,000 | Cases accepted across all owners per UTC day |
| MODEL_CALLS_PER_MINUTE | 8 | Groq calls per minute including retries, also the default for Gemini |
| GEMINI_CALLS_PER_MINUTE | inherits MODEL_CALLS_PER_MINUTE | Gemini Flash-Lite calls including retries |
| GEMINI_DECISION_CALLS_PER_MINUTE | inherits GEMINI_CALLS_PER_MINUTE | Optional separate Decisions API request limit including retries |
| WORKER_CONCURRENCY | 2 | Maximum simultaneous model calls across all runs per worker process, up to 32 |
| WORKER_LISTEN_URL | unset | Optional worker-only secret for a persistent PostgreSQL notification connection |
| OPENAI_CALLS_PER_MINUTE | 60 | OpenAI calls each account's dataset runs may make per minute, including retries |
| ANTHROPIC_CALLS_PER_MINUTE | 60 | The same for Claude models |
| AI_MONTHLY_USD | 20 | Dollars each account's OpenAI and Claude calls may cost per calendar month (UTC), on its own keys: dataset runs, Test against AI and Tasks together. Set the same value on web and worker |

At 20 cases per run the default global cap admits 500 runs per day. For 1,000 people running 20 cases twice daily, plan for 40,000 cases per day. Evenly spread over eight hours, independent mode requires at least 84 requests per minute plus headroom. Check [Groq limits](https://console.groq.com/settings/limits) and [Gemini limits](https://ai.google.dev/gemini-api/docs/rate-limits) including tokens, daily budgets and model-specific limits before raising caps. The case cap counts submissions. A restarted worker may repeat an interrupted provider call. Only `AI_MONTHLY_USD` caps billed currency.

Each worker locks one eligible run with SKIP LOCKED, reserves available minute slots, then leases the corresponding questions for 90 seconds, or 240 seconds for OpenAI and Claude models and for calls with more than 20 questions. The number of concurrent calls is bounded by the remaining minute budget and WORKER_CONCURRENCY. The worker returns the database connection before calling the provider. It saves the group's results and retry state together. If a worker crashes before that commit, the provider may receive the in-flight requests again. A stale lease cannot overwrite newer results. Multiple workers can process different runs. All workers share a minute counter for each provider's workspace key and separate counters for each member's personal keys by provider. Replacing a key keeps its minute budget. Provider quotas can still be shared across keys belonging to the same project or organization.

New run shows the authenticated member's remaining runs and the shared case balance. New dataset shows the upload balance. These are WorkBench counters for the current UTC day. They do not show the provider's account usage. The server rechecks both run and case allowances in one transaction. A rejection uses neither allowance. The displayed estimates use the selected provider's configured rate and, during a run, observed elapsed time per result. Queue delays, other active jobs, tokens and retries can increase actual times.

### Handling model limits

Existing deployments retain their configured limit. Check [Groq account limits](https://console.groq.com/settings/limits) and set `MODEL_CALLS_PER_MINUTE` on every worker. Use 8 as a starting point for a 10 RPM allowance. Requests also consume token and daily quotas. Redeploy after changing settings and stop any older workers using the same queue.

The worker counts response time toward the interval between groups. At 8 calls per minute, 349 independent cases require approximately 44 minutes. A five-minute target in independent mode would require at least 70 successful calls per minute, enough parallel capacity for response latency, and headroom for other runs and retries. Check the provider's per-minute, per-day and token allowances before changing any rates. Keep web and worker settings consistent and replace older workers before resuming jobs.

HTTP 429, 498 and 503 responses pause the affected model across workers for the selected workspace or personal account only. The worker respects the provider's retry delay and retries unfinished requests up to three attempts. Longer waits (over five minutes), exhausted throttling retries and HTTP 401, 403, 404 or Gemini 400 stop the run. Temporary network errors, timeouts and other server errors use backoff and become individual errors after retries. An incorrect answer is graded once. Successful siblings in the group are saved and skipped on retry. Monitor queue age, error ratios, database connections and throttling.

Overall pass rate counts every processed case. Answer accuracy counts only graded responses. A high accuracy with many request errors says little about the ungraded cases.

### Parallel runs and latency

Each worker can evaluate several users at once. The scheduler selects one eligible batch per owner per process and divides available call slots across those batches. A job that needs fewer slots immediately releases the rest. If two users each submit one short grouped run, the default two slots can handle both together. A single independent run can use all available slots. Already running requests finish before their slots can be reassigned.

When work is waiting, the scheduler adds five seconds to the ordering time for datasets over 50 rows. This lets short jobs go first when they arrive together while preserving the place of older large jobs. It never sleeps for that preference. Every claim rechecks the lease, provider cooldown and minute allowance. Increasing concurrency can increase burst traffic and token use. Check provider quotas before changing it, especially when several keys share one provider project.

Use the existing `DATABASE_URL` for queries. To wake the worker when a run or a review is accepted, set `WORKER_LISTEN_URL` on the worker to a [direct or session-mode connection](https://supabase.com/docs/guides/database/connecting-to-postgres) to the same database. The worker skips port 6543, the transaction pooler. Allow one additional persistent connection per worker. The web app issues an empty [PostgreSQL notification](https://www.postgresql.org/docs/current/sql-notify.html) on commit. Jobs stay in the runs table. Polling handles missing notifications, unavailable listeners and scheduled retries. Deploy the web app and worker together. No migration or new setting is required for parallel runs.

The latency column measures the provider request. Time from **Start run** to visible results also includes accepting the run, waiting for a worker, saving answers and refreshing the page. An idle worker waits 650–900 ms between fallback checks, or 250–450 ms during activity and for 20 seconds afterward. A visible run page starts checking for the first result after 650–850 ms and slows down when nothing changes. When the remaining rows could fit in one group, the page resumes quick checks unless a retry is pending. Hidden tabs pause checks and check immediately when reopened.

## Checks

- `npm test` runs parser, grading, comparison and embedded Postgres integration tests.
- `node --import tsx tests/worker-scheduler.mjs` compares 1, 2 and 10 call slots for ten queued owners. It also tests a running worker with notifications and datasets of 1–2,000 rows. Each simulated provider request takes 485 ms. Times cover picking up queued work and saving all results. The mixed test also includes submitting the runs. These tests share the [local PostgreSQL fixture](docs/load-test.md), so run them one at a time.
- `node --import tsx tests/queue-contention.mjs` submits 200 runs for 100 synthetic owners, checks daily and per-minute quotas across competing claims, and races two writes for each batch. It uses the [local PostgreSQL fixture](docs/load-test.md) and makes no model calls.
- `npm run test:scale` creates a temporary in-memory PostgreSQL database with 1,000 owners, 2,000 runs and 40,000 results. It verifies 1,000 sequential dashboard queries. It does not simulate concurrent browsers, real auth or model requests.
- `npm run test:activity` exercises sign-in, CSV upload and private dataset reads for 500 simultaneous synthetic users. `npm run test:accounts`, `npm run test:uploads` and `npm run test:runs` cover account capacity and replays, large CSV imports and completed evaluations. Run them sequentially with the [local prerequisites](docs/load-test.md).
- `npm run test:auth` has 2,000 synthetic people press Create account, Sign in, Continue with Google and Forgot password at the same moment, each from a separate loopback address, then open every tab. It also checks the lockout, the per-address limits and the expired-link paths. `npm run test:auth:smoke` runs 20 people. Both use the production build, the Caddy proxy and a local Supabase Auth stand-in. See [the results](docs/load-test.md#sign-in-bursts-for-2000-people).
- `npm run test:dataset:10k` uses the same local prerequisites and production build to check the personal key forms with a synthetic key, submit a 10,000-question CSV through the web form and process one full run with simulated answers. It checks owner isolation, live progress, pagination, full-run totals and comparison counts without calling either provider. Use `npm run test:dataset:10k -- --grouped` for 500 calls of 20 questions or `npm run test:dataset:10k -- --large` for 20 calls of 500 questions.
- `npm run test:dataset:10k -- --decisions` uses the local stack with simulated Decisions API responses. It verifies that incompatible labels cost no quota, then checks the IDs, scores, visibility and counters for 10,000 Yes/No questions.
- `npm run build` then `node tests/smoke.mjs` checks local demo pages and the unauthenticated sign-in gate using placeholder settings on loopback ports 3112 and 3113.
- `npm run test:e2e` opens WorkBench in a real browser, at desktop and phone sizes. It checks every main page and the navigation, CSV upload and column types, instant grading, comparison, CSV export and the run form, and fails on any browser error. It builds the app and starts it on 127.0.0.1:3100 in local mode with test data in a temporary folder. It never applies `.env` files, so it cannot reach a real database, accounts or API keys. Install the browser once with `npx playwright install chromium`. `E2E_SKIP_BUILD=1 npm run test:e2e` reuses the last test build when only tests changed.
- `npm run build` then `npm run test:ai` tests **Test against AI**, **Tasks** and dataset runs on OpenAI and Claude models from end to end in a real browser, with two workers and the [local prerequisites](docs/load-test.md). A stand-in answers for OpenAI and Anthropic and counts each paid call, so nothing is charged.
- Before launch, ramp controlled staging traffic with synthetic data and a stub provider. Measure concurrent users, p95 page latency, failed requests, queue delay and worker throughput. Repeat a small bounded run with real calls to each configured provider. The local checks do not establish a production concurrency rating.

## Evaluation rules

Upload one CSV with an `input` header or a JSON array of objects with an `input` property. A dataset can have 1–10,000 questions, up to 4 MiB per file and 4,000 characters per field. A CSV header does not count as a question. Oversized datasets are rejected in full. Each database upload reserves one upload slot and all rows commit in one transaction.

Include exactly one `{{input}}` placeholder in the prompt. A multi-column dataset (below) names its input columns instead. Exact and contains ignore case and surrounding whitespace and require `expected` on every row. Valid JSON checks syntax only. Pass rate includes errors in the denominator. Latency excludes errors. Comparisons separate request failures from regressions.

### Multi-column CSVs and instant grading

A CSV can also have more input columns, several correct-answer columns and output columns, up to 20 used columns. The upload form guesses each column's role from its name, and each role can be changed. Try the [sample with outputs](public/sample-outputs.csv).

Open a dataset with output columns and use **Grade uploaded outputs** to grade them without a model. Each chosen column becomes a completed run that counts toward the daily run allowance. A row passes when its output matches any correct answer. Besides Exact, Contains and Valid JSON, uploaded outputs can use Number within a tolerance, a regular expression or fuzzy matching. Model runs name each input column in the prompt: `question` and `context` columns give `{{question}}` and `{{context}}`, and `{{input}}` still means the first input column. Use each column at most once. The run form and the dataset page show each column's placeholder. Model runs also accept any correct answer. Every run can be exported as CSV. See the [V1.2 guide](docs/v1.2-release.md) for the database migration and limits.

### Chatbot connections

Open **Connections** to test your own chatbot instead of a model. Choose **OpenAI-compatible chat** for a chat completions API such as Groq or OpenAI, or **Custom JSON** for any other chatbot: a request body containing `{{message}}` and, optionally, the reply field that holds the answer, like `reply` or `data.answer`. Send a test message from the connection page, then choose the chatbot under **Model or chatbot** in **New run**. The run's message template builds each row's message, so `{{input}}` and a multi-column dataset's placeholders work as in model runs, and replies are graded the same way.

Connections need a database and a signed-in member. Keys are encrypted with `PROVIDER_KEY_ENCRYPTION_KEY`, bound to the connection's address and sent only in the `Authorization: Bearer` header or the chosen key header. Changing the address requires entering the key again. Addresses must be public HTTPS. Every request checks the resolved addresses and refuses private, loopback, link-local and other special-use ranges. It never follows redirects and stops after the timeout (5–60 seconds) or a 1 MB reply. Error replies are never read or saved. Each connection has a messages-per-minute limit (1–600, default 30) shared by every run that uses it, and a 429 reply pauses it. A run uses the connection version it started with: editing anything except the name, or deleting the connection, stops its unfinished runs. Chatbot runs count toward the daily run and shared case limits. Workers with `WORKER_SCOPE=personal` process them too.

To deploy, apply [0004_chatbot_connections.sql](drizzle/0004_chatbot_connections.sql) before the web app and worker. It adds the RLS-protected `connections` table and a nullable `runs.settings`. Older workers never claim chatbot runs.

### OpenAI and Claude models in runs

**New run** offers GPT-6 Luna, GPT-6.2 Sol, Claude Haiku 5.5 and Claude Opus 5.6 with a personal key and the same [evaluation modes](#choosing-an-evaluation-mode-for-text-generation) as other text models. Requests use medium effort. A row on its own gets up to 8,000 output tokens (thinking included) and 3 minutes, and a group 32,000 tokens and 4 minutes. One worker asks up to `WORKER_CONCURRENCY` questions at once. These models think for seconds or longer, so give a worker that runs them 8 or more. The form shows a rough cost for short questions. Today's prices are saved with the run, and its page shows the estimated cost.

Before each batch of requests, the worker sets aside the most they could cost. When that could pass `AI_MONTHLY_USD`, the run stops and keeps the answers it has. A row that ran out of time may have been billed, so it isn't asked again. A group that failed is asked again in smaller parts. These runs need no database change, but deploy the worker with the web app: older workers leave them queued.

### Test against AI

Open **Test against AI** to see whether the newest models can solve a question from your own field. Enter the question and its exact answer. GPT-6.2 Sol tries first, and Claude Opus 5.6 only if Sol doesn't solve it, both at high effort with up to 64,000 output tokens (for Claude, per step) and 20 minutes. The models never receive the expected answer.

**AI may run code** is on by default. The models then get their company's own code tool (OpenAI code interpreter, Claude code execution): a small computer without internet access, up to 20 programs a try. OpenAI charges $0.03 for a try that uses it. WorkBench itself never runs a model's code; it only shows it with the reply.

Code compares numbers and fractions by exact value and never guesses: a possibly rounded decimal, a formula or words go to Claude Haiku 5.5 when the account has an Anthropic key, and otherwise to the person, who can overrule any result. A reply that gives no answer, was cut off, refused or empty is not counted as wrong.

It uses only personal OpenAI and Anthropic keys, never a workspace key. Each try is paid for at most once: a failed or interrupted call is never repeated on its own. Before a call, the worker sets aside a high estimate of its cost in `usage_limits` and refuses the try when that could pass `AI_MONTHLY_USD`. The real cost replaces it afterwards. When the bill of an interrupted call isn't known, the estimate stays counted. OpenAI calls run in background mode, so a long reply doesn't depend on one connection, and stopping a try cancels it.

To deploy, apply [0006_ai_tests.sql](drizzle/0006_ai_tests.sql) before the web app and worker. It adds the RLS-protected `ai_questions` and `ai_tries` tables and changes nothing else. Tries run in `npm run worker` when `PROVIDER_KEY_ENCRYPTION_KEY` is set, but not in Vercel's worker, whose monthly quota could stop it partway through a paid call. Evaluation runs keep their own call slots.

### Tasks

Open **Tasks** to write a piece of real work, your own best answer (the golden answer) and a rubric. A rubric has one line for each thing to look for, starting with its points: `+5 Gives the right total` or `-3 Invents a fee`. **Check my answer** has GPT-6.2 Sol grade that answer three separate times, or Claude Opus 5.6 when only an Anthropic key is saved. Full marks all three times show that its grade is repeatable, not that the answer is right. Otherwise the page shows the lost lines with a reason. Saving is free, and an unfinished task only needs a title.

After full marks, **Let AI try it** has GPT-6.2 Sol do the task itself. It gets only the task and its input files, never the golden answer, a golden file or the rubric, and its answer is graded with the same rubric. Claude Opus 5.6 only tries after GPT-6.2 Sol got full marks, and needs an Anthropic key. The page says what happened, such as "GPT-6.2 Sol lost points in 1 of 1 tries". One lost try is one observation, not a measure of difficulty.

A task can have up to 20 files, 4 MiB together: PDF, Word, Excel, PowerPoint, CSV, text, code and pictures. Input files go with the task, and golden files belong to the golden answer, or are all of it. The grader reads both kinds. AI can only answer with text, so a rubric should ask for what is in a file, not for the file. OpenAI gets the files inside the request. Anthropic gets them through its Files API, set to expire after an hour, and Claude opens them with code. They are kept in the database with their task, up to 20 MiB for one account, and deleted with it. A request with files sets aside more of the monthly limit: about 3,300 tokens for a PDF page, which is rather too many than too few.

Gradings and attempts are tries like those of Test against AI: the same keys, line, worker and monthly limit, and paid for at most once. A grading uses medium effort, up to 32,000 output tokens and 4 minutes. An attempt may use as much as a try at a question, with code allowed, plus one grading of its answer. The grader isn't told whose answer it reads or how many points a line has; WorkBench adds those up. Changing the task, the answer, the rubric or a file stops open gradings and attempts and marks earlier ones as out of date. After a failed grading, checking again runs only the missing ones.

To deploy, apply [0007_tasks.sql](drizzle/0007_tasks.sql) and [0008_task_files.sql](drizzle/0008_task_files.sql) before the web app and worker. The first adds the RLS-protected `ai_tasks` table and the columns `task_id` and `attempt` on `ai_tries`, whose `question_id` can then be empty. The second adds the RLS-protected `ai_files` table. The version before keeps working with either update in place.

### Review task

**Review task**, below a task's form, is a free check without AI. It freezes the task as it is saved (text, rubric, files and the author's choices) as a numbered version that never changes, plans every check and shows each result as soon as it is there. The same content is always the same version, so a double click or a second tab finds the first review. An edit during a review doesn't touch it: the page says that the task has changed since.

Whether a check ran and what it found are kept apart. A check that ran to its end says Pass, Fail or Needs review. Everything else is Untested, with the reason, and a database rule keeps it that way. The report has four conclusions that are never added up: readiness, answer correctness, similarity and difficulty for AI. One missing piece of required evidence is enough for "Not ready". Private data, wording, solvability, known mistakes, similarity and difficulty have no check yet, so no task is called ready today. An open question that isn't critical can be accepted with a reason. The finding stays as it was, and accepted isn't passed.

A rule set works the answer out again from the input files alone and then compares the golden workbook with it. The author chooses it, says what each file is and which check proves which rubric line. There is one, **Retail inventory handoff** (`src/lib/retail-inventory.ts`): net movement = closing − opening − received, a receipt without units stays unknown, and a transfer needs the same product, opposite amounts, an allowed direction and only one possible partner at both ends. It reads formulas and never calculates them, so "The workbook recalculates" always stays Untested. To add another rule set, write a module with the same shape and add it to `ruleSets` in `src/lib/review.ts`.

The web app only checks the texts. `npm run worker` opens the files, two reviews at a time, each in a thread of its own with 192 MB of memory and 45 seconds, no settings or keys, and unpacks at most 1,000 parts, 32 MB and 200,000 cells. It reads .xlsx, .docx, CSV, text, JSON and XML. PDFs, slides and pictures stay Untested. A review whose worker is gone starts again after 90 seconds, up to three times. With `WORKER_LISTEN_URL` a review starts at once, otherwise within a second, and its thread needs about 0.3 seconds. Logs have times and counts, never a file name or a value. Results of the same check with the same input are used again within one account, never across accounts.

An account can have three reviews in line, and a task 100 versions. A file is stored once for all versions of an account, and versions count toward its 20 MiB. Deleting a task deletes them.

To deploy, apply [0009_task_reviews.sql](drizzle/0009_task_reviews.sql), then update the web app and the worker. It adds the RLS-protected tables `task_blobs`, `task_revisions`, `task_revision_files`, `task_reviews` and `task_findings`, and changes no other table. Without it, tasks work as before and the page says that the review isn't ready. An older worker leaves reviews in line, and Vercel's worker doesn't run them. To go back, deploy the version before. The new tables can stay, but that version doesn't know them: when someone deletes a task, the frozen copies of its files are left. This deletes them, and is safe at any time:

```sql
delete from task_blobs b where not exists (
  select 1 from task_revision_files f where f.owner_id = b.owner_id and f.hash = b.hash
);
```

`npm run test:review` runs the whole flow in a browser on this computer, after a build. With `-- --speed` it measures 100 reviews of 80 records.

### Gemini Decision 2

Update the web app and restart the evaluation worker together. This integration uses the existing database schema and Gemini key settings. A worker that predates Decision 2 will leave jobs with the `decision:` prefix queued.

For a first run, choose **New run → Support ticket routing → Google · Gemini Decision 2**. The form fills in Billing, Shipping and Account. Select an available Gemini key, keep **Large group** and start the run. A real run consumes provider quota.

| Decision type | Dataset and grading |
| --- | --- |
| Yes / No | Put the question in `input` and Yes or No in `expected`. A Yes probability of 0.5 or higher maps to Yes. |
| Multiple choice or classification | Enter 2–255 distinct choices, one per line. Each `expected` value must match a choice. For different alternatives on each row, include the options in `input` with letters and use A, B, C, D as choices. |
| Rubric score | Put the question and the chatbot reply in `input`. Enter 2–10 ordered levels from worst to best. The weighted score runs from 0 to the last level index. A score at or above your minimum passes. This mode ignores `expected`. |

Write one question template with exactly one `{{input}}` placeholder, or with a multi-column dataset's column placeholders. The optional shared context is sent once per request. Each row becomes a separate question with its own ID. WorkBench keeps expected values and the passing threshold local to the grader. It accepts only text inputs. Use Flash-Lite or Groq for open-ended answers or mixed free-text datasets.

The [Decisions API](https://aistudio.google.com/docs/decisions-api#limits) supports up to 1,000 questions per request. WorkBench defaults to **Large group** for this model and splits requests by encoded size, including repeated instructions and choices. Retries use smaller groups. Each request uses the model's separate minute counter, and each row still counts against the shared daily case budget. Check your project's token limits and key restrictions before running large datasets.

### Choosing an evaluation mode for text generation

Under **New run → Evaluation mode**, **Independent** is the default. Each question gets a separate prompt. Choose this for long answers, untrusted inputs, sensitive records or tests where one question must never influence another.

Choose **Grouped** for short, trusted lookups, calculations and labels. WorkBench sends up to 20 inputs from the same run in one request. A worker can send up to two of these requests concurrently.

Choose **Large group** for up to 500 short, trusted text questions in a single request. Each run sends one large request at a time. It splits encoded prompts above 128,000 bytes for Gemini or 90,000 bytes for other models. These are WorkBench limits. Check the token allowance on the provider account before trying a large group. At 8,000 tokens per minute, start with the 20-question option. On Groq and Gemini, requests of more than 20 questions have a 180-second timeout and allow up to 24,000 output tokens, and all others keep the 20-second timeout. Fewer requests can still take longer or cost more, especially if the provider truncates a response.

In both grouped modes the model sees the questions together, which can change its answers. Compare prompts using the same mode. Expected answers stay in WorkBench. It matches replies by ID and grades each row separately. Missing or ambiguous answers from a large group get retried in groups of up to 20, then 5. A malformed response can require retrying the entire group. Each call consumes request quota. All rows count against the daily case budget. Each row shows the latency of its request and a share of its reported token counts.

Restart the worker with the same code as the web app. Grouped runs retain a `grouped:` or `large:` prefix in database statuses so earlier workers leave unsupported modes queued. Grouping needs no new database columns or environment settings.

### Large datasets

Every 50 completed positions the hosted worker advances a checkpoint in the existing usage table. A 10,000-question dataset runs as one job with 200 pages. Dataset, run and comparison pages show 50 cases at a time. Progress, score and comparison totals cover the whole run. Reopen the same run after signing back in to check its progress.

A 10,000-question submission needs the entire default shared daily allowance available at launch. At 8 model calls per minute, budget about 20 hours and 50 minutes or longer in independent mode. Keep the worker running. File-only demos require the local server to stay up and save progress periodically during large runs.

Deploy the updated web app and worker together. Apply the [provider key migration](drizzle/0001_provider_keys.sql) on baseline databases first. For self-hosting, reload the updated Caddy configuration so the proxy accepts multipart requests containing a 4 MiB file.
