import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeFrameTiming } from '../src/core/frameTiming.ts';

const MAX_SIM_DT = 0.25;

test('clamps simulation delta but keeps full mission delta at low FPS', () => {
  const timing = computeFrameTiming(0.5, MAX_SIM_DT);
  assert.equal(timing.simulationDt, MAX_SIM_DT);
  assert.equal(timing.missionDt, 0.5);
});

test('keeps full mission delta for a long frame gap', () => {
  const timing = computeFrameTiming(12.5, MAX_SIM_DT);
  assert.equal(timing.simulationDt, MAX_SIM_DT);
  assert.equal(timing.missionDt, 12.5);
});

test('does not clamp the mission delta to the simulation cap', () => {
  const timing = computeFrameTiming(3, MAX_SIM_DT);
  assert.ok(timing.missionDt > timing.simulationDt);
});

test('ignores negative frame deltas', () => {
  assert.deepEqual(computeFrameTiming(-1, MAX_SIM_DT), {
    simulationDt: 0,
    missionDt: 0,
  });
});

test('ignores non-finite frame deltas', () => {
  assert.deepEqual(computeFrameTiming(Number.NaN, MAX_SIM_DT), {
    simulationDt: 0,
    missionDt: 0,
  });
  assert.deepEqual(computeFrameTiming(Number.POSITIVE_INFINITY, MAX_SIM_DT), {
    simulationDt: 0,
    missionDt: 0,
  });
});

test('handles an invalid simulation cap defensively', () => {
  assert.deepEqual(computeFrameTiming(0.5, Number.NaN), {
    simulationDt: 0,
    missionDt: 0.5,
  });
});
