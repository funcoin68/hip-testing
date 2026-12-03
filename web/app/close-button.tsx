'use client';

// HIP-103: close (X) control for the legal pages. Reuses the app's existing
// .ws-x close-button class/glyph (see the drawer ✕ in page.tsx). Goes back
// through browser history when the user arrived via in-app navigation, and
// routes to '/' on a direct load — the decision lives in lib/nav-history.

import { usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { createNavHistory } from '@/lib/nav-history';

// Module scope = one counter per SPA session; it survives soft navigations.
const navHistory = createNavHistory();

// Mounted once in the root layout so the counter observes the initial load
// and every soft navigation app-wide.
export function NavTracker() {
  const pathname = usePathname();
  useEffect(() => {
    navHistory.track(pathname);
  }, [pathname]);
  return null;
}

export default function CloseButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      className="ws-x"
      aria-label="Close"
      onClick={() => (navHistory.shouldGoBack() ? router.back() : router.push('/'))}
    >
      ✕
    </button>
  );
}
