// PLACEHOLDER SAMPLE DATA — static mockup only, not live data (HIP-42)
//
// Hardcoded whale-trade tapes for the v1 WhaleSonar mockup page. Shapes
// follow the PRD §6.1 data model (subset: no kalshiUrl). All values are
// invented; timestamps are fixed so the prerendered page is deterministic.

export type League = "NBA" | "NFL";
export type GameStatus = "scheduled" | "live" | "final";
export type Side = "away" | "home";

export interface WhaleTrade {
  id: string;
  time: number; // epoch ms
  side: Side;
  amount: number; // USD notional
  price: number; // cents 1..99 of the bought contract
}

export interface Game {
  id: string;
  league: League;
  away: string; // 3-letter code
  home: string; // 3-letter code
  scheduledStart: number; // epoch ms
  status: GameStatus;
  clock?: string; // e.g. "Q3 6:12" (NBA) / "3rd 8:04" (NFL)
  awayScore?: number;
  homeScore?: number;
  trades: WhaleTrade[];
}

export const games: Game[] = [
  {
    id: "nba-nyk-bos-2026-11-28",
    league: "NBA",
    away: "NYK",
    home: "BOS",
    scheduledStart: Date.UTC(2026, 10, 28, 19, 30),
    status: "final",
    awayScore: 104,
    homeScore: 111,
    trades: [
      { id: "t-001", time: Date.UTC(2026, 10, 28, 17, 42), side: "home", amount: 148000, price: 61 },
      { id: "t-002", time: Date.UTC(2026, 10, 28, 18, 55), side: "away", amount: 52500, price: 39 },
      { id: "t-003", time: Date.UTC(2026, 10, 28, 20, 15), side: "home", amount: 362800, price: 68 },
      { id: "t-004", time: Date.UTC(2026, 10, 28, 21, 5), side: "away", amount: 96200, price: 27 },
      { id: "t-005", time: Date.UTC(2026, 10, 28, 21, 48), side: "home", amount: 215750, price: 74 },
    ],
  },
  {
    id: "nba-lal-den-2026-11-29",
    league: "NBA",
    away: "LAL",
    home: "DEN",
    scheduledStart: Date.UTC(2026, 10, 29, 2, 0),
    status: "live",
    clock: "Q3 6:12",
    awayScore: 78,
    homeScore: 74,
    trades: [
      { id: "t-006", time: Date.UTC(2026, 10, 29, 0, 35), side: "away", amount: 88400, price: 52 },
      { id: "t-007", time: Date.UTC(2026, 10, 29, 2, 40), side: "home", amount: 176300, price: 55 },
      { id: "t-008", time: Date.UTC(2026, 10, 29, 3, 20), side: "away", amount: 41950, price: 46 },
      { id: "t-009", time: Date.UTC(2026, 10, 29, 3, 55), side: "home", amount: 298600, price: 58 },
    ],
  },
  {
    id: "nfl-kc-buf-2026-11-29",
    league: "NFL",
    away: "KC",
    home: "BUF",
    scheduledStart: Date.UTC(2026, 10, 29, 23, 20),
    status: "scheduled",
    trades: [
      { id: "t-010", time: Date.UTC(2026, 10, 29, 9, 10), side: "home", amount: 132450, price: 57 },
      { id: "t-011", time: Date.UTC(2026, 10, 29, 12, 30), side: "away", amount: 67700, price: 43 },
      { id: "t-012", time: Date.UTC(2026, 10, 29, 15, 45), side: "home", amount: 243900, price: 60 },
    ],
  },
];
