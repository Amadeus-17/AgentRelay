import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GIVE_UP_MS, HOLD_MS, linkDisplayAt } from '../src/ui/sticky-status';

test('coming up is shown at once', () => {
  assert.equal(linkDisplayAt('connected', false, 0, 0), 'connected');
  assert.equal(linkDisplayAt('connected', true, 0, 60_000), 'connected');
});

test('a drop keeps showing connected, then reconnecting, then the real state', () => {
  assert.equal(linkDisplayAt('connecting', true, 0, 60_000), 'connected');
  assert.equal(linkDisplayAt('offline', true, HOLD_MS - 1, 60_000), 'connected');
  assert.equal(linkDisplayAt('offline', true, HOLD_MS, 60_000), 'reconnecting');
  assert.equal(linkDisplayAt('connecting', true, GIVE_UP_MS - 1, 60_000), 'reconnecting');
  assert.equal(linkDisplayAt('offline', true, GIVE_UP_MS, 60_000), 'offline');
});

test('a cold start shows connecting instead of a disconnect until the grace period ends', () => {
  assert.equal(linkDisplayAt('connecting', false, 0, 100), 'connecting');
  assert.equal(linkDisplayAt('offline', false, 0, GIVE_UP_MS - 1), 'connecting');
  assert.equal(linkDisplayAt('offline', false, 0, GIVE_UP_MS), 'offline');
});

test('pairing states are never smoothed', () => {
  assert.equal(linkDisplayAt('unpaired', true, 0, 0), 'unpaired');
  assert.equal(linkDisplayAt('restoring', false, 0, 0), 'restoring');
});
