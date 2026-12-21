# Launching WorkBench with 500 accounts

WorkBench uses one registration limit for the entire Supabase Auth project. Self-hosted copies with a separate database have separate limits. All web deployments connected to the same database share its registration count and daily case budget.

## Deployment order

1. Use a dedicated WorkBench Supabase project. Back up the database and rehearse the upgrade on staging. Check the current population with `select count(*) from auth.users where deleted_at is null;`. Existing accounts count, including administrators, disabled accounts and pending email confirmations. If the count exceeds 500, the installer aborts without removing users.
2. If the database already has the baseline and provider-key migrations, run [0002_dataset_imports.sql](../drizzle/0002_dataset_imports.sql) once. New databases can follow the schema setup in the [README](../README.md#multi-user-staging). Check for the new column before rolling out the web app.
3. Run the entire [Supabase account limit installer](../deploy/supabase-account-limit.sql) in the dedicated project's SQL editor. This step is separate from Drizzle. It briefly locks Auth writes to initialize the count. The trigger runs inside each account creation or deletion transaction, including Google and email registrations. Supabase documents how [Auth triggers can affect registration](https://supabase.com/docs/guides/auth/managing-user-data). Test with a dedicated staging project before production.
4. Verify the count and trigger using the queries below. Deploy the updated continuous worker, then the web app. Drain older web instances before sending traffic to the new version. No new Vercel environment variables are required.
5. In staging, verify a fresh email account, confirmation, Google sign-in, a returning account and access denial for somebody else's dataset. Test the final slot using a small test-only limit and synthetic accounts. Verify that a rejected sign-up leaves the count unchanged and deleting an account frees a slot. Avoid lowering the production limit for this exercise.

```sql
select key, used from public.usage_limits
where key in ('accounts:limit', 'accounts:total');

select tgname, tgenabled from pg_trigger
where tgrelid = 'auth.users'::regclass and tgname = 'workbench_account_limit';
```

The initial limit should be 500, the total should match the live account count and the trigger should be enabled (`O`). Never manually edit the total or delete the two account keys during quota cleanup. Reapplying the installer recounts accounts and preserves the configured limit. Signing out, changing a password or linking an identity to an existing account does not release a slot. Hard or soft deletion releases one. Removing a previously soft-deleted user does not release a second slot.

## Raising the limit

For example, after testing capacity for 1,000 accounts, run this once as the database administrator. Replace 1000 with the new target. The update only raises the cap. A successful change returns the new value and takes effect after commit without a deployment.

```sql
update public.usage_limits
set used = 1000
where key = 'accounts:limit' and used < 1000
returning used as account_limit;
```

This changes registration only. For each larger launch, check the following separately.

- **Daily cases.** Multiply active users by runs per day and questions per run. At 500 users, two 20-question runs each need 20,000 cases daily. At 1,000 users the same activity needs 40,000. A 2,001-row run consumes 2,001 cases even when grouped. Keep any limit increase within the operating budget.
- **Provider capacity.** Measure actual requests and tokens per run, including retries. Check requests per minute, tokens per minute and daily limits per provider project. Increasing `WORKER_CONCURRENCY` or adding worker processes can only help when the provider and database have headroom. Several keys may share one provider project.
- **Worker latency.** Measure admission, queue delay, first visible answer and completion separately. With 500 single-call jobs and 10 concurrent slots, 485 ms per call alone takes at least 24.25 seconds to finish all jobs. Measure real provider latency in staging. Increase concurrency gradually and watch for throttling.
- **Database and web traffic.** Check pool utilization, queue age, response times, memory and errors under representative load. Each worker uses the existing query pool and at most one background import at a time. The optional listener uses an additional session. Measure sign-in and upload throughput separately from inference.

## Saved uploads and retries

Uploads above 500 rows are validated in full, then saved as a compact pending array on the private dataset. The threshold is independent of the account limit. Up to 10,000 questions per dataset are supported. Users can preview the data immediately. A worker converts one pending array at a time to indexed case rows in an atomic transaction. Starting an evaluation prioritizes that dataset if it is still pending. A failed import rolls back, leaving the original data available. Monitor the backlog and check whether the oldest item keeps moving.

```sql
select count(*) as pending_imports, now() - min(created_at) as oldest_wait
from public.datasets where pending_cases is not null;
```

Retrying an identical submission from the same form reuses the original run or dataset. Opening a new form creates a fresh submission. After an ambiguous connection failure, check the saved list before opening a new form.

For an application rollback, pause new uploads and let the updated worker clear the backlog first. An older build cannot display pending rows. Leave the additive column in place. In an Auth incident, an administrator can disable the cap by removing only `workbench_account_limit` from `auth.users` and removing its two counter rows in one transaction. This reopens registration. Reinstall the trigger to restore the cap.

## Local V1.1 results

The production build and all 59 automated tests passed. Each row is a separate experiment on one machine with disposable PostgreSQL. Web tests ran through Caddy with two Next.js processes and a simulated Auth service. These timings exclude hosted services and do not predict production latency.

| Experiment | Observed result |
|---|---|
| Account 500 | Of 12 concurrent inserts competing for one place, one succeeded. An existing user signed in at capacity. Deletion, rollback, reinstallation and raising the cap to 501 worked. |
| Concurrent and delayed form replays | The same form returned the same URL and spent quota once. A fresh form with the same settings created a new record. |
| 500 sign-ins, 50-row uploads and private reads | All 500 completed. The 95th percentile for all three steps together was 10.43 seconds. |
| 500 simultaneous 2,001-row uploads | All 500 accepted, zero busy responses. The 95th percentile for acknowledgement was 5.99 seconds. Background indexing finished after 53.27 seconds. All 1,000,500 rows matched their owners and expected data. Sampled private previews worked before and after indexing. |
| Running those 2,001-row datasets under a test budget of 20,000 cases | 9 runs admitted, 491 blocked by the budget as expected. All 18,009 admitted cases completed in 27 simulated requests. |
| 500 simultaneous 20-question evaluations with 10 slots | 10,000 unique results. The 95th percentile for saving the last answer was 27.76 seconds. |
| Same workload with 32 slots | 10,000 unique results. The 95th percentile for saving the last answer was 10.10 seconds. |
| One 10,000-question dataset | All 10,000 answers saved using 10 simulated Decision 2 requests. |

The 20-question tests called the admission code directly for 500 existing users. The timer included admission, queueing and saving, sampled every 100 ms. Each user needed one simulated 485 ms request. The test allowed 2,000 requests per minute to isolate worker performance. Real provider quotas, UI refresh and the deployed worker configuration can add significant time. No live quota was consumed. Neither test changed the deployed settings.

## Repeatable local checks

Use Node 24, Caddy and PostgreSQL as described in [local setup](load-test.md). Run one test at a time. Each integration check uses a disposable local database. The capacity test uses a minimal Auth table and simulated provider, so hosted email delivery and Google callbacks still require staging.

```powershell
npm run build
node --import tsx --test --test-concurrency=2 tests/*.test.ts
npm run test:accounts
npm run test:activity
npm run test:uploads
npm run test:runs
npm run test:runs -- --wide
npm run test:dataset:10k -- --decisions
```
