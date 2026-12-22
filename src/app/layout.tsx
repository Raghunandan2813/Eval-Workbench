import type { Viewport } from "next";
import "@fontsource-variable/inter";
import "./globals.css";
export const metadata = { title: "Eval Workbench" };
// The dark look: native controls and a phone's browser bar match it.
export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#1d1e21",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
