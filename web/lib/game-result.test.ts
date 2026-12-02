// HIP-92: per-state result derivation — 'win' iff a final game has a
// resolved winner, 'pending' iff final with winner null, 'none' for every
// live/scheduled state (regression guard: non-final games render nothing).
// Run: npm test (node --test with native TS on Node >= 22.6).

import assert from 'node:assert/strict';
import test from 'node:test';

import { gameResult } from './game-result.ts';

test('final with a resolved winner maps to win', () => {
  assert.equal(gameResult('final', 'TOR'), 'win');
});

test('final with a null winner maps to pending', () => {
  assert.equal(gameResult('final', null), 'pending');
});

test('live maps to none regardless of winner', () => {
  assert.equal(gameResult('live', null), 'none');
  assert.equal(gameResult('live', 'TOR'), 'none');
});

test('scheduled maps to none regardless of winner', () => {
  assert.equal(gameResult('scheduled', null), 'none');
  assert.equal(gameResult('scheduled', 'TOR'), 'none');
});
