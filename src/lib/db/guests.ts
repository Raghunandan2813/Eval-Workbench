// The free try's rows: a visitor's dataset, moving it into an account at
// sign-in, and deleting old ones. ../guest.ts explains the free try.
import { sql } from "drizzle-orm";
import { guestExpiry, isGuestOwner } from "../guest";
import { GUEST_HOURS } from "../limits";
import { db, rows, type Database } from "./store";

export type GuestDataset = { id: string; name: string; createdAt: string };
const cutoff = (now: number) =>
  new Date(now - GUEST_HOURS * 3_600_000).toISOString();

// The visitor's free dataset, or null when there's none or it's older than
// the free try keeps. An old one waits for deleteExpiredGuests, so reading
// a page never writes.
export async function guestDataset(
  owner: string,
  conn: Database | null = db,
  now = Date.now(),
): Promise<GuestDataset | null> {
  if (!conn || !isGuestOwner(owner)) return null;
  const [d] = await rows<{
    id: string;
    name: string;
    createdAt: Date | string;
  }>(
    conn,
    sql`select id, name, created_at as "createdAt" from datasets
      where owner_id = ${owner} order by created_at desc, id desc limit 1`,
  );
  if (!d) return null;
  const createdAt = new Date(d.createdAt).toISOString();
  return guestExpiry(createdAt) > now ? { ...d, createdAt } : null;
}

// Move a visitor's free dataset and its runs into the account they signed
// in to. A dataset past its time isn't moved. The guest's usage counters
// stay behind, so moving uses none of the account's daily allowance.
export async function claimGuest(
  owner: string,
  user: string,
  conn: Database | null = db,
  now = Date.now(),
) {
  if (!conn || !isGuestOwner(owner) || isGuestOwner(user))
    return { datasets: 0, runs: 0 };
  const [moved] = await rows<{ datasets: number; runs: number }>(
    conn,
    sql`
    with sets as (
      update datasets set owner_id = ${user}
      where owner_id = ${owner} and created_at > ${cutoff(now)}::timestamptz
      returning id
    ), moved as (
      update runs set owner_id = ${user}
      where owner_id = ${owner} and dataset_id in (select id from sets)
      returning id
    )
    select (select count(*)::int from sets) as datasets,
      (select count(*)::int from moved) as runs`,
  );
  return moved;
}

// Delete free datasets older than the free try keeps, oldest first, with
// their runs, results and rows. One statement, so a dataset goes with all
// its rows or not at all. Guests' daily upload and run counters from
// earlier days go too: each guest is a new owner, so they would only pile
// up. Returns how many datasets were deleted.
export async function deleteExpiredGuests(
  conn: Database | null = db,
  { limit = 50, now = Date.now() } = {},
) {
  if (!conn) return 0;
  const today = new Date(now).toISOString().slice(0, 10);
  const deleted = await rows<{ id: string }>(
    conn,
    sql`
    with counters_gone as (
      delete from usage_limits
      where (starts_with("key", 'upload:guest:') or starts_with("key", 'run:guest:'))
        and right("key", 10) < ${today}
    ), doomed as (
      select id, owner_id from datasets
      where starts_with(owner_id, 'guest:')
        and created_at <= ${cutoff(now)}::timestamptz
      order by created_at limit ${limit}
    ), doomed_runs as (
      select r.id from runs r
      join doomed d on r.owner_id = d.owner_id and r.dataset_id = d.id
    ), results_gone as (
      delete from results where run_id in (select id from doomed_runs)
    ), runs_gone as (
      delete from runs where id in (select id from doomed_runs)
    ), extras_gone as (
      delete from case_extras where case_id in (
        select c.id from cases c join doomed d on c.dataset_id = d.id)
    ), cases_gone as (
      delete from cases where dataset_id in (select id from doomed)
    )
    delete from datasets where id in (select id from doomed) returning id`,
  );
  return deleted.length;
}

// Each server process deletes old free datasets at most every 10 minutes,
// after a response, so visits never wait for it and add few writes.
const SWEEP_MS = 10 * 60_000;
let lastSweep = 0;
export function sweepGuestsSometimes(
  conn: Database | null = db,
  now = Date.now(),
) {
  if (!conn || now - lastSweep < SWEEP_MS) return;
  lastSweep = now;
  return deleteExpiredGuests(conn, { now }).then(
    () => {},
    () => {},
  );
}
