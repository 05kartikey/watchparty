import test from 'node:test';
import assert from 'node:assert/strict';
import { ClockSyncEstimator } from '../src/clockSync';

test('ClockSyncEstimator chooses lowest-RTT sample to filter jitter spikes', () => {
  const clock = new ClockSyncEstimator({ windowSize: 8 });
  const trueServerMinusMono = 1_700_000_000_000;

  // Noisy high-RTT spike (asymmetric delay pushes offset off by 150ms)
  assert.equal(
    clock.addSample(1000, trueServerMinusMono + 1050 + 150, 1400),
    true,
  );
  // Clean low-RTT symmetric sample (RTT = 20ms)
  assert.equal(
    clock.addSample(2000, trueServerMinusMono + 2010, 2020),
    true,
  );
  // Another noisy spike
  assert.equal(
    clock.addSample(3000, trueServerMinusMono + 3200, 3500),
    true,
  );

  assert.equal(clock.getRttMs(), 20);
  assert.equal(clock.getOffsetMs(), trueServerMinusMono);
  assert.equal(clock.serverNow(5000, 0), trueServerMinusMono + 5000);
});

test('ClockSyncEstimator rejects invalid or absurd RTT samples', () => {
  const clock = new ClockSyncEstimator();
  assert.equal(clock.addSample(500, 1000, 400), false); // negative RTT
  assert.equal(clock.addSample(0, 1000, 25_000), false); // >10s RTT
  assert.equal(clock.addSample(Number.NaN, 1000, 10), false);
  assert.equal(clock.hasEstimate(), false);
});

test('ClockSyncEstimator clears samples when PC sleep / clock jump is detected', () => {
  const clock = new ClockSyncEstimator({ sleepJumpThresholdMs: 5000 });
  clock.addSample(0, 1_000_000, 20);
  assert.equal(clock.checkForClockJump(1_000_000, 0), false);
  assert.equal(clock.checkForClockJump(1_001_000, 1000), false);
  assert.equal(clock.hasEstimate(), true);

  // Laptop slept for 60s (wall jumped 60s while monotonic moved 1s)
  assert.equal(clock.checkForClockJump(1_061_000, 2000), true);
  assert.equal(clock.hasEstimate(), false);
});
