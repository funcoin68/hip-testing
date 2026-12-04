// HIP-108: event-ticker derivation for WHALE HISTORY row navigation — the
// same lastIndexOf('-') split the whale-trades edge function applies to
// market tickers (supabase/functions/whale-trades/handler.ts): a ticker is
// resolvable iff it has a non-empty event segment and a non-empty YES code.
// Run: npm test (node --test with native TS on Node >= 22.6).

import assert from 'node:assert/strict';
import test from 'node:test';

import { eventTickerFromMarket, leagueFromTicker } from './ticker-league.ts';

test('splits the YES code off a full market ticker', () => {
  assert.equal(eventTickerFromMarket('KXNBA-LAL-BOS-26DEC05-BOS'), 'KXNBA-LAL-BOS-26DEC05');
});

test('splits on the last dash when the event segment itself contains dashes', () => {
  assert.equal(eventTickerFromMarket('KXNFL-KC-BUF-26DEC07-KC'), 'KXNFL-KC-BUF-26DEC07');
});

test('returns null when there is no dash', () => {
  assert.equal(eventTickerFromMarket('KXNBA'), null);
});

test('returns null for a leading dash (empty event segment)', () => {
  assert.equal(eventTickerFromMarket('-BOS'), null);
});

test('returns null for a trailing dash (empty YES code)', () => {
  assert.equal(eventTickerFromMarket('KXNBA-LAL-BOS-26DEC05-'), null);
});

// HIP-109: the realtime alert popout's link gate — the popout text is
// clickable iff BOTH the league prefix and the event ticker resolve from the
// market ticker; otherwise it renders plain with zero link affordance (AC4).
test('alert link gate: clickable iff league and event ticker both resolve', () => {
  const linkable = (t: string) => leagueFromTicker(t) !== null && eventTickerFromMarket(t) !== null;
  assert.equal(linkable('KXNBA-LAL-BOS-26DEC05-BOS'), true);
  assert.equal(linkable('KXNFL-KC-BUF-26DEC07-KC'), true);
  // League resolves but there is no event segment to navigate to.
  assert.equal(linkable('KXNBA'), false);
  // Event ticker derives but the market is not an NBA/NFL/CFB event.
  assert.equal(linkable('KXMVE-26DEC05-ABC'), false);
});
