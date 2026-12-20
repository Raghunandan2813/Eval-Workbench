"use client";

import Link, { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import { type ComponentProps, useState, useTransition } from "react";

export function Progress() {
  return (
    <span className="navigation-progress" role="status">
      <span className="sr-only">Loading…</span>
    </span>
  );
}

function LinkProgress() {
  const { pending } = useLinkStatus();
  return pending ? <Progress /> : null;
}

export function WorkspaceLink({
  children,
  ...props
}: ComponentProps<typeof Link>) {
  return (
    <Link {...props}>
      {children}
      <LinkProgress />
    </Link>
  );
}

// Jump to a page of cases without reloading the whole document. Without
// JavaScript the form still submits as an ordinary GET request.
export function PageJump({
  path,
  params,
  page,
  last,
}: {
  path: string;
  params: Record<string, string>;
  page: number;
  last: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <form
      action={path}
      method="get"
      aria-busy={pending}
      onSubmit={(e) => {
        e.preventDefault();
        const next = String(new FormData(e.currentTarget).get("page"));
        if (pending || next === String(page)) return;
        startTransition(() =>
          router.push(
            path + "?" + new URLSearchParams({ ...params, page: next }),
          ),
        );
      }}
    >
      {Object.entries(params).map(([name, value]) => (
        <input type="hidden" key={name} name={name} value={value} />
      ))}
      <label>
        Page{" "}
        <input
          key={page}
          type="number"
          name="page"
          min={1}
          max={last}
          defaultValue={page}
          required
        />{" "}
        of {last}
      </label>
      <button className="secondary" disabled={pending}>
        {pending ? "Opening…" : "Go"}
      </button>
      {pending && <Progress />}
    </form>
  );
}

export function CompareForm({
  first,
  second,
  options,
}: {
  first: string;
  second: string;
  options: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [a, setA] = useState(first);
  const [b, setB] = useState(second);
  const unchanged = a === first && b === second;
  const pick = (
    name: "a" | "b",
    value: string,
    change: (id: string) => void,
  ) => (
    <label>
      {name === "a" ? "A · Before" : "B · After"}
      <select
        name={name}
        value={value}
        disabled={pending}
        onChange={(e) => change(e.target.value)}
      >
        {options.map((x) => (
          <option key={x.id} value={x.id}>
            {x.label}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <form
      className="panel picks"
      action="/compare"
      aria-busy={pending}
      onSubmit={(e) => {
        e.preventDefault();
        if (pending || unchanged) return;
        startTransition(() =>
          router.push("/compare?" + new URLSearchParams({ a, b }), {
            scroll: false,
          }),
        );
      }}
    >
      {pick("a", a, setA)}
      {pick("b", b, setB)}
      <button
        disabled={pending || unchanged}
        title={unchanged ? "Already showing these runs" : undefined}
      >
        {pending ? "Comparing…" : "Compare"}
      </button>
      {pending && <Progress />}
    </form>
  );
}
