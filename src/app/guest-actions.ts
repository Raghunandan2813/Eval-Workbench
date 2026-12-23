"use server";
import { after } from "next/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { account, clientAddress, cookieBase } from "@/lib/auth";
import { guestGate } from "@/lib/attempts";
import { guestDataset, sweepGuestsSometimes } from "@/lib/db/guests";
import { db, storeTable } from "@/lib/db/store";
import {
  GUEST_COOKIE,
  guestAccess,
  guestOwner,
  newGuestToken,
} from "@/lib/guest";
import {
  GUEST_FILE_LIMIT,
  GUEST_HOURS,
  GUEST_MAX_BYTES,
  GUEST_MAX_ROWS,
} from "@/lib/limits";
import { submissionId } from "@/lib/submission";
import { csvRecords, parseTable } from "@/lib/table";

const more = "Create an account or sign in to add more datasets.";

// The landing page's free try: one CSV with your app's answers, without an
// account. The dataset page then grades it instantly, as for an account.
// lib/guest.ts explains the cookie and the limits.
export async function tryUpload(_: string, form: FormData) {
  if (!db) return "The free try needs the hosted workspace.";
  // A page left open from before signing in: use the account's upload.
  if (await account()) redirect("/datasets/new");
  const file = form.get("file");
  if (
    !(file instanceof File) ||
    !/\.csv$/i.test(file.name) ||
    file.size > GUEST_MAX_BYTES
  )
    return `Choose a CSV file up to ${GUEST_FILE_LIMIT}.`;
  const nonce = z.uuid().safeParse(form.get("submission"));
  if (!nonce.success) return "Refresh the page before uploading.";
  // The name is optional here: the file's name, cut to 80 characters
  // without splitting one.
  const name = Array.from(
    String(form.get("name") || "").trim() ||
      file.name.replace(/\.csv$/i, "").trim() ||
      "Free dataset",
  )
    .slice(0, 80)
    .join("")
    .trim();
  if (name.includes("\0") || !name.isWellFormed())
    return "Use a dataset name without control characters.";
  const text = await file.text();
  // Header plus 200 rows. Counted before the full parse reads every row.
  if (csvRecords(text, GUEST_MAX_ROWS + 2) > GUEST_MAX_ROWS + 1)
    return `The free try takes up to ${GUEST_MAX_ROWS} rows. Create an account to upload up to 10,000.`;
  let table;
  try {
    table = parseTable(file.name, text, form.get("roles"));
  } catch (e) {
    return (e as Error).message;
  }
  const { columns, rows } = table;
  if (!columns?.outputs.length)
    return "Mark the column with your app's answers as Output to grade. The free try grades answers you already have.";
  if (rows.length > GUEST_MAX_ROWS)
    return `The free try takes up to ${GUEST_MAX_ROWS} rows. Create an account to upload up to 10,000.`;
  const content = [name, columns, rows];
  const jar = await cookies();
  const kept = guestOwner(jar.get(GUEST_COOKIE)?.value);
  const existing = kept && (await guestDataset(kept));
  if (existing) {
    // A retry of an upload that was saved opens it again.
    if (existing.id === submissionId("d", kept, nonce.data, content))
      redirect("/datasets/" + existing.id);
    return "You already have a free dataset. " + more;
  }
  // Each free dataset gets a new owner, so an old one that is waiting to
  // be deleted never shows up next to it.
  const token = newGuestToken();
  const owner = guestOwner(token)!;
  const id = submissionId("d", owner, nonce.data, content);
  const gate = await guestGate(await clientAddress());
  if ("refused" in gate)
    return gate.refused === "client"
      ? "This network has used today's free tries. Try again tomorrow, or create an account."
      : "Today's free tries are used up. Try again tomorrow, or create an account.";
  const saved = await storeTable(
    owner,
    { id, name, createdAt: new Date().toISOString() },
    { columns, rows },
    db,
    guestAccess,
  ).catch(() => null);
  if (!saved) {
    await gate.release().catch(() => {});
    // false: another upload from this visitor took today's only slot.
    return saved === null
      ? "Could not confirm the upload. Try again."
      : "You already have a free dataset. " + more;
  }
  jar.set(GUEST_COOKIE, token, { ...cookieBase, maxAge: GUEST_HOURS * 3600 });
  after(() => sweepGuestsSometimes());
  redirect("/datasets/" + id);
}
