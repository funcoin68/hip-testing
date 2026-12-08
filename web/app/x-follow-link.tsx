// Shared X (Twitter) follow link (HIP-93) — X logo glyph + handle, opens in
// a new tab. Server-safe: no hooks, no "use client". Single source for the
// URL so every placement stays in sync.

export const X_URL = 'https://x.com/oddsbuddy_us';

export default function XFollowLink({ label = '@oddsbuddy_us' }: { label?: string }) {
  return (
    <a
      href={X_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="ws-xlink"
      aria-label="WhaleSonar on X"
    >
      <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
        <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
      </svg>
      {label}
    </a>
  );
}
