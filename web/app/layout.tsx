import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Analytics } from "@vercel/analytics/next";
import Link from "next/link";
import { NavTracker } from "./close-button";
import XFollowLink from "./x-follow-link";
import "./globals.css";

export const metadata: Metadata = {
  title: "WhaleSonar · Whale Trade Radar",
  description:
    "WhaleSonar — timing and size of whale trades on Kalshi prediction markets, event by event.",
  icons: { icon: [{ url: "/whale-logo.png", type: "image/png", sizes: "64x64" }] },
};

export const viewport: Viewport = {
  themeColor: "#050810",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <NavTracker />
        {children}
        <footer className="ws-footer">
          <Link href="/terms">Terms of Service</Link>
          <Link href="/privacy">Privacy Policy</Link>
          <Link href="/methodology">Methodology</Link>
          <XFollowLink />
        </footer>
        <Analytics />
      </body>
    </html>
  );
}
