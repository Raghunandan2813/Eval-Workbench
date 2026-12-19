# Launch checks for 1,000 accounts

The first release targets 1,000 registered accounts. This is a sizing goal. Registration is not capped automatically. The larger test is a separate overload check and changes no production setting.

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

Use Node 24, a local installation of Caddy and PostgreSQL binaries with initdb and pg_ctl. Set CADDY_BIN to the executable and PG_BIN to the PostgreSQL binary directory. The harness defaults to the ignored local tool directories on this Windows workspace. Leave loopback ports 3120–3122 and 55437 free. Run the tests one at a time under a regular operating system account.

```sh
npm ci
npm run build
npm test
npm run test:activity -- --smoke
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

[Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) selects the server with fewer requests, checks /healthz every three seconds, and allows 24 HTTP/1.1 connections per upstream. Extra requests wait at the proxy. At approximately 600 outstanding requests per upstream the proxy restricts admission. The liveness probe checks the process only. Monitor database availability, auth latency, queue age, rejected requests and worker errors separately.

Before public launch, repeat the checks on the actual deployment with two real private accounts and realistic staged traffic. Confirm that private URLs stay isolated, verify login and sign-out across replicas, and measure latency and queue wait under sustained traffic. Decide the acceptable response time and cost before increasing capacity.
