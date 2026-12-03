// HIP-103: close (X) control navigation decision — go back through browser
// history only when the session has seen more than one in-app pathname;
// a direct load (or external referrer) has count 1 and must land on '/'.
// Run: npm test (node --test with native TS on Node >= 22.6).

import assert from 'node:assert/strict';
import test from 'node:test';

import { createNavHistory } from './nav-history.ts';

test('fresh session: no in-app history -> do not go back', () => {
  const h = createNavHistory();
  assert.equal(h.shouldGoBack(), false);
});

test('initial load counts once and still has no prior page', () => {
  const h = createNavHistory();
  h.track('/privacy');
  assert.equal(h.shouldGoBack(), false);
});

test('one soft navigation after load -> go back', () => {
  const h = createNavHistory();
  h.track('/');
  h.track('/terms');
  assert.equal(h.shouldGoBack(), true);
});

test('repeated same pathname (StrictMode double effect) counts once', () => {
  const h = createNavHistory();
  h.track('/methodology');
  h.track('/methodology');
  assert.equal(h.shouldGoBack(), false);
});

test('navigating away and returning still counts as in-app history', () => {
  const h = createNavHistory();
  h.track('/');
  h.track('/terms');
  h.track('/');
  assert.equal(h.shouldGoBack(), true);
});

test('instances are independent (no shared module state)', () => {
  const a = createNavHistory();
  const b = createNavHistory();
  a.track('/');
  a.track('/terms');
  assert.equal(a.shouldGoBack(), true);
  assert.equal(b.shouldGoBack(), false);
});
