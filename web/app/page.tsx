import { games } from "./whale-data";
import type { Game, WhaleTrade } from "./whale-data";

// Static mockup page (HIP-42): renders entirely from the hardcoded dataset
// in ./whale-data. No 'use client', no fetch, no external requests.

function formatUsd(amount: number): string {
  return `$${amount.toLocaleString("en-US")}`;
}

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
}

function formatStart(epochMs: number): string {
  return new Date(epochMs).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
    timeZoneName: "short",
  });
}

function StatusBadge({ game }: { game: Game }) {
  if (game.status === "live") {
    return (
      <span className="badge live">
        <span className="dot" />
        Live{game.clock ? ` · ${game.clock}` : ""}
      </span>
    );
  }
  if (game.status === "final") {
    return <span className="badge plain">Final</span>;
  }
  return <span className="badge plain">Upcoming</span>;
}

function TradeRow({ trade, game }: { trade: WhaleTrade; game: Game }) {
  const team = trade.side === "away" ? game.away : game.home;
  const preGame = trade.time < game.scheduledStart;
  return (
    <tr>
      <td className={preGame ? "pre" : undefined}>{formatTime(trade.time)}</td>
      <td>
        <span className={`side ${trade.side}`}>
          {team} ({trade.side})
        </span>
      </td>
      <td className="num">{formatUsd(trade.amount)}</td>
      <td className="num">{trade.price}¢</td>
    </tr>
  );
}

function GameSection({ game }: { game: Game }) {
  return (
    <section className="game" aria-label={`${game.away} at ${game.home}`}>
      <div className="game-head">
        <span className="matchup">
          {game.away} <span className="sep">@</span> {game.home}{" "}
          {game.awayScore !== undefined && game.homeScore !== undefined && (
            <span className="score">
              {game.awayScore}–{game.homeScore}
            </span>
          )}
        </span>
        <StatusBadge game={game} />
        <span className="badge plain">{game.league}</span>
        <span className="start">Scheduled {formatStart(game.scheduledStart)}</span>
      </div>
      <table className="tape">
        <thead>
          <tr>
            <th>Time (UTC)</th>
            <th>Side</th>
            <th className="num">Amount</th>
            <th className="num">Price</th>
          </tr>
        </thead>
        <tbody>
          {game.trades.map((trade) => (
            <TradeRow key={trade.id} trade={trade} game={game} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

export default function Home() {
  return (
    <div className="app">
      <header>
        <div className="brand">
          WHALE<span>SONAR</span>
        </div>
        <span className="sample-badge">Sample data</span>
      </header>
      <main className="wrap">
        <section className="hero">
          <span className="label">Whale trade radar · Kalshi sports markets</span>
          <h1>
            See <span className="c">when</span> whale trades happen and{" "}
            <span className="a">how much</span> they move — game by game.
          </h1>
          <p>
            Large fills on Kalshi event markets, organized into a per-game whale
            tape: away-team money above the line, home-team money below it,
            pre-game separated from post-start. This page renders a static
            placeholder dataset.
          </p>
        </section>
        {games.map((game) => (
          <GameSection key={game.id} game={game} />
        ))}
        <p className="foot">Placeholder sample data — static mockup, no live feed</p>
      </main>
    </div>
  );
}
