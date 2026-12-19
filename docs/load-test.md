# Launch checks for 1,000 accounts

The first release targets 1,000 registered accounts. This is a sizing goal. Registration is not capped automatically. The larger test is a separate overload check and changes no production setting.

## Local measurements

| Dashboard burst | Correct responses | HTTP 503 with retry | Requests handled by A / B | p95 for successful responses | Time to last response |
|---|---:|---:|---:|---:|---:|
| 1,000 | 1,000 | 0 | 500 / 500 | 12.83 s | 13.12 s |
| 10,000 | 1,203 | 8,797 | 602 / 601 | 17.94 s | 18.42 s |

Each burst used one dashboard GET per synthetic account, dispatched together across loopback HTTP/2 connections with 100 streams per connection. The timer started before issuing the first stream. End-to-end times include queueing. No retry was attempted. Each successful response contained the expected private dataset label and account email. The harness rejected any response containing another fixture's private dataset label. Both bursts ended with a successful fresh dashboard request. After deliberately stopping one app process and waiting four seconds for health checks, a new request succeeded through the remaining process.

The app stayed available during the 1,000-request test, although dashboard latency was high. The second burst exceeded the configured limit. Caddy returned HTTP 503 with Retry-After set to five seconds for excess requests. An HTTP 503 means the request did not complete successfully. The test provides no guarantee that clients will retry. Do not automatically replay writes following a proxy timeout.

## Evaluation submissions

A separate test sent 1,000 simultaneous calls into the database admission function through a three-connection pool. Each owner submitted 20 cases. The application accepted 500 jobs and refused 500 at the global allowance of 10,000 cases. All decisions completed in 3.35 seconds. The test verified rollback of the user quota on rejection. Ten worker claims selected ten different jobs. This measures queue admission only. It did not run Groq.

If each of 1,000 people needs one 20-case evaluation on the same day, the budget must cover 20,000 cases. At the current nominal 30 calls per minute, dispatch alone would take about 11 hours and 7 minutes. Check cost and provider capacity before increasing the allowance.

## What was tested

Two Next.js production processes used the same build and a temporary PostgreSQL 17.12 database on Windows. Each user had one dataset, two completed runs and 40 results. A local stand-in for the Supabase user endpoint provided synthetic verified identities. The 1,000-account fixture had 40,000 results and the 10,000-account fixture had 400,000. Caddy 2.11.9 routed requests using the [checked-in configuration](../deploy/Caddyfile). Only the loopback test used cleartext HTTP/2.

These are individual local measurements. They exclude the public internet, TLS, browser assets, live Supabase authentication, email, hosted database latency, sustained usage and AI inference. The two web processes and load balancer shared one computer. A host failure or a database outage could still take the service offline.

## Repeat the checks

Use Node 24, a local installation of Caddy and PostgreSQL binaries with initdb and pg_ctl. Set CADDY_BIN to the executable and PG_BIN to the PostgreSQL binary directory. The harness defaults to the ignored local tool directories on this Windows workspace. Leave loopback ports 3120–3122 and 55437 free. Run the tests one at a time under a regular operating system account.

```sh
npm ci
npm run build
npm test
npm run test:burst
npm run test:headroom
node --import tsx tests/submissions.mjs
```

Each load test initializes a new temporary database and stops it afterward. The scripts target local fixture services only. No Supabase account or Groq key is needed.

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