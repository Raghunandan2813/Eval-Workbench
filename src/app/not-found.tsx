import type { Metadata } from "next";
import Link from "next/link";
import { Brand, Cat } from "./brand";

export const metadata: Metadata = { title: "Page not found · Eval Workbench" };

// Any address the app doesn't have, and any page that calls notFound(), such
// as a deleted run, shows this. Next.js's own page follows the computer's
// light or dark setting; this one keeps the app's own look. It is sent with
// every page, so it stays small, with no client code, and its cat loads only
// when it's seen.
export default function NotFound() {
  return (
    <main>
      <Link href="/" className="mb-8 flex justify-center">
        <Brand />
      </Link>
      <section className="panel mx-auto max-w-[480px] space-y-4 p-6 text-center sm:p-8">
        <div className="mx-auto max-w-[260px]">
          <Cat loading="lazy" />
        </div>
        <h1>Page not found</h1>
        <p>The link may be wrong, or what it pointed to was deleted.</p>
        <Link className="btn mx-auto w-fit" href="/">
          Go to home page
        </Link>
      </section>
    </main>
  );
}
