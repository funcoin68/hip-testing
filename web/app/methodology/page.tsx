import type { Metadata } from "next";
import CloseButton from "../close-button";

export const metadata: Metadata = {
  title: "Methodology · WhaleSonar",
  description:
    "Where WhaleSonar's trade data comes from, how it is collected in real time, and how a whale trade is defined.",
};

export default function MethodologyPage() {
  return (
    <main className="ws-legal">
      <CloseButton />
      <h1>Methodology</h1>

      <h2>Data source</h2>
      <p>
        All trade data shown on WhaleSonar comes from Kalshi&apos;s public API
        / trade feed. We do not use third-party resellers, screenshots, or
        manually entered data — every trade you see is a trade reported by
        Kalshi itself.
      </p>

      <h2>Collection method</h2>
      <p>
        Trades are streamed to us in real time via Kalshi&apos;s websocket.
        Each trade is pushed to our ingest service the moment it executes on
        Kalshi, so there are no batch pulls or scheduled imports involved in
        collecting trade data.
      </p>

      <h2>Latency</h2>
      <p>
        Because trade data is streamed in real time via Kalshi&apos;s
        websocket, latency is minimal: a trade is typically visible on
        WhaleSonar within seconds of executing. The trade is broadcast from
        Kalshi&apos;s websocket to our ingest service and then pushed live to
        your browser over the realtime feed, with no intermediate storage
        step adding delay.
      </p>

      <h2>Whale definition</h2>
      <p>
        A trade is classified as a whale when both of the following are true:
      </p>
      <ul>
        <li>
          Its notional value (contract count × price) is strictly above
          $2,499 — a trade worth exactly $2,499 is not a whale; and
        </li>
        <li>
          Its taker-side price is below $0.90 — trades priced at or above
          $0.90 are never whales, regardless of size. The taker-side price is
          the yes price for a yes taker and the no price for a no taker.
        </li>
      </ul>
    </main>
  );
}
