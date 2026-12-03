// HIP-97: piecewise time-scale tests for the expanded whale chart. When the
// event has passed its scheduled start, the start renders at the horizontal
// midpoint: pre-start trades compress into the left 50%, live/final trades
// spread over the right 50%. Before start (or invalid start) the scale must
// be byte-identical to the pre-HIP-97 linear formula.
// Run: npm test (node --test with native TS on Node >= 22.6).

import assert from 'node:assert/strict';
import test from 'node:test';

import { makeTimeScale } from './whale-chart-scale.ts';

// Chart geometry mirrored from web/app/page.tsx: CH.ML .. CH.W - CH.MR.
const X_LEFT = 72;
const X_RIGHT = 928;
const X_MID = (X_LEFT + X_RIGHT) / 2;

// 1h of pre-game + 2h of live window, start in the middle of the domain.
const D0 = 1_000_000;
const START = D0 + 60 * 60e3;
const D1 = START + 120 * 60e3;

test('non-split mode matches the pre-HIP-97 linear formula exactly', () => {
  const { X } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: false, xLeft: X_LEFT, xRight: X_RIGHT });
  const linear = (t: number) => X_LEFT + ((t - D0) / (D1 - D0)) * (X_RIGHT - X_LEFT);
  for (const t of [D0, D0 + 60e3, START, START + 30 * 60e3, D1]) {
    assert.equal(X(t), linear(t));
  }
});

test('split mode pins the scheduled start at the horizontal midpoint', () => {
  const { X } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: true, xLeft: X_LEFT, xRight: X_RIGHT });
  assert.equal(X(START), X_MID);
});

test('split mode maps pre-start trades into the left half', () => {
  const { X } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: true, xLeft: X_LEFT, xRight: X_RIGHT });
  const pre = D0 + 30 * 60e3; // halfway through the pre-game window
  assert.ok(X(pre) >= X_LEFT && X(pre) < X_MID);
  // Compression is proportional: halfway through pre-game time -> halfway
  // through the left half of the chart.
  assert.equal(X(pre), X_LEFT + (X_MID - X_LEFT) / 2);
});

test('split mode maps post-start trades into the right half', () => {
  const { X } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: true, xLeft: X_LEFT, xRight: X_RIGHT });
  const post = START + 60 * 60e3;
  assert.ok(X(post) > X_MID && X(post) <= X_RIGHT);
  assert.equal(X(post), X_MID + (X_RIGHT - X_MID) / 2);
});

test('split mode is strictly monotonic across the midpoint', () => {
  const { X } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: true, xLeft: X_LEFT, xRight: X_RIGHT });
  const ts = [D0, START - 30 * 60e3, START, START + 30 * 60e3, D1];
  for (let i = 1; i < ts.length; i++) {
    assert.ok(X(ts[i]) > X(ts[i - 1]), `X not monotonic at ${ts[i]}`);
  }
});

test('invert(X(t)) ≈ t in split mode (hover snapping)', () => {
  const { X, invert } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: true, xLeft: X_LEFT, xRight: X_RIGHT });
  for (const t of [D0, START - 15 * 60e3, START, START + 45 * 60e3, D1]) {
    assert.ok(Math.abs(invert(X(t)) - t) < 1, `invert mismatch at ${t}`);
  }
});

test('invert(X(t)) ≈ t in non-split mode', () => {
  const { X, invert } = makeTimeScale({ d0: D0, d1: D1, scheduledStart: START, split: false, xLeft: X_LEFT, xRight: X_RIGHT });
  for (const t of [D0, START - 15 * 60e3, START, START + 45 * 60e3, D1]) {
    assert.ok(Math.abs(invert(X(t)) - t) < 1, `invert mismatch at ${t}`);
  }
});
