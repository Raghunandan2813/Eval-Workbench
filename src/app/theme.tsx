"use client";

import { Moon, Sun } from "lucide-react";
import { useLayoutEffect, useSyncExternalStore } from "react";

// Light, dark, or as the device is set. The script in layout.tsx does the
// work and says so with a "theme" event.
const root = () => document.documentElement.dataset;
function watch(change: () => void) {
  addEventListener("theme", change);
  return () => removeEventListener("theme", change);
}

// The server can't know: it renders a light page.
export const useDark = () =>
  useSyncExternalStore(
    watch,
    () => root().theme === "dark",
    () => false,
  );

// The script itself. "Page not found" and error pages are drawn by the browser,
// where React leaves a script asleep, so a page without a look runs it here.
export function ThemeScript({ code }: { code: string }) {
  useLayoutEffect(() => {
    if (root().theme) return;
    const script = document.createElement("script");
    script.textContent = code;
    document.head.append(script);
  }, [code]);
  return <script dangerouslySetInnerHTML={{ __html: code }} />;
}

// A sun or a moon, with the browser's own list on top of it.
export function Theme() {
  return (
    <span className="icon-button theme">
      <Sun aria-hidden />
      <Moon aria-hidden />
      <select
        aria-label="Theme"
        title="Theme"
        defaultValue="system"
        ref={(list) => {
          if (list) list.value = root().pick ?? "system";
        }}
      >
        <option value="light">Light</option>
        <option value="dark">Dark</option>
        <option value="system">System</option>
      </select>
    </span>
  );
}
