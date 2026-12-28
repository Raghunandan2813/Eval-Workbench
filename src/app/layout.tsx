import type { Metadata, Viewport } from "next";
import "./globals.css";
const site = process.env.SITE_URL ?? "";
// Search results and link previews show this, with opengraph-image.jpg.
export const metadata: Metadata = {
  metadataBase: URL.canParse(site) ? new URL(site) : null,
  title: "Eval Workbench",
  description:
    "Eval Workbench compares your chatbot’s replies with the answers you expect. Spot mistakes on either side. Try it with a CSV, no account needed.",
};
// Native controls and a phone's browser bar match the cream page.
export const viewport: Viewport = {
  colorScheme: "light",
  themeColor: "#faf8ef",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
