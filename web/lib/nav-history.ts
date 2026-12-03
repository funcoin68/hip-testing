// HIP-103: session counter of App-Router pathname changes. Initial load
// counts once; each soft navigation adds one. count > 1 means the user
// arrived via in-app navigation, so history.back() stays on-site; count <= 1
// (direct load, or arrival from an external referrer) means the close
// control must route to '/' instead — window.history.length is unsafe here
// because it counts off-site entries too.

export type NavHistory = {
  track(pathname: string): void;
  shouldGoBack(): boolean;
};

export function createNavHistory(): NavHistory {
  let count = 0;
  let last: string | null = null;
  return {
    track(pathname: string) {
      // Re-counting the same pathname (React StrictMode double-effects in
      // dev) must not inflate the counter.
      if (pathname === last) return;
      last = pathname;
      count += 1;
    },
    shouldGoBack() {
      return count > 1;
    },
  };
}
