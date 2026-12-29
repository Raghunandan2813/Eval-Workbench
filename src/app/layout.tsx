import type { Metadata } from "next";
import "./globals.css";
import { configuredSite } from "@/lib/site";
import { ThemeScript } from "./theme";
const site = configuredSite();
// Search results and link previews show this, with opengraph-image.jpg.
export const metadata: Metadata = {
  metadataBase: site ? new URL(site) : null,
  title: "Eval Workbench",
  description:
    "Eval Workbench compares your chatbot’s replies with the answers you expect. Spot mistakes on either side. Try it with a CSV, no account needed.",
};
// The look: the one picked in theme.tsx, or else the device's. This runs before
// the page first shows, so a dark page never flashes light. A pick counts from
// the first moment: it is read ahead of React, which sets the list afresh when
// it starts. Another tab follows, and so does a page from before the pick that
// Back shows again. A phone's browser bar takes the page's colour too. Where
// the browser can, the old look fades into the new one; a quick second pick
// cuts that short, which is no error. In a browser that keeps nothing, a pick
// lasts as long as the page.
const theme = `{
  const root = document.documentElement;
  const night = matchMedia("(prefers-color-scheme: dark)");
  const bar = document.head.appendChild(document.createElement("meta"));
  bar.name = "theme-color";
  let pick;
  const show = () => {
    try {
      pick = localStorage.getItem("theme") ?? pick;
    } catch {}
    if (pick !== "light" && pick !== "dark") pick = "system";
    const dark = pick === "dark" || (pick === "system" && night.matches);
    root.dataset.pick = pick;
    root.dataset.theme = dark ? "dark" : "light";
    bar.content = dark ? "#191916" : "#faf8ef";
    for (const list of document.querySelectorAll(".theme select"))
      list.value = pick;
    dispatchEvent(new Event("theme"));
  };
  show();
  night.addEventListener("change", show);
  addEventListener("storage", show);
  addEventListener("pageshow", (e) => e.persisted && show());
  const read = ({ target }) => {
    if (!target.matches(".theme select")) return;
    pick = target.value;
    try {
      localStorage.setItem("theme", pick);
    } catch {}
    if (document.startViewTransition)
      document.startViewTransition(show).ready.catch(() => {});
    else show();
  };
  addEventListener("input", read, true);
}`;
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <ThemeScript code={theme} />
      </head>
      <body>{children}</body>
    </html>
  );
}
