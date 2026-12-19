import "@fontsource-variable/inter";
import "./globals.css";
export const metadata = { title: "Eval Workbench" };
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
