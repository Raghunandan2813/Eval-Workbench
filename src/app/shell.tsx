"use client";

import { Menu } from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { MENU_COOKIE } from "./menu";

// Phones get the menu as a list under the top bar, closed until asked for.
// Wide screens keep it open, or as a row of icons once it's closed.
const PHONE = "(max-width: 760px)";
const YEAR = 60 * 60 * 24 * 365;

function watch(change: () => void) {
  const query = matchMedia(PHONE);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}
const onPhone = () => matchMedia(PHONE).matches;
// The server can't see the screen. CSS hides the menu on a phone anyway,
// so only the button's state waits for the browser.
const onServer = () => false;

export function Shell({
  closed,
  bar,
  nav,
  children,
}: {
  // The person's last choice on a wide screen, from the cookie.
  closed: boolean;
  bar: ReactNode;
  nav: ReactNode;
  children: ReactNode;
}) {
  const phone = useSyncExternalStore(watch, onPhone, onServer);
  const [wideOpen, setWideOpen] = useState(!closed);
  const [phoneOpen, setPhoneOpen] = useState(false);
  function toggle() {
    if (phone) return setPhoneOpen(!phoneOpen);
    setWideOpen(!wideOpen);
    // Kept for every page and visit. A phone's choice isn't kept, so the
    // menu never covers the page a phone opens next.
    const secure = location.protocol === "https:" ? "; secure" : "";
    document.cookie = `${MENU_COOKIE}=${wideOpen ? "closed" : "open"}; path=/; max-age=${YEAR}; samesite=lax${secure}`;
  }
  return (
    <>
      <header className="topbar">
        <button
          type="button"
          className="icon-button"
          aria-label="Main menu"
          aria-controls="main-menu"
          aria-expanded={phone ? phoneOpen : wideOpen}
          onClick={toggle}
        >
          <Menu aria-hidden />
        </button>
        {bar}
      </header>
      <div
        className="frame"
        data-menu={wideOpen ? "open" : "closed"}
        data-phone-menu={phoneOpen ? "open" : "closed"}
      >
        <nav
          id="main-menu"
          aria-label="Main menu"
          className="sidenav"
          // On a phone, a pick closes the menu so the new page is in view.
          onClick={(e) => {
            if ((e.target as Element).closest("a")) setPhoneOpen(false);
          }}
        >
          {nav}
        </nav>
        <main>{children}</main>
      </div>
    </>
  );
}
