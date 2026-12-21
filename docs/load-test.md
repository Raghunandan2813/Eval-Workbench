# Historical load tests and local setup

The [current launch plan](launch-500.md) covers 500 accounts. This page preserves earlier measurements on different builds and larger test sizes. The current activity check defaults to 500 people. The collected timings below predate the background importer and the Supabase registration cap.

## Navigation and upload review

Local measurements include a production Next.js build with two web processes and a separate set of embedded PostgreSQL benchmarks. The numbers below are individual observations. They vary with machine load and exclude hosted network delays.

### Database access

The navigation fixture contained 30 completed runs with 100 answers each, 2,000-character prompts and one dataset. Each median covers 30 reads after five warmups. The upload fixture used 40 saves of 50 rows after five warmups. Times cover the server's database function, including constructing the query and decoding its result.

| Operation | Previous median | Updated median | Change |
|---|---:|---:|---|
| Dashboard | 10.91 ms | 6.46 ms | Read totals and skip 250 answer records |
| Runs list | 14.61 ms | 6.81 ms | Read totals and skip 600 answer records |
| Compare | 29.97 ms | 13.15 ms | Read 100 answers for the selected page instead of 1,500 |
| Open a dataset page | 7.74 ms | 4.13 ms | Query the selected dataset and its page directly |
| Save a 50-row dataset | 9.19 ms | 3.59 ms | Reserve quota and insert the dataset and cases in one statement |

The tests in `tests/navigation.test.ts` and `tests/large.test.ts` check the amount of data fetched, account ownership, query counts, quotas, pagination and rollback. They avoid timing thresholds that vary across machines. A rejected upload consumes no daily allowance. If the connection drops and the outcome is uncertain, check Datasets before retrying.

### 1,000 simultaneous local users

Each figure is the 95th percentile for the named operation, including time spent in the queue. The dashboard burst uses `npm run test:burst`. The sign-in, upload and read sequence uses `npm run test:activity` with a local stand-in for Supabase Auth. The dashboard was retested after the read optimizations. The upload change affects a separate code path.

| Operation | Before | After |
|---|---:|---:|
| Open dashboard | 13,216 ms | 10,798 ms |
| Sign in | 4,641 ms | 5,013 ms |
| Upload 50 rows | 8,840 ms | 5,355 ms |
| Read the saved dataset | 9,552 ms | 8,323 ms |
| Complete all three steps | 22,466 ms | 18,646 ms |

All 1,000 dashboards passed the ownership checks and a fresh request succeeded after stopping one web process. All 1,000 users completed the three-step sequence. A retest between the read and upload changes measured 22,982 ms for the sequence. On the final test, the three activity bursts verified 87,500 uploaded rows with no missing, duplicate or wrong-owner data. Sign-in alone was slower than the baseline. Repeat on isolated staging with real authentication before drawing conclusions about hosted performance.

### Failure recovery

The worker finishes a job with a clear error when its model is retired. It keeps valid answers if token metadata is malformed, treating unusable token counts as zero. Such totals can understate provider usage. Duplicate named CSV headers and invalid Unicode are rejected during validation. The worker waits five seconds before retrying an unexpected database error without printing the exception. Monitor queue age and worker health separately. An alive process can still be waiting on the database.

## Sign-in bursts for 2,000 people

`npm run test:auth` checks the sign-in page when 2,000 people press the same button at the same moment. It uses the production build behind the checked-in Caddy configuration, a temporary PostgreSQL database and a local stand-in for Supabase Auth. Each synthetic person connects from their own loopback address, so Caddy forwards a different client IP for each, as it does for real visitors. The app passes that address to the stand-in, which applies Supabase's per-address limits. Each person keeps their own cookies and continues through the flow. Nobody retries.

| Wave | What each of the 2,000 people does | Finished | First reply p95, 2 / 4 processes | Whole flow p95, 2 / 4 processes |
|---|---|---:|---:|---:|
| Create account | Submits the sign-up form | 2,000 | 17.1 s / 13.3 s | 17.3 s / 13.5 s |
| Sign in | Signs in, then loads the dashboard | 2,000 | 7.6 s / 5.3 s | 27.1 s / 18.4 s |
| Continue with Google | Presses the button, picks an account on the simulated Google screen, returns, loads the dashboard | 2,000 | 5.3 s / 3.4 s | 29.7 s / 20.2 s |
| Forgot password | Requests a link, opens it, saves a new password, opens a private dataset | 2,000 | 14.4 s / 10.9 s | 46.0 s / 33.4 s |
| Open each tab | Opens Overview, Runs, Datasets and Compare in turn | 2,000 | 18.6 s / 12.9 s | 68.9 s / 48.5 s |
| Mixed | One of the five flows above, a fifth of the people each | 2,000 | 12.4 s / 7.8 s | 30.7 s / 19.3 s |
| Wrong password | Ten simultaneous wrong guesses for each of 200 accounts, from ten addresses | 2,000 | 12.2 s / 7.8 s | 12.4 s / 7.9 s |

No request failed or received HTTP 503 in either configuration, and every app process stayed up. The times are mostly waiting at the proxy. Two app processes on this 6-core laptop served about 115 pages a second in total, and four served about 165, because the proxy, the database and the test share the same CPU. During such a burst the last person waits longest. On a quiet server after the bursts, one person clicking through the tabs got each page in 23 ms (p50) and 29 ms (p95), and the sign-in page in 13 ms.

The test submits forms without JavaScript, so every reply that is not a redirect re-renders the whole page. In a browser with JavaScript, those replies carry only the message, which costs the server less. On Vercel, more function instances start as traffic grows. A self-hosted deployment adds processes with EW_WEB_MORE.

### What the burst checks

- Sign-in sets an HTTP-only, SameSite=Lax session cookie. Every page showed only that person's email and dataset label.
- Google sign-in sets its PKCE cookie when the button is pressed and clears it at the callback. A cancelled or unknown code returns to the sign-in page with a notice.
- A reset link opened in another browser, a link used twice and an invalid token hash all lead to the expired-link page. Mismatched passwords and the previous password are refused. Saving signs out the account's other sessions. The old password then fails and the new one works. A token-hash link works on a second device.
- For each of the 200 accounts, exactly five of the ten simultaneous wrong guesses reached Auth and the other five were told to wait. The right password was then refused as well, without reaching Auth.
- From one address, after 30 wrong passwords across 30 accounts, the next attempt was refused before reaching Auth, although every request carried a different forged X-Forwarded-For header. The same account then signed in from another address. One address could create 20 accounts and request 10 reset emails, and one email address could request three; the next request was refused each time.
- Every visitor's own address reached Auth, and the stand-in's Supabase limits refused nothing.

### Without IP address forwarding

`npm run test:auth -- --no-forwarding` runs the app without a secret key, so the stand-in sees every sign-in coming from the server, as Supabase does without forwarding. Of 2,000 simultaneous sign-ins, 38 succeeded and 1,962 were told that sign-in was busy. None counted as a wrong password. Set up forwarding as described in the [README](../README.md#supabases-own-limits) before launch.

### Not covered

The stand-in compares passwords directly. Supabase hashes them with bcrypt, so its capacity for 2,000 simultaneous sign-ins is not measured here, and neither are email delivery or the real Google consent screen. The test skips browser JavaScript, assets and TLS. Everything ran on one computer.

## Sign-in and dataset bursts

Each test runs three bursts one at a time. There are no retries of user actions. For each burst, the harness prepares the initial requests in advance and submits them over loopback HTTP/2 connections with up to 100 streams each.

- **Sign in, upload and read back.** Every user submits the WorkBench password form. Each successful user takes the returned HTTP-only session cookie, immediately submits a unique 50-row CSV, then requests the newly saved dataset. A rejected step stops that user's sequence.
- **Mixed activity.** Half the users submit sign-ins, a quarter read an existing 20-row dataset and a quarter upload a 50-row CSV. Users performing dataset operations already have sessions.
- **Dataset activity.** Everyone already has a session. Half read and half upload. Each person issues one request.

The tests use real Next.js handlers, CSV parsing, PostgreSQL transactions and rendered pages. A local stand-in for Supabase Auth accepts only synthetic logins and validates test sessions. It omits live password hashing, provider limits and hosted network delays. The test submits the server-rendered forms directly. It skips intervening dashboard navigation, client scripts and assets.

After each burst, the harness compares upload acknowledgements with committed IDs, owners, row counts, positions and exact CSV contents. It checks private page markers and verifies that a second account gets HTTP 404 for a newly uploaded dataset. It also checks both app processes and runs a fresh sign-in, upload and read. Only the read-only recovery probe retries on HTTP 503, at five-second intervals.

### Health checks under load

With the previous two-second Caddy health timeout, both app processes stayed alive but the health checks timed out waiting for connections during the 1,000-user sequence. All 1,000 sign-ins succeeded, 945 uploads committed, and only 60 users could immediately open their saved data. In the first 10,000-user sequence, 1,208 signed in, 431 saved and 70 opened the new dataset. A fresh login just after the mixed 10,000-user burst still received HTTP 503.

The self-hosted Caddy configuration now allows 20 seconds for a health probe to finish. The 24 connections per server, active request thresholds and three-second probe interval are unchanged. This gives queued probes time to finish. A server that accepts connections and then hangs may take longer to be marked unhealthy. Vercel does not run this Caddy configuration.

### Results with the 20-second health timeout

A user counts as finished only after completing every assigned step. The per-step columns show successes divided by attempts. The last column measures from the first request until the last response. The initial requests were issued over 57–126 ms at 1,000 users and 530–707 ms at 10,000 users.

| Users | Activity | Sign-ins | Uploads | Reads | Users finished | Users receiving 503 | Total time |
|---:|---|---:|---:|---:|---:|---:|---:|
| 1,000 | Sign in → upload → read | 1,000 / 1,000 | 1,000 / 1,000 | 1,000 / 1,000 | 1,000 | 0 | 19.22 s |
| 1,000 | Mixed | 500 / 500 | 250 / 250 | 250 / 250 | 1,000 | 0 | 4.86 s |
| 1,000 | Datasets | — | 500 / 500 | 500 / 500 | 1,000 | 0 | 6.14 s |
| 10,000 | Sign in → upload → read | 1,210 / 10,000 | 1,200 / 1,210 | 1,200 / 1,200 | 1,200 | 8,800 | 23.20 s |
| 10,000 | Mixed | 620 / 5,000 | 309 / 2,500 | 306 / 2,500 | 1,235 | 8,765 | 6.53 s |
| 10,000 | Datasets | — | 605 / 5,000 | 603 / 5,000 | 1,208 | 8,792 | 8.70 s |

At 1,000 users, the 95th percentile for sign-in was 4.29 s and the full sequence was 18.98 s. At 10,000 users, 8,790 sign-ins and another 10 uploads received HTTP 503. Among the 1,200 users who finished, the 95th percentile for the full sequence was 22.79 s. Only 12% finished. Both servers stayed online, but waiting times and rejections make a 10,000-person simultaneous launch unsuitable on this setup.

All 87,500 rows accepted across the three 1,000-user bursts and all 105,700 rows accepted across the three 10,000-user bursts matched the submitted data. No missing, duplicate, unacknowledged or wrong-owner uploads were found. The cross-account checks returned 404. All six first recovery probes succeeded. The post-burst checks including a fresh upload and isolation check finished within 388 ms of the last response, including database verification.

For the first release, verify real authentication, database connections and user-visible latency on an isolated staging deployment before inviting 1,000 concurrent users. Start with a small group and increase the number of active users in stages. Check error rates and latency at each step. Raising the local proxy limit alone would allow a longer queue without demonstrating more processing capacity.

## Dashboard-only bursts

These earlier dashboard measurements used the original two-second health timeout. A follow-up with the 20-second timeout served all 1,000 dashboards, evenly split between the two servers. The 95th percentile was 8.62 s and the last response arrived after 8.79 s. A fresh dashboard request succeeded four seconds after stopping one server.

| Dashboard burst | Correct responses | HTTP 503 with retry | Requests handled by A / B | p95 for successful responses | Time to last response |
|---|---:|---:|---:|---:|---:|
| 1,000 | 1,000 | 0 | 500 / 500 | 12.83 s | 13.12 s |
| 10,000 | 1,203 | 8,797 | 602 / 601 | 17.94 s | 18.42 s |

Each burst used one dashboard GET per synthetic account, dispatched together across loopback HTTP/2 connections with 100 streams per connection. The timer started before issuing the first stream. End-to-end times include queueing. No retry was attempted. Each successful response contained the expected private dataset label and account email. The harness rejected any response containing another fixture's private dataset label. Both bursts ended with a successful fresh dashboard request. After deliberately stopping one app process and waiting four seconds for health checks, a new request succeeded through the remaining process.

The app stayed available during the 1,000-request test, although dashboard latency was high. The second burst exceeded the configured limit. Caddy returned HTTP 503 with Retry-After set to five seconds for excess requests. An HTTP 503 means the request did not complete successfully. The test provides no guarantee that clients will retry. Do not automatically replay writes following a proxy timeout.

## Evaluation submissions

A separate test sent 1,000 simultaneous calls into the database admission function through a three-connection pool. Each owner submitted 20 cases. The application accepted 500 jobs and refused 500 at the global allowance of 10,000 cases. All decisions completed in 3.35 seconds. The test verified rollback of the user quota on rejection. Ten worker claims selected ten different jobs. This measures queue admission only. It did not run Groq.

If each of 1,000 people needs one 20-case evaluation on the same day, the budget must cover 20,000 cases. At the default 8 calls per minute, dispatch alone would take about 41 hours and 40 minutes. Check cost and provider capacity before increasing the allowance.

## What was tested

Two Next.js production processes used the same build and a temporary PostgreSQL 17.12 database on Windows. Each user had one dataset, two completed runs and 40 results. A local stand-in for the Supabase user endpoint provided synthetic verified identities. The 1,000-account fixture had 40,000 results and the 10,000-account fixture had 400,000. Caddy 2.11.9 routed requests using the [checked-in configuration](../deploy/Caddyfile). Only the loopback test used cleartext HTTP/2.

These are individual local measurements. They exclude the public internet, TLS, browser assets, live Supabase authentication, email, hosted database latency, sustained usage and AI inference. The two web processes and load balancer shared one computer. A host failure or a database outage could still take the service offline.

## Repeat the checks

Use Node 24, a local installation of Caddy and PostgreSQL binaries with initdb and pg_ctl. Set CADDY_BIN to the executable and PG_BIN to the PostgreSQL binary directory. The harness defaults to the ignored local tool directories on this Windows workspace. Leave loopback ports 3120–3122 (one more per extra `--instances`) and 55437 free. The auth burst connects from loopback addresses 127.10.x.y and 127.20.x.y. Windows and Linux route all of 127.0.0.0/8 to loopback; on macOS, add those addresses as lo0 aliases first. Run the tests one at a time under a regular operating system account.

```sh
npm ci
npm run build
npm test
npm run test:activity -- --smoke
npm run test:auth:smoke
npm run test:auth
npm run test:activity
npm run test:activity:10k
npm run test:burst
npm run test:headroom
node --import tsx tests/submissions.mjs
```

Each load test initializes a new temporary database and stops it afterward. The scripts target local fixture services only. No Supabase account or Groq key is needed.

The 20-user smoke check and the 1,000-user activity check fail if any request receives a busy response. The separate 10,000-user overload check allows explicit HTTP 503 responses with the expected retry message and header. A successful test exit means the assertions on response handling, data integrity and recovery passed. Check the `ok`, `busy` and `completed` counts in the JSON output to see how many users succeeded.

## Optional two-process deployment

For self-hosted staging, configure the hosted environment in the [README](../README.md) and use the same build and environment for both web processes. Run each command below under its own process supervisor. Keep the app ports private. Never set LOCAL_DEMO here.

```sh
npm start -- -H 127.0.0.1 -p 3121
npm start -- -H 127.0.0.1 -p 3122
npm run worker
caddy run --config deploy/Caddyfile
```

The default proxy address is loopback port 3120. Hosted sign-in requires HTTPS for secure cookies. For a public HTTPS endpoint set EW_SITE to the deployment domain and EW_BIND to the intended interface, configure DNS and verify certificate issuance. EW_WEB_A and EW_WEB_B select the two upstreams. A managed hosting platform such as Vercel uses its own routing. A repository Caddyfile alone does not enable load balancing on that platform.

[Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) selects the server with fewer requests, checks /healthz every three seconds, and allows 24 HTTP/1.1 connections per upstream. Extra requests wait at the proxy. At 1,100 outstanding requests per upstream (EW_MAX_ACTIVE) the proxy stops admitting more and answers HTTP 503 with Retry-After. EW_WEB_MORE adds further upstreams, separated by spaces. The liveness probe checks the process only. Monitor database availability, auth latency, queue age, rejected requests and worker errors separately.

Before public launch, repeat the checks on the actual deployment with two real private accounts and realistic staged traffic. Confirm that private URLs stay isolated, verify login and sign-out across replicas, and measure latency and queue wait under sustained traffic. Decide the acceptable response time and cost before increasing capacity.
