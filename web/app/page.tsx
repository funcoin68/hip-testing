'use client';

// WhaleSonar mockup (HIP-42 v2) — full interactive UI in one client page.
// Data: NBA/NFL/CFB league tabs load real kalshi_events rows via the
// kalshi-events edge function (HIP-60); per-game home/away whale volume is
// real (HIP-77: the events' stored whale volume columns, served rounded to
// 2dp) and the per-trade whale tape is real too (HIP-81: fetched per event
// from the event-whale-trades edge function on expansion, cached 20s).
// Auth: real
// Google OAuth (HIP-49) — sign-in starts at the app's own /auth/google
// route; Google redirects back to /auth/callback, which mints the session
// cookie (httpOnly), read via /api/me and cleared via /api/logout.

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { fetchEventWhaleTradesCached, getCachedEventWhaleTrades } from '@/lib/event-whale-trades';
import { mapEspnStatus, type GameStatus } from '@/lib/espn-status';
import {
  fetchEarningsEventsCached,
  getCachedEarningsEvents,
  type EarningsEventItem,
} from '@/lib/earnings-events';
import { gameResult } from '@/lib/game-result';
import { fetchLeagueEventsCached, getCachedLeagueEvents, type KalshiEventItem } from '@/lib/kalshi-events';
import { fetchLeagueCounts, type LeagueCounts } from '@/lib/league-counts';
import {
  fetchRecentWhaleTrades,
  subscribeWhaleTrades,
  type WhaleFeedItem,
} from '@/lib/whale-feed';
import { eventTickerFromMarket, leagueFromTicker } from '@/lib/ticker-league';
import { computeChartDomain, makeTimeScale } from '@/lib/whale-chart-scale';
import XFollowLink, { X_URL } from './x-follow-link';

/* ================= types ================= */

type League = 'NBA' | 'NFL' | 'CFB';
type Side = 'away' | 'home';

interface WhaleTrade {
  id: string;
  time: number; // epoch ms
  side: Side;
  amount: number; // USD notional
  price: number; // cents 1..99 of the bought contract
}

interface Game {
  id: string;
  league: League;
  away: string;
  home: string;
  scheduledStart: number;
  status: GameStatus;
  period?: number;
  clock?: string;
  awayScore?: number;
  homeScore?: number;
  kalshiUrl: string;
  // HIP-77: real per-game whale volume (USD notional) from the
  // kalshi-events response; 0 for an event with no whale trades.
  whaleHomeVolume: number;
  whaleAwayVolume: number;
  // HIP-92: winning team code (one of away/home) for a finished game with a
  // resolved market, null otherwise — drives the checkmark / pending chip.
  winner: string | null;
}

interface User {
  name: string;
  email: string;
  avatarUrl: string | null;
  plan: string;
  memberSince: string;
  timezone: string;
}

type View = { kind: 'home' } | { kind: 'league'; league: League } | { kind: 'earnings' } | { kind: 'settings' };

/* ============ real-event row mapping ============ */

const HOUR = 3600e3;

// Map a kalshi_events row (via the kalshi-events edge function) onto the
// existing Game shape. Live state (HIP-69: period, clock, scores) is set
// only when the row carries it — NULL before tipoff or when ESPN omits a
// field — so the card never renders placeholder values. Per-game home/away
// whale volume comes from the row's stored columns (HIP-77). The whale tape
// itself is NOT on the Game: it loads per event on expansion (HIP-81) and
// flows to GameRow/WhaleChart as a prop.
function rowToGame(row: KalshiEventItem, league: League): Game {
  const scheduledStart = Date.parse(row.espn_start_ts);
  // HIP-90: all mid-game ESPN statuses (halftime, end-of-period, overtime, …)
  // map to 'live' — see lib/espn-status.ts.
  const status = mapEspnStatus(row.espn_status);
  const game: Game = {
    id: row.event_ticker,
    league,
    away: row.away_team,
    home: row.home_team,
    scheduledStart,
    status,
    kalshiUrl:
      row.url ??
      `https://kalshi.com/markets/${league.toLowerCase()}/${row.event_ticker.toLowerCase()}`,
    // HIP-80: missing volume coerces to 0 so the card renders "0.00"
    // instead of crashing fmtVol on a NULL slipping past the typed contract.
    whaleHomeVolume: row.whale_home_volume ?? 0,
    whaleAwayVolume: row.whale_away_volume ?? 0,
    winner: row.winner ?? null,
  };
  if (row.espn_period !== null) game.period = row.espn_period;
  if (row.espn_time_remaining !== null) game.clock = row.espn_time_remaining;
  // Scores map both-or-neither so no render path can show "98–undefined".
  if (row.espn_home_score !== null && row.espn_away_score !== null) {
    game.homeScore = row.espn_home_score;
    game.awayScore = row.espn_away_score;
  }
  return game;
}

interface Stats {
  aw: number; hm: number; ac: number; hc: number; pre: number; post: number; maxT: WhaleTrade | null;
}
function tradeStats(g: Game, trades: WhaleTrade[]): Stats {
  let aw = 0, hm = 0, ac = 0, hc = 0, pre = 0, post = 0;
  let maxT: WhaleTrade | null = null;
  for (const t of trades) {
    if (t.side === 'away') { aw += t.amount; ac++; } else { hm += t.amount; hc++; }
    if (!maxT || t.amount > maxT.amount) maxT = t;
    if (t.time < g.scheduledStart) pre++; else post++;
  }
  return { aw, hm, ac, hc, pre, post, maxT };
}

/* ================= formatters ================= */

const fmtTime = (ts: number) =>
  new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
const fmtDay = (ts: number) =>
  new Date(ts).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
const fmtMoney = (n: number) =>
  n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n}`;
const fmtFull = (n: number) => `$${n.toLocaleString('en-US')}`;
// HIP-77: per-game whale volume always renders with exactly 2 decimal
// digits, trailing zeros included (12.5 -> "12.50", zero trades -> "0.00").
const fmtVol = (n: number) => n.toFixed(2);
const fmtPrice = (c: number) => `${c}¢`;

// HIP-86: ordinal day suffix (1st, 2nd, 3rd, 21st, ... with 11th/12th/13th
// as the teens exception) and the game start formatted in US Eastern Time —
// pinned timezone so every viewer sees the same ET string regardless of
// device timezone (EST/EDT handled by Intl automatically). formatToParts is
// required to assemble "Tuesday, Dec 1st, 7:00pm" (lowercase, no space).
function ordinal(d: number): string {
  if (d % 100 >= 11 && d % 100 <= 13) return 'th';
  switch (d % 10) {
    case 1: return 'st';
    case 2: return 'nd';
    case 3: return 'rd';
    default: return 'th';
  }
}
const fmtETStart = (ts: number): string => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(ts);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('weekday')}, ${get('month')} ${get('day')}${ordinal(Number(get('day')))}, ${get('hour')}:${get('minute')}${get('dayPeriod').toLowerCase()}`;
};
// ESPN period numbering, both leagues: 1–4 regulation quarters, 5+ overtime.
const fmtPeriod = (p: number) => (p <= 4 ? `Q${p}` : p === 5 ? 'OT' : `${p - 4}OT`);

function fmtRel(ts: number, now: number): string {
  const diff = ts - now;
  const abs = Math.abs(diff);
  const h = Math.floor(abs / HOUR);
  const m = Math.floor((abs % HOUR) / 60e3);
  const s = Math.floor((abs % 60e3) / 1e3);
  if (abs < 60e3) return diff >= 0 ? `in ${s}s` : `${s}s ago`;
  if (abs < HOUR) return diff >= 0 ? `in ${m}m` : `${m}m ago`;
  const mm = String(m).padStart(2, '0');
  return diff >= 0 ? `in ${h}h ${mm}m` : `${h}h ${mm}m ago`;
}

/* ================= auth (Google OAuth, HIP-48) ================= */

// Display-only profile fields not carried in the signed session payload.
const SESSION_DEFAULTS = {
  plan: 'Free preview',
  memberSince: 'November 2026',
};

function clientTimezone(): string {
  return typeof Intl !== 'undefined'
    ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York'
    : 'America/New_York';
}

const GOOGLE_AUTH_URL = '/auth/google';

/* ================= icons (inline SVG) ================= */

const Ic = {
  check: (
    <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
      <path d="M2 7l3.2 3.2L11 3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  chev: (
    <svg className="ws-chev" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  ext: (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M4.5 2.5h5v5M9.5 2.5 5 7M8 6.5v3a.5.5 0 0 1-.5.5h-6a.5.5 0 0 1-.5-.5v-6a.5.5 0 0 1 .5-.5h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  arrow: (
    <svg className="ws-arrow" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  gear: (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.2" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M11.2 7h1.4M7 11.2v1.4M2.8 7H1.4M7 2.8V1.4M9.97 9.97l.99.99M4.03 9.97l-.99.99M9.97 4.03l.99-.99M4.03 4.03l-.99-.99"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <circle cx="7" cy="7" r="2" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  ),
  out: (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path d="M5 2H2v10h3M9 4l3 3-3 3M12 7H5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  bell: (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path d="M7 1.6a3.4 3.4 0 0 0-3.4 3.4c0 2.5-.8 3.5-1.4 4.1h9.6c-.6-.6-1.4-1.6-1.4-4.1A3.4 3.4 0 0 0 7 1.6z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M5.8 11.4a1.2 1.2 0 0 0 2.4 0" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  feedback: (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path d="M2 2.4h10v7.2H6.6L3.4 12.2V9.6H2V2.4z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M4.6 6h4.8M4.6 8.2h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  dots: (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <circle cx="7" cy="2.8" r="1.1" fill="currentColor" />
      <circle cx="7" cy="7" r="1.1" fill="currentColor" />
      <circle cx="7" cy="11.2" r="1.1" fill="currentColor" />
    </svg>
  ),
};

/* ================= WhaleChart (FR-4, custom SVG) ================= */

const CH = { W: 1000, H: 470, ML: 72, MR: 72, MT: 34, MB: 34 };
const CY = CH.MT + (CH.H - CH.MT - CH.MB) / 2;
const PW = CH.W - CH.ML - CH.MR;
const HALF = (CH.H - CH.MT - CH.MB) / 2 - 8;

interface Hover {
  trade: WhaleTrade;
  px: number;
  py: number;
}

function niceCeil(v: number): number {
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}

function WhaleChart({ game, trades }: { game: Game; trades: WhaleTrade[] }) {
  const [hover, setHover] = useState<Hover | null>(null);

  const model = useMemo(() => {
    // HIP-107: upcoming events keep the legacy domain (start included,
    // 5min/4% pad, linear). Started events snug-fit the domain to the trade
    // times: both sides of the start -> 50/50 midpoint split with per-side
    // 5% pads (HIP-97 preserved); one side only -> linear trade-only domain
    // with 5% end pads, so first/last points land near the plot edges.
    const { d0, d1, split } = computeChartDomain({
      tradeTimes: trades.map((t) => t.time),
      scheduledStart: game.scheduledStart,
      started: Number.isFinite(game.scheduledStart) && Date.now() >= game.scheduledStart,
    });
    const { X, invert } = makeTimeScale({
      d0,
      d1,
      scheduledStart: game.scheduledStart,
      split,
      xLeft: CH.ML,
      xRight: CH.W - CH.MR,
    });
    const maxAmt = Math.max(...trades.map((t) => t.amount));
    const amtMax = niceCeil(maxAmt * 1.05);
    const yA = (a: number) => (a / amtMax) * HALF;
    // HIP-107: in the trade-only (no-split) domains the scheduled start can
    // fall outside [d0, d1]; clamp the marker to the plot edges.
    const xSched = Math.min(Math.max(X(game.scheduledStart), CH.ML), CH.W - CH.MR);
    const step = (pts: [number, number][]) => {
      if (!pts.length) return '';
      let d = `M ${pts[0][0]} ${pts[0][1]}`;
      for (let i = 1; i < pts.length; i++)
        d += ` L ${pts[i][0]} ${pts[i - 1][1]} L ${pts[i][0]} ${pts[i][1]}`;
      return d;
    };
    const awayPath = step(trades.map((t): [number, number] => [
      X(t.time),
      CY - ((t.side === 'away' ? t.price : 100 - t.price) / 100) * HALF,
    ]));
    const homePath = step(trades.map((t): [number, number] => [
      X(t.time),
      CY + ((t.side === 'home' ? t.price : 100 - t.price) / 100) * HALF,
    ]));
    const barW = Math.max(3, Math.min(13, (PW / trades.length) * 0.55));
    const amtTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * amtMax);
    const xTicks: number[] = [];
    for (let i = 0; i <= 6; i++) xTicks.push(d0 + ((d1 - d0) * i) / 6);
    return { X, invert, yA, xSched, barW, awayPath, homePath, amtTicks, xTicks, d0, d1, amtMax };
  }, [game, trades]);

  function onMove(e: React.MouseEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = ((e.clientX - rect.left) / rect.width) * CH.W;
    const t0 = model.invert(sx);
    let best: WhaleTrade | null = null;
    let bd = Infinity;
    for (const t of trades) {
      const d = Math.abs(t.time - t0);
      if (d < bd) { bd = d; best = t; }
    }
    if (!best) return;
    const px = model.X(best.time);
    const py = best.side === 'away' ? CY - model.yA(best.amount) : CY + model.yA(best.amount);
    setHover({ trade: best, px, py });
  }

  const postLabel = game.status === 'scheduled' ? 'NO TRADES YET — TIP-OFF AHEAD' : 'AFTER SCHEDULED START';
  const preW = Math.max(0, model.xSched - CH.ML);

  return (
    <div className="ws-chartwrap">
      <svg
        viewBox={`0 0 ${CH.W} ${CH.H}`}
        style={{ display: 'block', width: '100%', userSelect: 'none' }}
        role="img"
        aria-label={`Whale trades chart for ${game.away} at ${game.home}`}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <pattern id={`preHatch-${game.id}`} width="7" height="7" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
            <line x1="0" y1="0" x2="0" y2="7" stroke="#8f8f8f" strokeWidth="1" opacity="0.22" />
          </pattern>
        </defs>

        {/* pre-game region shading + hatch (FR-4.7) */}
        <rect x={CH.ML} y={CH.MT} width={preW} height={CH.H - CH.MT - CH.MB} fill="#0a0f1a" />
        <rect x={CH.ML} y={CH.MT} width={preW} height={CH.H - CH.MT - CH.MB} fill={`url(#preHatch-${game.id})`} />

        {/* amount gridlines + left axis labels (FR-4.2) */}
        {model.amtTicks.map((v, i) => {
          const off = model.yA(v);
          return (
            <g key={`g${i}`}>
              <line x1={CH.ML} x2={CH.W - CH.MR} y1={CY - off} y2={CY - off} stroke={v === 0 ? 'none' : '#1c2740'} />
              <line x1={CH.ML} x2={CH.W - CH.MR} y1={CY + off} y2={CY + off} stroke={v === 0 ? 'none' : '#1c2740'} />
              {v !== 0 && (
                <>
                  <text x={CH.ML - 8} y={CY - off + 3} textAnchor="end" fontSize="10" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace">
                    {fmtMoney(v)}
                  </text>
                  <text x={CH.ML - 8} y={CY + off + 3} textAnchor="end" fontSize="10" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace">
                    {fmtMoney(v)}
                  </text>
                </>
              )}
            </g>
          );
        })}

        {/* price axis labels (FR-4.3) */}
        {[0, 25, 50, 75, 100].map((p) => {
          const off = (p / 100) * HALF;
          return (
            <g key={`p${p}`}>
              <text x={CH.W - CH.MR + 8} y={CY - off + 3} fontSize="10" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace">
                {p}¢
              </text>
              <text x={CH.W - CH.MR + 8} y={CY + off + 3} fontSize="10" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace">
                {p}¢
              </text>
            </g>
          );
        })}
        <text x={CH.ML - 8} y={CY - HALF - 10} textAnchor="end" fontSize="9" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace" letterSpacing="1.5">
          AMOUNT
        </text>
        <text x={CH.W - CH.MR + 8} y={CY - HALF - 10} fontSize="9" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace" letterSpacing="1.5">
          PRICE
        </text>

        {/* center time axis (FR-4.1) */}
        <line x1={CH.ML} x2={CH.W - CH.MR} y1={CY} y2={CY} stroke="#b3b3b3" strokeWidth="1.2" />
        {model.xTicks.map((t, i) => (
          <g key={`x${i}`}>
            <line x1={model.X(t)} x2={model.X(t)} y1={CY - 4} y2={CY + 4} stroke="#b3b3b3" strokeWidth="1" />
            <text x={model.X(t)} y={CY + 16} textAnchor="middle" fontSize="10" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace">
              {fmtTime(t)}
            </text>
          </g>
        ))}

        {/* region labels */}
        <text x={CH.ML + 10} y={CH.MT + (CH.H - CH.MT - CH.MB) - 8} fontSize="9" fill="#8f8f8f" fontFamily="'JetBrains Mono',monospace" letterSpacing="2">
          PRE-GAME
        </text>
        <text x={Math.min(model.xSched + 10, CH.W - CH.MR - 200)} y={CH.MT + (CH.H - CH.MT - CH.MB) - 8} fontSize="9" fill="#00e699" fontFamily="'JetBrains Mono',monospace" letterSpacing="2">
          {postLabel}
        </text>

        {/* scheduled-start marker (FR-4.6) */}
        <line x1={model.xSched} x2={model.xSched} y1={CH.MT} y2={CH.MT + (CH.H - CH.MT - CH.MB)} stroke="#fbbf24" strokeWidth="1.4" strokeDasharray="5 4" />
        <g transform={`translate(${model.xSched},${CH.MT - 4})`}>
          <rect x="-58" y="-14" width="116" height="16" rx="3" fill="#fbbf24" />
          <text y="-2" textAnchor="middle" fontSize="9.5" fontWeight="700" fill="#0a1220" fontFamily="'JetBrains Mono',monospace">
            {game.league === 'NBA' ? 'TIP-OFF' : 'KICKOFF'} {fmtTime(game.scheduledStart)}
          </text>
        </g>

        {/* price step lines (FR-4.5) */}
        <path d={model.awayPath} fill="none" stroke="#22d3ee" strokeWidth="1.4" opacity="0.75" strokeLinejoin="round" />
        <path d={model.homePath} fill="none" stroke="#fbbf24" strokeWidth="1.4" opacity="0.75" strokeLinejoin="round" />

        {/* diverging trade bars (FR-4.4): away up, home down */}
        {trades.map((t) => {
          const h = Math.max(1.5, model.yA(t.amount));
          const x = model.X(t.time) - model.barW / 2;
          const y = t.side === 'away' ? CY - h : CY;
          const fill = t.side === 'away' ? '#22d3ee' : '#fbbf24';
          const op = t.time < game.scheduledStart ? 0.55 : 0.9;
          const sideTeam = t.side === 'away' ? game.away : game.home;
          return (
            <rect key={t.id} x={x} y={y} width={model.barW} height={h} fill={fill} opacity={op} rx="1">
              <title>{`${sideTeam} · ${fmtFull(t.amount)} @ ${fmtPrice(t.price)} · ${fmtTime(t.time)}`}</title>
            </rect>
          );
        })}

        {/* hover crosshair (FR-4.8) */}
        {hover && (
          <g>
            <line x1={hover.px} x2={hover.px} y1={CH.MT} y2={CH.MT + (CH.H - CH.MT - CH.MB)} stroke="#e8edf5" strokeWidth="0.8" strokeDasharray="3 3" opacity="0.6" />
            <circle cx={hover.px} cy={hover.py} r="3.5" fill={hover.trade.side === 'away' ? '#22d3ee' : '#fbbf24'} stroke="#050810" strokeWidth="1.2" />
          </g>
        )}
      </svg>

      {hover && (
        <div
          className="ws-tooltip"
          style={{
            display: 'block',
            left: `${(hover.px / CH.W) * 100}%`,
            top: `${(hover.py / CH.H) * 100}%`,
            transform: hover.px > 620
              ? `translate(-108%, ${hover.trade.side === 'away' ? '8%' : '-108%'})`
              : `translate(8%, ${hover.trade.side === 'away' ? '8%' : '-108%'})`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: hover.trade.side === 'away' ? '#22d3ee' : '#fbbf24', display: 'inline-block' }} />
            {hover.trade.side === 'away' ? `${game.away} (AWAY)` : `${game.home} (HOME)`}
          </div>
          <div style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{fmtFull(hover.trade.amount)}</div>
          <div>
            bought @ <b>{fmtPrice(hover.trade.price)}</b>{' '}
            <span style={{ color: 'var(--muted)' }}>· {fmtTime(hover.trade.time)}</span>
          </div>
          <div style={{ color: hover.trade.time < game.scheduledStart ? 'var(--muted)' : 'var(--live)' }}>
            {hover.trade.time < game.scheduledStart ? 'pre-game' : 'after scheduled start'}
          </div>
        </div>
      )}
    </div>
  );
}

/* ================= Ticker (FR-1.4) ================= */

// One whale-trade row, shared by the ticker marquee and the history drawer
// (HIP-67) so "formatted identically to the ticker" holds by construction.
function WhaleFeedRow({ t, onOpen }: { t: WhaleFeedItem; onOpen?: (t: WhaleFeedItem) => void }) {
  const league = leagueFromTicker(t.market_ticker);
  const eventTicker = eventTickerFromMarket(t.market_ticker);
  const inner = (
    <>
      <span className="ws-dot" style={{ background: t.outcome === t.home ? 'var(--home)' : 'var(--away)' }} />
      <span>
        {league ? `${league}: ` : ''}
        {t.away} @ {t.home}
      </span>
      <b className={t.outcome === t.home ? 'ws-c-home' : 'ws-c-away'}>{t.outcome}</b>
      <span>{fmtFull(Math.round(t.notional_dollars))} @ {fmtPrice(Math.round(t.price * 100))}</span>
      {/* suppressHydrationWarning (HIP-111): server and client Date.now() can
          straddle a minute boundary; the value self-corrects on the first
          client render/refetch. */}
      <span className="ws-timeago" suppressHydrationWarning>{fmtRel(t.ts_ms, Date.now())}</span>
    </>
  );
  // HIP-108: in WHALE HISTORY the whole row is the navigation target — but
  // only when the trade's event resolves from the ticker string alone
  // (league prefix + derivable event ticker). Unresolvable rows render the
  // plain div with zero link affordance, as does the marquee (no onOpen).
  if (!onOpen || !league || !eventTicker) {
    return <div className="ws-tickitem">{inner}</div>;
  }
  return (
    <div
      className="ws-tickitem ws-tickitem-link"
      role="button"
      tabIndex={0}
      onClick={() => onOpen(t)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(t);
        }
      }}
    >
      {inner}
    </div>
  );
}

function Ticker({ trades }: { trades: WhaleFeedItem[] }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  // Start the marquee only once real content exists and overflows the row, so
  // the percentage keyframe resolves against the true track width — no stale
  // zero-width resolution and no hover needed to kick the animation.
  useEffect(() => {
    const measure = () => {
      const track = trackRef.current;
      setScrolls(
        trades.length > 0 &&
          !!track?.parentElement &&
          track.offsetWidth > track.parentElement.clientWidth,
      );
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [trades]);
  // Live feed (HIP-57): at most 8 yes-normalized whale trades, newest first;
  // the track is duplicated so the marquee loops seamlessly.
  return (
    <div className="ws-ticker" aria-label="Live whale trade feed">
      <div ref={trackRef} className={`ws-ticker-track${scrolls ? ' ws-ticker-scroll' : ''}`}>
        {trades.map((t, i) => <WhaleFeedRow key={i} t={t} />)}
        {trades.map((t, i) => <WhaleFeedRow key={i + 1000} t={t} />)}
      </div>
    </div>
  );
}

/* ================= GameRow (FR-3.2, FR-3.4) ================= */

function GameRow({
  game,
  open,
  onToggle,
  trades,
  tradesLoading,
  tradesError,
}: {
  game: Game;
  open: boolean;
  onToggle: () => void;
  // HIP-81: the real per-event whale tape, fetched on expansion. null = not
  // fetched yet (first load in flight); on a failed refetch the last good
  // array stays here so the stale chart keeps rendering.
  trades: WhaleTrade[] | null;
  tradesLoading: boolean;
  tradesError: boolean;
}) {
  const s = trades ? tradeStats(game, trades) : null;
  // HIP-77: the volume split bar renders the real per-game whale volume
  // from the kalshi-events response, not the mocked tape. A game with zero
  // whale trades is 0/0 — bar sides 0%.
  // HIP-80: the card shows away and home whale volume as two separate
  // numbers (away left, home right), never a summed total; `tot` below is
  // used only for the bar's width proportions, never rendered.
  const tot = game.whaleHomeVolume + game.whaleAwayVolume;
  // HIP-92: 'win' renders the checkmark next to the winning team, 'pending'
  // the RESULT PENDING chip; 'none' (live/scheduled) renders nothing new.
  const result = gameResult(game.status, game.winner);
  const check = (team: string) =>
    result === 'win' && game.winner === team && (
      <span className="ws-wincheck" role="img" aria-label={`${team} won`}>
        {Ic.check}
      </span>
    );
  return (
    <div id={`ws-game-${game.id}`} className={`ws-gamerow${open ? ' open' : ''}`}>
      <button
        className="ws-gbtn"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`${game.away} at ${game.home}, ${fmtVol(game.whaleAwayVolume)} away / ${fmtVol(game.whaleHomeVolume)} home whale volume`}
      >
        <span className="ws-gstate">
          <span className={`ws-badge ws-badge-${game.status}`}>
            {game.status === 'live' && <span className="ws-pulse-dot" />}
            {game.status === 'live' ? 'LIVE' : game.status === 'scheduled' ? 'UPCOMING' : 'FINAL'}
          </span>
          {result === 'pending' && <span className="ws-pending">RESULT PENDING</span>}
          <span className="ws-kick">
            {fmtDay(game.scheduledStart)}
            <span className="ws-kick-sub">{fmtTime(game.scheduledStart)}</span>
          </span>
          {/* Live state (HIP-69) is null before tipoff or when ESPN omits a
              field — render the line only when every part is present, never
              a placeholder. Away score first, home last, teams labeled. */}
          {game.status === 'live' &&
            game.period !== undefined &&
            game.clock !== undefined &&
            game.awayScore !== undefined &&
            game.homeScore !== undefined && (
              <span className="ws-clock">
                {fmtPeriod(game.period)} · {game.clock} · {game.away} {game.awayScore} – {game.homeScore} {game.home}
              </span>
            )}
          {game.status === 'final' && game.awayScore !== undefined && (
            <span className="ws-clock" style={{ color: 'var(--muted)' }}>
              {game.awayScore}–{game.homeScore} F
            </span>
          )}
        </span>
        <span className="ws-gmid">
          <span className="ws-mrow">
            <b>{game.away}</b>
            {check(game.away)}
          </span>
          <span className="ws-mrow">
            <b>{game.home}</b>
            {check(game.home)}
          </span>
        </span>
        <span className="ws-gvol">
          <span className="ws-volsplit">
            <span
              className="ws-volaway"
              style={{ width: `${tot === 0 ? 0 : (game.whaleAwayVolume / tot) * 100}%` }}
            />
            <span
              className="ws-volhome"
              style={{ width: `${tot === 0 ? 0 : (game.whaleHomeVolume / tot) * 100}%` }}
            />
          </span>
          <span className="ws-volnums">
            <span className="ws-volnum-away">{fmtVol(game.whaleAwayVolume)}</span>
            <span className="ws-volnum-home">{fmtVol(game.whaleHomeVolume)}</span>
          </span>
        </span>
        <span className="ws-gend">
          <a
            className="ws-kbtn"
            href={game.kalshiUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            Kalshi {Ic.ext}
          </a>
          {Ic.chev}
        </span>
      </button>

      <div className={`ws-expand${open ? ' open' : ''}`}>
        <div className="ws-expandinner">
          {open && (
            <div className="ws-chartbox">
              <div className="ws-charthead">
                <span>
                  WHALE TAPE — <b className="ws-c-away">{game.away}</b>
                  {check(game.away)} vs <b className="ws-c-home">{game.home}</b>
                  {check(game.home)}
                  {result === 'pending' && <span className="ws-pending">RESULT PENDING</span>}
                  {/* HIP-86: ET start-time parenthetical; NaN from an
                      unparseable espn_start_ts renders matchup-only — never
                      "Invalid Date" or an empty "()". */}
                  {Number.isFinite(game.scheduledStart) && ` (${fmtETStart(game.scheduledStart)})`}
                </span>
                <span className="ws-legend">
                  <span className="lg lg-away" /> {game.away} (away)
                  <span className="lg lg-home" /> {game.home} (home)
                </span>
              </div>
              {/* HIP-81: a failed refetch shows an error indicator AND keeps
                  the stale chart rendered — the tape is never cleared or
                  replaced by an error-only state while data exists. */}
              {tradesError && (
                <div className="ws-timeago" style={{ color: 'var(--down)', padding: '4px 0' }} role="alert">
                  {trades
                    ? 'Could not refresh whale trades — showing the last loaded tape.'
                    : 'Failed to load whale trades. Try again shortly.'}
                </div>
              )}
              {trades === null ? (
                !tradesError && (
                  <div className="ws-spinner-wrap" role="status">
                    <span className="ws-spinner" />
                    <span className="ws-timeago">
                      {tradesLoading ? 'Loading whale trades…' : 'Whale trades unavailable.'}
                    </span>
                  </div>
                )
              ) : trades.length === 0 ? (
                <div className="ws-empty">No whale trades recorded for this game yet.</div>
              ) : (
                <>
                  <WhaleChart game={game} trades={trades} />
                  {s && (
                    <div className="ws-sumstrip">
                      <span>
                        trades pre-tip <b style={{ color: 'var(--live)' }}>{s.pre}</b>
                      </span>
                      <span>
                        {game.league === 'NBA' ? 'post-tip' : 'post-kickoff'}{' '}
                        <b style={{ color: 'var(--live)' }}>{s.post}</b>
                      </span>
                      {s.maxT && (
                        <span>
                          largest single trade{' '}
                          <b style={{ color: 'var(--live)' }}>{fmtFull(s.maxT.amount)}</b>{' '}
                          <span className="ws-timeago">
                            ({s.maxT.side === 'away' ? game.away : game.home}, {fmtPrice(s.maxT.price)})
                          </span>
                        </span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ================= Home (FR-1) ================= */

function HomeView({ goLeague }: { goLeague: (v: View) => void }) {
  // Active/live counts come from the league-counts edge function (HIP-64) —
  // SQL aggregate COUNTs over kalshi_events, counts only.
  const [counts, setCounts] = useState<Record<League, LeagueCounts>>({
    NBA: { active: 0, live: 0 },
    NFL: { active: 0, live: 0 },
    CFB: { active: 0, live: 0 },
  });
  useEffect(() => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      console.warn('league counts disabled — missing NEXT_PUBLIC_SUPABASE_URL/ANON_KEY');
      return;
    }
    let cancelled = false;
    fetchLeagueCounts(supabaseUrl, anonKey)
      .then((data) => {
        if (cancelled) return;
        // Merge over the defaults: a not-yet-redeployed league-counts
        // function (no CFB key) must not blank the CFB card's counts.
        setCounts((prev) => ({ ...prev, ...data }));
      })
      .catch((err) => {
        console.error('league counts fetch failed — cards show 0 ACTIVE / 0 LIVE', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <main className="ws-main">
      <div className="ws-hero">
        <p className="ws-eyebrow">PREDICTION-MARKET WHALE RADAR</p>
        <h1>
          See the whales move <span className="ws-acc">first.</span>
        </h1>
        <p className="ws-hero-sub">
          WhaleSonar tracks large Kalshi trades on sports events — every trade stamped, sized and
          priced on one tape. Expand any game to see when money moved and how much.
        </p>
        <XFollowLink label="Follow us at @OddsBuddyUS" />
        <a href="mailto:support@oddsbuddy.us" className="ws-mail">
          Contact us support@oddsbuddy.us
        </a>
      </div>
      <div className="ws-cards">
        <button className="ws-card" onClick={() => goLeague({ kind: 'league', league: 'NBA' })}>
          <span className="ws-card-top">
            <span className="ws-card-title">NBA</span>
            <span className="ws-card-counts">
              <span className="ws-count">{`${counts.NBA.active} ACTIVE`}</span>
              <span className={`ws-count${counts.NBA.live ? ' live' : ''}`}>
                {counts.NBA.live ? `${counts.NBA.live} LIVE` : '0 LIVE'}
              </span>
            </span>
          </span>
          <span className="ws-card-sub">Moneyline</span>
          {Ic.arrow}
        </button>
        <button className="ws-card" onClick={() => goLeague({ kind: 'league', league: 'NFL' })}>
          <span className="ws-card-top">
            <span className="ws-card-title">NFL</span>
            <span className="ws-card-counts">
              <span className="ws-count">{`${counts.NFL.active} ACTIVE`}</span>
              <span className={`ws-count${counts.NFL.live ? ' live' : ''}`}>
                {counts.NFL.live ? `${counts.NFL.live} LIVE` : '0 LIVE'}
              </span>
            </span>
          </span>
          <span className="ws-card-sub">Moneyline</span>
          {Ic.arrow}
        </button>
        <button className="ws-card" onClick={() => goLeague({ kind: 'league', league: 'CFB' })}>
          <span className="ws-card-top">
            <span className="ws-card-title">CFB</span>
            <span className="ws-card-counts">
              <span className="ws-count">{`${counts.CFB.active} ACTIVE`}</span>
              <span className={`ws-count${counts.CFB.live ? ' live' : ''}`}>
                {counts.CFB.live ? `${counts.CFB.live} LIVE` : '0 LIVE'}
              </span>
            </span>
          </span>
          <span className="ws-card-sub">Moneyline</span>
          {Ic.arrow}
        </button>
      </div>
    </main>
  );
}

/* ================= League (FR-2, FR-3) ================= */

function LeagueView({
  league,
  tab,
  expandedGame,
  pendingGame,
  expandedTrades,
  expandedTradesLoading,
  expandedTradesError,
  onTabChange,
  onToggleGame,
  onResolvePendingGame,
}: {
  league: League;
  tab: 'active' | 'finished';
  expandedGame: string | null;
  pendingGame: string | null;
  // HIP-81: the expanded game's whale tape, owned by App (one expansion at a
  // time, so a single slot suffices). Only the open GameRow consumes it.
  expandedTrades: WhaleTrade[] | null;
  expandedTradesLoading: boolean;
  expandedTradesError: boolean;
  onTabChange: (tab: 'active' | 'finished') => void;
  onToggleGame: (id: string | null) => void;
  onResolvePendingGame: (ticker: string | null) => void;
}) {
  const [games, setGames] = useState<Game[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Deep link (HIP-74): the ?game= ticker is validated against the first rows
  // that arrive (cache or network). Captured at mount — LeagueView only
  // mounts after App's parse effect has run, so the prop is already set.
  const pendingGameRef = useRef(pendingGame);
  // HIP-110: set only when the deep-link resolution path matches — the effect
  // below scrolls the card once the expansion has committed. Manual toggles
  // never set this ref, so they never scroll.
  const scrollTargetRef = useRef<string | null>(null);

  // Deep-link scroll (HIP-110): after the expansion commits, the target card
  // exists in the DOM — scroll it into view. scrollIntoView moves only the
  // card's scrollable ancestors (.ws-main on desktop; the page on mobile),
  // never the sibling left-hand panel. Instant behavior keeps cold-load
  // deterministic.
  useEffect(() => {
    if (!expandedGame || scrollTargetRef.current !== expandedGame) return;
    scrollTargetRef.current = null;
    document.getElementById(`ws-game-${expandedGame}`)?.scrollIntoView({ block: 'start', behavior: 'auto' });
  }, [expandedGame]);

  // Real kalshi_events rows via the kalshi-events edge function (HIP-60);
  // the function owns the active/finished rules, so a tab change refetches.
  // Zero rows renders the explicit empty state — never a mock fallback.
  useEffect(() => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      setError('Events feed is not configured (missing Supabase env).');
      setLoading(false);
      return;
    }
    let cancelled = false;
    // Resolve the deep-linked game against the fetched rows: a ticker with no
    // match is dropped silently — a stale share link is a normal fallback,
    // not an error.
    const resolvePendingGame = (rows: KalshiEventItem[]) => {
      const pending = pendingGameRef.current;
      if (!pending) return;
      pendingGameRef.current = null;
      const matched = rows.some((r) => r.event_ticker === pending);
      if (matched) scrollTargetRef.current = pending;
      onResolvePendingGame(matched ? pending : null);
    };
    // Cache hit (HIP-66): render the stored rows instantly — no fetch, no
    // spinner — and skip the network entirely inside the 30s window.
    const cached = getCachedLeagueEvents(league, tab);
    if (cached) {
      setGames(cached.map((r) => rowToGame(r, league)));
      setLoading(false);
      setError(null);
      resolvePendingGame(cached);
      return;
    }
    // Cache miss: clear the previous selection's rows immediately (AC1),
    // then fetch fresh.
    setGames([]);
    setLoading(true);
    setError(null);
    fetchLeagueEventsCached(supabaseUrl, anonKey, league, tab)
      .then((rows) => {
        if (cancelled) return;
        setGames(rows.map((r) => rowToGame(r, league)));
        setLoading(false);
        resolvePendingGame(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error(`kalshi-events fetch failed (${league} ${tab})`, err);
        setError('Failed to load events. Try again shortly.');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [league, tab, onResolvePendingGame]);

  const list = games;

  let lastDay = '';
  const dayGroups: { day: string; rows: Game[] }[] = [];
  for (const g of list) {
    const d = fmtDay(g.scheduledStart);
    if (d === lastDay && dayGroups.length) dayGroups[dayGroups.length - 1].rows.push(g);
    else dayGroups.push({ day: d, rows: [g] });
    lastDay = d;
  }

  return (
    <main className="ws-main">
      <div className="ws-leaguehead">
        <h2 className="ws-leaguetitle">{league}</h2>
        <span className="ws-timeago">Moneyline</span>
      </div>
      <div className="ws-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'active'} className={tab === 'active' ? 'active' : ''} onClick={() => onTabChange('active')}>
          Active
        </button>
        <button role="tab" aria-selected={tab === 'finished'} className={tab === 'finished' ? 'active' : ''} onClick={() => onTabChange('finished')}>
          Finished
        </button>
        {tab === 'finished' && <span className="ws-range-note">last 2 days only</span>}
      </div>

      {loading && (
        <div className="ws-spinner-wrap" role="status">
          <span className="ws-spinner" />
          <span className="ws-timeago">Loading events…</span>
        </div>
      )}
      {!loading && error && <div className="ws-empty">{error}</div>}
      {!loading && !error && list.length === 0 && (
        <div className="ws-empty">No games in this window. Check back closer to tip-off.</div>
      )}
      {!loading && !error && dayGroups.map((grp) => (
        <section key={grp.day} className="ws-daygroup">
          <h3 className="ws-dayhead">{grp.day}</h3>
          {grp.rows.map((g) => (
            <GameRow
              key={g.id}
              game={g}
              open={expandedGame === g.id}
              onToggle={() => onToggleGame(expandedGame === g.id ? null : g.id)}
              trades={expandedGame === g.id ? expandedTrades : null}
              tradesLoading={expandedGame === g.id && expandedTradesLoading}
              tradesError={expandedGame === g.id && expandedTradesError}
            />
          ))}
        </section>
      ))}
    </main>
  );
}

/* ================= Earnings (HIP-106) ================= */

// event_date is a bare "YYYY-MM-DD" (a date, not an instant): format it
// from its parts so no viewer's timezone can shift the day. An unparseable
// value renders verbatim — never "Invalid Date".
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtEventDate = (iso: string): string => {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return iso;
  return `${MONTHS_SHORT[m - 1]} ${d}, ${y}`;
};

// One expandable earnings event card: company/ticker + event date in the
// header; expanding lists the event's markets, each with its OWN whale
// trades/volume (no event-level aggregate exists for earnings).
function EarningsEventRow({
  event,
  open,
  onToggle,
}: {
  event: EarningsEventItem;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={`ws-gamerow${open ? ' open' : ''}`}>
      <button
        className="ws-gbtn"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`${event.company_ticker ?? event.event_ticker} earnings, ${fmtEventDate(event.event_date)}`}
      >
        <span className="ws-gstate">
          <span className="ws-kick">
            {fmtEventDate(event.event_date)}
            <span className="ws-kick-sub">earnings call</span>
          </span>
        </span>
        <span className="ws-gmid">
          <span className="ws-mrow">
            <b>{event.company_ticker ?? event.event_ticker}</b>
          </span>
        </span>
        <span className="ws-gvol">
          <span className="ws-timeago">
            {event.markets.length} market{event.markets.length === 1 ? '' : 's'}
          </span>
        </span>
        <span className="ws-gend">
          {event.url && (
            <a
              className="ws-kbtn"
              href={event.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
            >
              Kalshi {Ic.ext}
            </a>
          )}
          {Ic.chev}
        </span>
      </button>

      <div className={`ws-expand${open ? ' open' : ''}`}>
        <div className="ws-expandinner">
          {open && (
            <div className="ws-chartbox">
              {event.markets.length === 0 ? (
                <div className="ws-empty">No markets recorded for this event yet.</div>
              ) : (
                event.markets.map((m) => (
                  <div key={m.market_ticker} style={{ marginBottom: 16 }}>
                    <div className="ws-charthead">
                      <span>{m.title}</span>
                      <span>
                        whale volume <b style={{ color: 'var(--live)' }}>{fmtVol(m.whale_volume)}</b>
                      </span>
                    </div>
                    {m.trades.length === 0 ? (
                      <div className="ws-empty">No whale trades recorded for this market yet.</div>
                    ) : (
                      m.trades.map((t) => (
                        <div
                          key={t.id}
                          style={{
                            display: 'flex',
                            gap: 16,
                            padding: '4px 0',
                            fontFamily: 'var(--mono)',
                            fontSize: 12,
                          }}
                        >
                          <span className="ws-timeago">{fmtTime(t.time)}</span>
                          <b style={{ color: t.side === 'yes' ? 'var(--live)' : 'var(--down)' }}>
                            {t.side.toUpperCase()}
                          </b>
                          <span>{fmtFull(t.amount)}</span>
                          <span className="ws-timeago">{fmtPrice(t.price)}</span>
                        </div>
                      ))
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function EarningsView() {
  const [events, setEvents] = useState<EarningsEventItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  // Real league='EARNINGS' kalshi_events rows via the earnings-events edge
  // function; zero rows renders the explicit empty state — never a mock
  // fallback. 30s cache (HIP-66 pattern): a recent revisit renders with no
  // fetch and no spinner.
  useEffect(() => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      setError('Earnings feed is not configured (missing Supabase env).');
      setLoading(false);
      return;
    }
    const cached = getCachedEarningsEvents();
    if (cached) {
      setEvents(cached);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchEarningsEventsCached(supabaseUrl, anonKey)
      .then((rows) => {
        if (cancelled) return;
        setEvents(rows);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('earnings-events fetch failed', err);
        setError('Failed to load earnings events. Try again shortly.');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="ws-main">
      <div className="ws-leaguehead">
        <h2 className="ws-leaguetitle">Earnings</h2>
        <span className="ws-timeago">Earnings-call mentions</span>
      </div>
      {loading && (
        <div className="ws-spinner-wrap" role="status">
          <span className="ws-spinner" />
          <span className="ws-timeago">Loading earnings events…</span>
        </div>
      )}
      {!loading && error && <div className="ws-empty">{error}</div>}
      {!loading && !error && events.length === 0 && (
        <div className="ws-empty">No earnings events ingested yet. Check back soon.</div>
      )}
      {!loading &&
        !error &&
        events.map((e) => (
          <EarningsEventRow
            key={e.event_ticker}
            event={e}
            open={expanded === e.event_ticker}
            onToggle={() => setExpanded(expanded === e.event_ticker ? null : e.event_ticker)}
          />
        ))}
    </main>
  );
}

/* ================= Settings (FR-7) ================= */

function SettingsView({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  return (
    <main className="ws-main" style={{ maxWidth: 720 }}>
      <h2 className="ws-leaguetitle">Settings</h2>
      <div className="ws-pcard">
        <div className="ws-phead">
          <span className="ws-pavatar">
            {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : user.name[0]}
          </span>
          <div className="ws-pmeta">
            <h3 style={{ margin: 0 }}>{user.name}</h3>
            <p className="ws-timeago" style={{ margin: '4px 0 0' }}>{user.email}</p>
          </div>
        </div>
        <ul className="ws-plist">
          <li>
            <span className="ws-ll">Plan</span>
            <span className="ws-lv ws-lv-badge">{user.plan}</span>
          </li>
          <li>
            <span className="ws-ll">Member since</span>
            <span className="ws-lv">{user.memberSince}</span>
          </li>
          <li>
            <span className="ws-ll">Timezone</span>
            <span className="ws-lv">{user.timezone}</span>
          </li>
          <li>
            <span className="ws-ll">Alert channels</span>
            <span className="ws-lv" style={{ color: 'var(--muted)' }}>Coming soon</span>
          </li>
          <li>
            <span className="ws-ll">Min. whale size</span>
            <span className="ws-lv" style={{ color: 'var(--muted)' }}>Coming soon</span>
          </li>
          <li>
            <span className="ws-ll">Session</span>
            <button className="ws-btn ws-btn-danger ws-btn-sm" onClick={onSignOut}>
              {Ic.out} Sign out
            </button>
          </li>
        </ul>
        <p className="ws-timeago" style={{ padding: '10px 16px 14px', margin: 0 }}>
          Session is an httpOnly cookie minted by Google sign-in — cleared on
          sign-out.
        </p>
      </div>
    </main>
  );
}

/* ================= AuthDialog (FR-6) ================= */

function AuthDialog({ onClose }: { onClose: () => void }) {
  return (
    <div className="ws-overlay" role="dialog" aria-modal="true" aria-label="Sign in">
      <div className="ws-dialog">
        <h3 style={{ margin: '0 0 4px' }}>Sign in to WhaleSonar</h3>
        <p className="ws-timeago" style={{ margin: '0 0 16px' }}>
          Save watchlists and set whale alerts.
        </p>
        <a className="ws-google" href={GOOGLE_AUTH_URL}>
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
            <path fill="#4285F4" d="M23.5 12.27c0-.85-.08-1.66-.22-2.45H12v4.64h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.86c2.26-2.09 3.58-5.16 3.58-8.81z" />
            <path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.93-2.91l-3.86-3c-1.07.72-2.44 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.1A12 12 0 0 0 12 24z" />
            <path fill="#FBBC05" d="M5.27 14.28A7.2 7.2 0 0 1 4.89 12c0-.79.14-1.56.38-2.28v-3.1H1.29a12 12 0 0 0 0 10.76l3.98-3.1z" />
            <path fill="#EA4335" d="M12 4.77c1.76 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.69 1.29 6.62l3.98 3.1C6.22 6.88 8.87 4.77 12 4.77z" />
          </svg>
          Continue with Google
        </a>
        <button className="ws-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
    </div>
  );
}

/* ================= WhaleAlertDialog (HIP-57) ================= */

function WhaleAlertDialog({
  trade,
  onClose,
  onOpen,
}: {
  trade: WhaleFeedItem;
  onClose: () => void;
  onOpen?: (t: WhaleFeedItem) => void;
}) {
  const league = leagueFromTicker(trade.market_ticker);
  const eventTicker = eventTickerFromMarket(trade.market_ticker);
  const body = (
    <>
      <p className="ws-timeago" style={{ margin: '0 0 16px' }}>
        {league ? `${league}: ` : ''}
        {trade.away} @ {trade.home}
      </p>
      <p style={{ margin: '0 0 4px' }}>
        <b>{trade.outcome}</b> — {fmtFull(Math.round(trade.notional_dollars))} @{' '}
        {fmtPrice(Math.round(trade.price * 100))}
      </p>
      <p className="ws-timeago" style={{ margin: 0 }}>
        {fmtTime(trade.ts_ms)} · {fmtRel(trade.ts_ms, Date.now())}
      </p>
    </>
  );
  return (
    <div className="ws-overlay" role="dialog" aria-modal="true" aria-label="Whale trade alert" onClick={onClose}>
      <div className="ws-dialog" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 4px' }}>Whale trade</h3>
        {/* HIP-109: the alert text is the navigation target — but only when
            the trade's event resolves from the ticker string alone. The click
            is an in-app handler (never an <a href>), so no popout link can
            point at an external Kalshi URL. Unresolvable alerts render the
            same text as plain elements with zero link affordance. */}
        {onOpen && league && eventTicker ? (
          <div
            className="ws-alertlink"
            role="button"
            tabIndex={0}
            onClick={() => onOpen(trade)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpen(trade);
              }
            }}
          >
            {body}
          </div>
        ) : (
          body
        )}
        <button className="ws-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
    </div>
  );
}

/* ================= FeedbackDialog (HIP-85) ================= */

// Feedback form with no backend: a valid submit composes a mailto: to
// support with the category in the subject and the message (plus optional
// name) in the body, then closes. encodeURIComponent percent-encodes
// newlines and &/?/# correctly — same idiom as lib/event-whale-trades.
// Dismissal matches the other overlays: X button, backdrop click, Escape.
function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const [category, setCategory] = useState<'Feedback' | 'Product request'>('Feedback');
  const [message, setMessage] = useState('');
  const [name, setName] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const submit = () => {
    const body = name.trim() ? `Name: ${name.trim()}\n\n${message}` : message;
    window.location.href = `mailto:support@oddsbuddy.us?subject=${encodeURIComponent(
      `[Whale Tracker] ${category}`
    )}&body=${encodeURIComponent(body)}`;
    onClose();
  };
  return (
    <div className="ws-overlay" role="dialog" aria-modal="true" aria-label="Send feedback" onClick={onClose}>
      <div className="ws-dialog" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: '0 0 4px' }}>Send feedback</h3>
        <p className="ws-timeago" style={{ margin: '0 0 16px' }}>
          Opens your mail client addressed to support@oddsbuddy.us
        </p>
        <div className="ws-tabs" role="tablist">
          <button role="tab" aria-selected={category === 'Feedback'} className={category === 'Feedback' ? 'active' : ''} onClick={() => setCategory('Feedback')}>
            Feedback
          </button>
          <button role="tab" aria-selected={category === 'Product request'} className={category === 'Product request' ? 'active' : ''} onClick={() => setCategory('Product request')}>
            Product request
          </button>
        </div>
        <label className="ws-field">
          Message
          <textarea
            className="ws-textarea"
            rows={5}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </label>
        <label className="ws-field">
          Name (optional)
          <input
            className="ws-input"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <button className="ws-btn ws-btn-primary ws-btn-block" disabled={!message.trim()} onClick={submit}>
          Send feedback
        </button>
        <button className="ws-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
    </div>
  );
}

/* ================= MobileLegalMenu (HIP-94) ================= */

// Mobile tab-bar replacement for the Settings button: a 3-dots button opens
// this popup above the tab bar with the legal links. Dismissal matches the
// other overlays: backdrop tap or Escape; every item also closes on select.
function MobileLegalMenu({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <>
      <div className="ws-tabmenu-backdrop" onClick={onClose} />
      <div className="ws-tabmenu" role="menu" aria-label="Legal links">
        <Link href="/terms" role="menuitem" onClick={onClose}>
          Terms of Service
        </Link>
        <Link href="/privacy" role="menuitem" onClick={onClose}>
          Privacy Policy
        </Link>
        <Link href="/methodology" role="menuitem" onClick={onClose}>
          Methodology
        </Link>
        <a
          href={X_URL}
          target="_blank"
          rel="noopener noreferrer"
          role="menuitem"
          onClick={onClose}
        >
          Follow @oddsbuddy_us on X
        </a>
      </div>
    </>
  );
}

/* ================= WhaleHistoryDrawer (HIP-67) ================= */

// Session-only whale trade history: slides in from the right over the page
// content. Pure UI over in-memory state — opening/closing issues no network
// requests, and a page reload clears the list. Closes only via the X button,
// a backdrop click, or Escape; it never auto-closes.
function WhaleHistoryDrawer({
  trades,
  onClose,
  onOpenTrade,
}: {
  trades: WhaleFeedItem[];
  onClose: () => void;
  // HIP-108: row click navigates to the trade's event (rows whose ticker
  // doesn't resolve render non-clickable inside WhaleFeedRow).
  onOpenTrade: (t: WhaleFeedItem) => void;
}) {
  // Slide in on mount: render off-canvas, then flip to .open on the next
  // frame so the CSS transform transition runs.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setOpen(true));
    return () => cancelAnimationFrame(id);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <>
      <div className="ws-drawer-backdrop" onClick={onClose} />
      <aside className={`ws-drawer${open ? ' open' : ''}`} role="dialog" aria-label="Whale trade history">
        <div className="ws-drawer-head">
          <span>WHALE HISTORY</span>
          <button className="ws-x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {trades.length === 0 ? (
          <div className="ws-empty">No whale trades observed yet this session.</div>
        ) : (
          <div className="ws-drawer-list">
            {trades.map((t) => <WhaleFeedRow key={t.id} t={t} onOpen={onOpenTrade} />)}
          </div>
        )}
      </aside>
    </>
  );
}

/* ================= App shell ================= */

export default function App() {
  const [mounted, setMounted] = useState(false);
  const [view, setView] = useState<View>({ kind: 'home' });
  // URL-worthy view state (HIP-74): league lives in `view`; tab and the
  // expanded game (a kalshi event_ticker, i.e. Game.id) are lifted here from
  // LeagueView/GameRow so the query string can mirror them.
  const [tab, setTab] = useState<'active' | 'finished'>('active');
  const [expandedGame, setExpandedGame] = useState<string | null>(null);
  // HIP-81: per-event whale tapes, keyed by event ticker. Entries persist
  // across collapse/re-expand so a stale tape stays renderable during a
  // revalidation fetch (stale-while-revalidate); the 20s freshness window
  // itself lives in lib/event-whale-trades. tradesError holds the ticker
  // whose last fetch failed (one expansion at a time, so one slot).
  const [eventTrades, setEventTrades] = useState<Record<string, WhaleTrade[]>>({});
  const [tradesLoading, setTradesLoading] = useState(false);
  const [tradesError, setTradesError] = useState<string | null>(null);
  // Raw ?game= ticker from the URL, awaiting validation against fetched
  // kalshi_events rows inside LeagueView.
  const [pendingGame, setPendingGame] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [liveTrades, setLiveTrades] = useState<WhaleFeedItem[]>([]);
  const [alertTrade, setAlertTrade] = useState<WhaleFeedItem | null>(null);
  // Session-only whale history for the drawer (HIP-67): both the initial
  // fetch and Realtime trades feed it, deduped by id, capped at 50. In-memory
  // only, so a page reload clears it.
  const [historyTrades, setHistoryTrades] = useState<WhaleFeedItem[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // HIP-108: monotonic key remounting LeagueView on a drawer navigation —
  // LeagueView captures pendingGame in a ref at mount only, so a click while
  // already on that league view needs a remount to re-arm resolution.
  const [navNonce, setNavNonce] = useState(0);
  // HIP-108: the in-flight drawer navigation. A ref, not state — nothing
  // renders from it, and resolvePendingGame (a stable useCallback) must read
  // the current value without a stale closure. triedFinished bounds the
  // Finished-tab retry to once.
  const historyNavRef = useRef<{ ticker: string; triedFinished: boolean } | null>(null);
  // Mirrors `tab` for the same stale-closure reason; updated synchronously at
  // every setTab call site reachable while a drawer navigation is in flight.
  const tabRef = useRef(tab);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  // Live whale feed (HIP-57): on load and on every return to the visible
  // tab, fetch the last 8 trades and subscribe to the Realtime broadcast
  // channel; on hidden, unsubscribe the channel so no scroller updates or
  // modals happen in the background (the shared socket stays open — HIP-58).
  // Newest trades prepend and evict beyond 8.
  useEffect(() => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      // Same warn-and-skip pattern as the /me persistence path: a missing
      // Vercel env must be visible in the console, not silently dead.
      const missing = [
        !supabaseUrl && 'NEXT_PUBLIC_SUPABASE_URL',
        !anonKey && 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      ].filter(Boolean);
      console.warn(`live whale feed disabled — missing: ${missing.join(', ')}`);
      return;
    }
    let unsubscribe: (() => void) | null = null;
    let cancelled = false;
    const start = () => {
      if (unsubscribe) return; // already live
      fetchRecentWhaleTrades(supabaseUrl, anonKey)
        .then((trades) => {
          // Drop the result if the tab hid (or unmounted) mid-fetch: while
          // hidden there must be no scroller updates.
          if (!cancelled && document.visibilityState === 'visible') {
            setLiveTrades(trades.slice(0, 8));
            // Merge, not replace: a Realtime trade can land before the fetch
            // resolves. Dedupe by id (covers initial-fetch + Realtime
            // redelivery), newest first, capped at 50.
            setHistoryTrades((prev) => {
              const fetchedIds = new Set(trades.map((t) => t.id));
              return [...trades, ...prev.filter((t) => !fetchedIds.has(t.id))]
                .sort((a, b) => b.ts_ms - a.ts_ms)
                .slice(0, 50);
            });
          }
        })
        .catch((err) => {
          console.error('whale trades fetch failed — ticker shows live trades only', err);
        });
      unsubscribe = subscribeWhaleTrades(supabaseUrl, anonKey, (trade) => {
        setLiveTrades((prev) => [trade, ...prev.filter((t) => t.id !== trade.id)].slice(0, 8));
        setHistoryTrades((prev) => [trade, ...prev.filter((t) => t.id !== trade.id)].slice(0, 50));
        setAlertTrade(trade);
      });
    };
    const stop = () => {
      unsubscribe?.();
      unsubscribe = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') start();
      else {
        stop();
        setAlertTrade(null);
      }
    };
    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Per-event whale tape (HIP-81): expanding a game fetches its real trades
  // from the event-whale-trades edge function. Fresh cache hit (< 20s since
  // the last successful fetch) renders with zero network calls; a stale or
  // missing entry refetches while the previously fetched tape stays rendered
  // (stale-while-revalidate — eventTrades is never cleared here). A failed
  // refetch sets the error flag WITHOUT touching the stored tape, so the
  // chart keeps rendering stale data next to the error indicator. Covers
  // both toggle expansion and the ?game= deep link through this one path.
  useEffect(() => {
    if (!expandedGame) return;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      // Same warn-and-skip pattern as the live whale feed: a missing Vercel
      // env must be visible, not a silent dead chart.
      console.warn('event whale trades disabled — missing NEXT_PUBLIC_SUPABASE_URL/ANON_KEY');
      setTradesError(expandedGame);
      return;
    }
    const fresh = getCachedEventWhaleTrades(expandedGame);
    if (fresh) {
      setEventTrades((prev) => ({ ...prev, [expandedGame]: fresh }));
      setTradesError((prev) => (prev === expandedGame ? null : prev));
      setTradesLoading(false);
      return;
    }
    let cancelled = false;
    setTradesLoading(true);
    fetchEventWhaleTradesCached(supabaseUrl, anonKey, expandedGame)
      .then((trades) => {
        if (cancelled) return;
        setEventTrades((prev) => ({ ...prev, [expandedGame]: trades }));
        setTradesError((prev) => (prev === expandedGame ? null : prev));
        setTradesLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error(`event whale trades fetch failed (${expandedGame})`, err);
        setTradesError(expandedGame);
        setTradesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expandedGame]);

  useEffect(() => {
    setMounted(true);
    // Deep links (HIP-74): league/tab/game query params pick the initial
    // view. Unknown values fall back to the default view with no error — the
    // URL-sync effect below then rewrites the address bar to match what
    // actually rendered.
    const params = new URLSearchParams(window.location.search);
    const leagueParam = params.get('league')?.toLowerCase();
    if (leagueParam === 'nba' || leagueParam === 'nfl' || leagueParam === 'cfb') {
      setView({
        kind: 'league',
        league: leagueParam === 'nba' ? 'NBA' : leagueParam === 'nfl' ? 'NFL' : 'CFB',
      });
    } else if (leagueParam === 'earnings') {
      setView({ kind: 'earnings' });
    }
    const tabParam = params.get('tab');
    if (tabParam === 'active' || tabParam === 'finished') {
      tabRef.current = tabParam;
      setTab(tabParam);
    }
    const gameParam = params.get('game');
    if (gameParam) setPendingGame(gameParam);
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data?.user) return; // no session -> signed out, no /me call
        setUser({ ...data.user, ...SESSION_DEFAULTS, timezone: clientTimezone() });
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        if (!data.accessToken || !supabaseUrl || !anonKey) {
          // Without this the /me persistence path is silently dead in
          // production when the Vercel env is misconfigured — say so.
          const missing = [
            !data.accessToken && "accessToken from /api/me",
            !supabaseUrl && "NEXT_PUBLIC_SUPABASE_URL",
            !anonKey && "NEXT_PUBLIC_SUPABASE_ANON_KEY",
          ].filter(Boolean);
          console.warn(`skipping /me persistence — missing: ${missing.join(", ")}`);
          return;
        }
        // Persist the user + login session server-side (HIP-51). The gateway
        // wants a project JWT in Authorization; the app-minted access token
        // goes in x-user-token and is what the function actually verifies.
        return fetch(`${supabaseUrl}/functions/v1/me`, {
          headers: {
            Authorization: `Bearer ${anonKey}`,
            'x-user-token': data.accessToken,
          },
        })
          .then((r) => {
            if (!r.ok) {
              console.error(`/me edge function returned ${r.status} — user/session not persisted`);
              return null;
            }
            return r.json();
          })
          .then((profile) => {
            if (profile) {
              setUser((prev) =>
                prev
                  ? {
                      ...prev,
                      name: profile.full_name ?? prev.name,
                      email: profile.email ?? prev.email,
                      avatarUrl: profile.avatar_url ?? prev.avatarUrl,
                    }
                  : prev,
              );
            }
          });
      })
      .catch((err) => {
        console.error("session bootstrap failed (sign-in state and/or /me persistence)", err);
      });
  }, []);

  // URL sync (HIP-74): the address bar mirrors league/tab/expanded-game via
  // replaceState — no reload, no history entries (back/forward navigation
  // through views is out of scope). The default view keeps a bare `/`, and
  // settings stays out of the URL entirely. Gated on `mounted` so the parse
  // effect above wins the first pass and the params aren't stripped early.
  useEffect(() => {
    if (!mounted || view.kind === 'settings') return;
    const params = new URLSearchParams();
    if (view.kind === 'league') {
      params.set('league', view.league.toLowerCase());
      if (tab !== 'active') params.set('tab', tab);
      if (expandedGame) params.set('game', expandedGame);
    } else if (view.kind === 'earnings') {
      params.set('league', 'earnings');
    }
    const qs = params.toString();
    window.history.replaceState(null, '', qs ? `?${qs}` : window.location.pathname);
  }, [mounted, view, tab, expandedGame]);

  // LeagueView validates the deep-linked ?game= ticker against fetched rows
  // and reports the outcome here: expand on a match, drop silently otherwise.
  const resolvePendingGame = useCallback((ticker: string | null) => {
    const nav = historyNavRef.current;
    // HIP-108: a drawer navigation that misses on Active may be a game that
    // finished mid-session — retry once on the Finished tab before dropping.
    if (ticker === null && nav && !nav.triedFinished && tabRef.current === 'active') {
      historyNavRef.current = { ticker: nav.ticker, triedFinished: true };
      tabRef.current = 'finished';
      setTab('finished');
      // pendingGame stays armed with nav.ticker; the navNonce bump remounts
      // LeagueView so it re-captures and resolves against Finished rows.
      setNavNonce((n) => n + 1);
      return;
    }
    historyNavRef.current = null;
    setExpandedGame(ticker);
    setPendingGame(null);
  }, []);

  // HIP-108/HIP-109: navigate from a whale-trade row (WHALE HISTORY or the
  // realtime alert popout) to its event view via the HIP-74 deep-link
  // machinery. Rows/popouts whose ticker doesn't resolve render non-clickable,
  // so the null bail here is defensive. The URL-sync effect writes
  // ?league=...&game=<ticker> once the expansion resolves.
  function navigateToTradeEvent(t: WhaleFeedItem) {
    const league = leagueFromTicker(t.market_ticker);
    const ticker = eventTickerFromMarket(t.market_ticker);
    if (!league || !ticker) return;
    tabRef.current = 'active';
    setTab('active');
    setExpandedGame(null);
    setPendingGame(ticker);
    historyNavRef.current = { ticker, triedFinished: false };
    setNavNonce((n) => n + 1);
    setView({ kind: 'league', league });
  }

  function openHistoryTrade(t: WhaleFeedItem) {
    setDrawerOpen(false);
    navigateToTradeEvent(t);
  }

  // HIP-109: same navigation from the realtime alert popout; the popout
  // closes first so it doesn't cover the target view.
  function openAlertTrade(t: WhaleFeedItem) {
    setAlertTrade(null);
    navigateToTradeEvent(t);
  }

  function changeTab(next: 'active' | 'finished') {
    tabRef.current = next;
    setTab(next);
    setExpandedGame(null); // the expanded card belongs to the old tab's list
  }

  function doSignOut() {
    fetch('/api/logout', { method: 'POST' }).catch(() => {});
    setUser(null);
    setView({ kind: 'home' });
  }

  function goLeague(v: View) {
    setView(v);
    setExpandedGame(null); // the expanded card belongs to the previous list
  }

  const leagueNav = (lg: League) => (
    <button
      className={`ws-navbtn${view.kind === 'league' && view.league === lg ? ' active' : ''}`}
      onClick={() => goLeague({ kind: 'league', league: lg })}
    >
      {lg}
    </button>
  );

  function nav() {
    return (
      <>
        <button className={`ws-navbtn${view.kind === 'home' ? ' active' : ''}`} onClick={() => setView({ kind: 'home' })}>
          Home
        </button>
        {leagueNav('NBA')}
        {leagueNav('NFL')}
        {leagueNav('CFB')}
        <button className={`ws-navbtn${view.kind === 'earnings' ? ' active' : ''}`} onClick={() => goLeague({ kind: 'earnings' })}>
          Earnings
        </button>
      </>
    );
  }

  // HIP-111: no `!mounted` spinner gate — the real tree renders on the
  // server (hero + explainer + seeded ticker rows are in the HTML). The
  // `mounted` state stays as the URL-sync effect's first-pass gate.

  return (
    <div className="ws-app">
      <header className="ws-header">
        <div className="ws-headerinner">
          <button className="ws-brand" onClick={() => setView({ kind: 'home' })}>
            <img className="ws-brand-logo" src="/whale-logo.png" alt="" width={28} height={28} /> WHALESONAR
          </button>
          <nav className="ws-topnav">{nav()}</nav>
          <div className="ws-header-right">
            <button
              className="ws-iconbtn"
              onClick={() => setDrawerOpen(true)}
              aria-label="Whale trade history"
            >
              {Ic.bell}
            </button>
            <button
              className="ws-iconbtn"
              onClick={() => setFeedbackOpen(true)}
              aria-label="Send feedback"
            >
              {Ic.feedback}
            </button>
            {user ? (
              <>
                <span className="ws-userchip" title={user.email}>
                  <span className="ws-uchip-avatar">
                    {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : user.name[0]}
                  </span>
                  {user.name.split(' ')[0]}
                </span>
                <button className="ws-iconbtn" onClick={() => setView({ kind: 'settings' })} aria-label="Settings">
                  {Ic.gear}
                </button>
              </>
            ) : (
              <button className="ws-btn ws-btn-primary ws-btn-sm" onClick={() => setAuthOpen(true)}>
                Sign in
              </button>
            )}
          </div>
        </div>
      </header>

      <Ticker trades={liveTrades} />

      <div className="ws-body">
        <aside className="ws-aside">
          <div className="ws-aside-label">CATEGORIES</div>
          {nav()}
          <div className="ws-aside-legal">
            <Link href="/terms">Terms of Service</Link>
            <Link href="/privacy">Privacy Policy</Link>
            <Link href="/methodology">Methodology</Link>
            <XFollowLink />
          </div>
        </aside>
        {view.kind === 'home' && <HomeView goLeague={goLeague} />}
        {view.kind === 'league' && (
          <LeagueView
            key={navNonce}
            league={view.league}
            tab={tab}
            expandedGame={expandedGame}
            pendingGame={pendingGame}
            expandedTrades={expandedGame ? (eventTrades[expandedGame] ?? null) : null}
            expandedTradesLoading={tradesLoading}
            expandedTradesError={tradesError !== null && tradesError === expandedGame}
            onTabChange={changeTab}
            onToggleGame={setExpandedGame}
            onResolvePendingGame={resolvePendingGame}
          />
        )}
        {view.kind === 'earnings' && <EarningsView />}
        {view.kind === 'settings' && user && <SettingsView user={user} onSignOut={doSignOut} />}
        {view.kind === 'settings' && !user && (
          <main className="ws-main">
            <div className="ws-empty">
              Sign in to view settings.{' '}
              <button className="ws-btn ws-btn-ghost ws-btn-sm" onClick={() => setAuthOpen(true)}>
                Sign in
              </button>
            </div>
          </main>
        )}
      </div>

      <nav className="ws-tabbar">
        <button className={view.kind === 'home' ? 'active' : ''} onClick={() => setView({ kind: 'home' })}>
          Home
        </button>
        <button className={view.kind === 'league' && view.league === 'NBA' ? 'active' : ''} onClick={() => goLeague({ kind: 'league', league: 'NBA' })}>
          NBA
        </button>
        <button className={view.kind === 'league' && view.league === 'NFL' ? 'active' : ''} onClick={() => goLeague({ kind: 'league', league: 'NFL' })}>
          NFL
        </button>
        <button className={view.kind === 'league' && view.league === 'CFB' ? 'active' : ''} onClick={() => goLeague({ kind: 'league', league: 'CFB' })}>
          CFB
        </button>
        <button className={view.kind === 'earnings' ? 'active' : ''} onClick={() => goLeague({ kind: 'earnings' })}>
          Earn
        </button>
        <button aria-label="More" onClick={() => setMenuOpen(true)}>
          {Ic.dots}
        </button>
      </nav>

      {authOpen && <AuthDialog onClose={() => setAuthOpen(false)} />}
      {alertTrade && <WhaleAlertDialog trade={alertTrade} onClose={() => setAlertTrade(null)} onOpen={openAlertTrade} />}
      {drawerOpen && <WhaleHistoryDrawer trades={historyTrades} onClose={() => setDrawerOpen(false)} onOpenTrade={openHistoryTrade} />}
      {feedbackOpen && <FeedbackDialog onClose={() => setFeedbackOpen(false)} />}
      {menuOpen && <MobileLegalMenu onClose={() => setMenuOpen(false)} />}
    </div>
  );
}
