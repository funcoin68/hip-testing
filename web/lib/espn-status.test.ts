// HIP-90: per-status mapping tests — one assertion per ESPN status value,
// not just STATUS_HALFTIME. Live set must render the LIVE badge, pre-game
// set must NOT, and STATUS_FINAL must stay 'final' (regression guards).
// Run: npm test (node --test with native TS on Node >= 22.6).

import assert from 'node:assert/strict';
import test from 'node:test';

import { mapEspnStatus } from './espn-status.ts';

test('STATUS_IN_PROGRESS maps to live', () => {
  assert.equal(mapEspnStatus('STATUS_IN_PROGRESS'), 'live');
});

test('STATUS_HALFTIME maps to live', () => {
  assert.equal(mapEspnStatus('STATUS_HALFTIME'), 'live');
});

test('STATUS_END_OF_PERIOD maps to live', () => {
  assert.equal(mapEspnStatus('STATUS_END_OF_PERIOD'), 'live');
});

test('STATUS_END_OF_REGULATION maps to live', () => {
  assert.equal(mapEspnStatus('STATUS_END_OF_REGULATION'), 'live');
});

test('STATUS_OVERTIME maps to live', () => {
  assert.equal(mapEspnStatus('STATUS_OVERTIME'), 'live');
});

test('STATUS_SCHEDULED maps to scheduled', () => {
  assert.equal(mapEspnStatus('STATUS_SCHEDULED'), 'scheduled');
});

test('STATUS_POSTPONED maps to scheduled', () => {
  assert.equal(mapEspnStatus('STATUS_POSTPONED'), 'scheduled');
});

test('STATUS_CANCELED maps to scheduled', () => {
  assert.equal(mapEspnStatus('STATUS_CANCELED'), 'scheduled');
});

test('STATUS_DELAYED maps to scheduled', () => {
  assert.equal(mapEspnStatus('STATUS_DELAYED'), 'scheduled');
});

test('STATUS_FINAL maps to final', () => {
  assert.equal(mapEspnStatus('STATUS_FINAL'), 'final');
});
