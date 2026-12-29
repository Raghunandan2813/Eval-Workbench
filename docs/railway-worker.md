# Run the worker on Railway

The worker runs evaluations in the background. It is moving from a Vercel daemon to Railway, because Vercel's free plan stops daemons after about 17 days each month. Railway keeps it running all month.

The website doesn't change. Railway builds the same image (`Dockerfile.worker`) and connects to the same database. Several workers can run at once: each run is claimed by one worker at a time. So the Vercel and Railway workers can overlap safely during the move.

## Cost

| Item | Per month |
| --- | --- |
| Railway Hobby plan, includes $5 of use | $5 |
| The worker's own use (about 110 MB of memory, almost no CPU) | about $1–2, inside the $5 |

In Railway, open **Usage** and set a hard limit of $10, the lowest Railway allows. Set an email alert at $5 too. At the hard limit Railway stops the worker, so the bill can't run away.

## Set up once

1. In Railway, choose **New project**, then **Empty project**. Choose **Create**, then **Empty service**, and name it `worker`.
2. Open **Variables**, then **Raw Editor**, and paste the lines below.
   - Copy each value from Vercel: **Settings → Environment Variables**, Production.
   - Leave out any name Vercel doesn't have.
   - If Vercel hides a value, copy it from your private `.env.local`, which holds the same production values. Its `DATABASE_URL` ends with `sslrootcert=.local/prod-ca-2021.crt`, a file that exists only on your computer. Change that part to `sslrootcert=certs/prod-ca-2021.crt`. The image has the same certificate at that path.

   ```sh
   RAILWAY_DOCKERFILE_PATH=Dockerfile.worker
   RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60
   DATABASE_URL=
   PROVIDER_KEY_ENCRYPTION_KEY=
   GROQ_API_KEY=
   GEMINI_API_KEY=
   MODEL_CALLS_PER_MINUTE=
   GEMINI_CALLS_PER_MINUTE=
   GEMINI_DECISION_CALLS_PER_MINUTE=
   WORKER_CONCURRENCY=
   WORKER_SCOPE=
   WORKER_CACHE_MB=
   ```

   - The first two lines are Railway settings. The first builds the worker image. The second gives a stopping worker 60 seconds to finish the calls it has started.
   - `PROVIDER_KEY_ENCRYPTION_KEY` and the three `*_PER_MINUTE` limits must match Vercel exactly. With a different key, the worker can't read saved personal keys or chatbot keys. With different limits, the two workers would pace calls differently.
   - The worker needs nothing else. The Supabase keys, `SITE_URL` and `WORKER_MONITOR_TOKEN` stay on Vercel only.
   - Optional: `AI_MONTHLY_USD`, `OPENAI_CALLS_PER_MINUTE` and `ANTHROPIC_CALLS_PER_MINUTE`, only if Vercel has them, with the same values. The first is each account's monthly limit for OpenAI and Claude calls. Without them, both use $20 and 60 calls a minute.
   - Optional: `WORKER_LISTEN_URL` makes a new run or review start at once instead of within about a second. Use the `DATABASE_URL` value with `:6543` changed to `:5432`. Port 5432 is Supabase's session pooler, which allows the listening connection.
3. Open **Settings**:
   - **Source:** connect the GitHub repository `Raghunandan2813/Eval-Workbench`. Use the branch `v2-railway-worker` for the first test, and `main` after this pull request is merged.
   - **Region:** EU West (Amsterdam). The database is in Ireland (`eu-west-1`), and this is Railway's closest region.
   - **Replicas:** 1. **Serverless:** off. **Public networking:** don't add a domain, because the worker has no web page.
   - **Restart policy:** keep **On Failure** while on the trial. After subscribing to Hobby, change it to **Always**.
   - Optional after subscribing: set **Replica limits** to 1 vCPU and 1 GB of memory. That's about ten times what the worker uses.
4. Click **Deploy**. The first build takes a few minutes.

## Check that it works

1. Open the deployment's logs. They should show:

   ```text
   Worker started: scope all, up to 2 model calls at once.
   Connected to the database. Waiting for runs.
   ```

   With `WORKER_LISTEN_URL` set, they also show `Instant wake-up is on.`

2. On the live site, start one small model run and one chatbot run. Both should finish as usual. While the Vercel worker still runs, either worker may take a run, and that's fine.

## Finish the move

1. Merge this pull request. Then, in Railway, change the branch to `main`. After that, every merge to main redeploys the worker:
   - Calls already started get 60 seconds to finish.
   - Anything left over is picked up again within about 4 minutes, or 5 for a group on an OpenAI or Claude model.
2. After a day of normal runs, a second pull request removes the `daemons` block from `vercel.json`. Then only Railway runs the worker, and Vercel stops building the 370 MB worker image on every push.
3. Check again with one model run and one chatbot run. If they stay queued, revert that pull request, and the Vercel worker comes back with the next deploy.
4. Subscribe to Hobby before the trial ends, then set the restart policy to **Always**.

## If something is wrong

The log never shows passwords, addresses or run content. It shows only short codes like the ones below.

| What you see | What it means | What to do |
| --- | --- | --- |
| A Railpack build, or `next start` in the log | Railway didn't use the worker image | Add `RAILWAY_DOCKERFILE_PATH=Dockerfile.worker` |
| `Worker requires DATABASE_URL and a workspace provider key…` | Variables are missing | Add `DATABASE_URL` and the keys |
| `Cannot read the run queue (28P01)` | The database password is wrong | Copy `DATABASE_URL` again |
| `(ENOTFOUND)`, `(ECONNREFUSED)` or `(CONNECT_TIMEOUT)` | The address or port is wrong | Copy `DATABASE_URL` again |
| `(ENETUNREACH)` | The address works only over IPv6 (`db.<project>.supabase.co`) | Use the pooler address from Vercel, or turn on **Settings → Networking → Outbound IPv6** |
| A crash with `ENOENT` and a `.crt` file, before `Worker started` | `DATABASE_URL` points to a certificate file the image doesn't have | Change the end of `DATABASE_URL` to `sslrootcert=certs/prod-ca-2021.crt` |
| `(42P01)` or `(42703)` | Tables are missing or out of date | It's the wrong database, or a migration isn't applied |
| `Instant wake-up is off…` | The optional wake-up didn't connect | Fix or remove `WORKER_LISTEN_URL`. Runs still work. |
| A run fails with "The saved chatbot key could not be read" or "Your … key is no longer available" | `PROVIDER_KEY_ENCRYPTION_KEY` differs from Vercel | Copy it again from Vercel. Don't ask users to re-enter their keys. |
