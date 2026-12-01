import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Analytics } from "@vercel/analytics/next";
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
        {children}
        <Analytics />
      </body>
    </html>
  );
}
