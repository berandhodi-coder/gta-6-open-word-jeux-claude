import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MissionStateMachine,
  distanceXZ,
} from '../src/missions/MissionStateMachine.ts';
import { MissionManager } from '../src/missions/MissionManager.ts';
import type {
  MissionContext,
  MissionDefinition,
  MissionMarkerHandle,
  MissionMarkerTarget,
  MissionStatus,
} from '../src/missions/MissionTypes.ts';

const onFootAt = (x: number, z: number): MissionContext => ({
  playerPosition: { x, y: 0, z },
  isDriving: false,
});

const drivingAt = (x: number, z: number): MissionContext => ({
  playerPosition: { x, y: 0, z },
  isDriving: true,
});

function reachMission(overrides: Partial<MissionDefinition> = {}): MissionDefinition {
  return {
    id: 'reach',
    title: 'Reach',
    objective: 'Reach the marker.',
    completion: {
      kind: 'reach-location',
      position: { x: 0, y: 0, z: 0 },
      radius: 2,
      requireOnFoot: false,
    },
    ...overrides,
  };
}

function deliverMission(overrides: Partial<MissionDefinition> = {}): MissionDefinition {
  return {
    id: 'deliver',
    title: 'Deliver',
    objective: 'Deliver the car.',
    completion: {
      kind: 'deliver-vehicle',
      position: { x: 0, y: 0, z: 0 },
      radius: 2,
    },
    ...overrides,
  };
}

function checkpointMission(): MissionDefinition {
  return {
    id: 'checkpoints',
    title: 'Checkpoints',
    objective: 'Hit every checkpoint.',
    completion: {
      kind: 'checkpoints',
      checkpoints: [
        { id: 'cp1', position: { x: 0, y: 0, z: 0 }, radius: 1 },
        { id: 'cp2', position: { x: 10, y: 0, z: 0 }, radius: 1 },
        { id: 'cp3', position: { x: 20, y: 0, z: 0 }, radius: 1 },
      ],
      requireVehicle: false,
    },
    timeLimitSec: 30,
  };
}

class FakeMarker implements MissionMarkerHandle {
  public targets: Array<MissionMarkerTarget | null> = [];
  public statuses: MissionStatus[] = [];
  public updates = 0;
  public disposed = false;

  public setTarget(target: MissionMarkerTarget | null): void {
    this.targets.push(target);
  }

  public setStatus(status: MissionStatus): void {
    this.statuses.push(status);
  }

  public update(): void {
    this.updates += 1;
  }

  public dispose(): void {
    this.disposed = true;
  }

  public lastTarget(): MissionMarkerTarget | null {
    return this.targets.length > 0 ? this.targets[this.targets.length - 1] : null;
  }

  public lastStatus(): MissionStatus | null {
    return this.statuses.length > 0 ? this.statuses[this.statuses.length - 1] : null;
  }
}

// ---------------------------------------------------------------------------
// MissionStateMachine
// ---------------------------------------------------------------------------

test('state machine starts inactive and activates on start', () => {
  const machine = new MissionStateMachine(reachMission());
  assert.equal(machine.status, 'Inactive');
  machine.start();
  assert.equal(machine.status, 'Active');
  assert.equal(machine.elapsedSeconds, 0);
});

test('reach-location completes when the player enters the radius', () => {
  const machine = new MissionStateMachine(reachMission());
  machine.start();

  machine.update(0.1, onFootAt(5, 0));
  assert.equal(machine.status, 'Active');

  machine.update(0.1, onFootAt(1.5, 0));
  assert.equal(machine.status, 'Completed');
});

test('reach-location with requireOnFoot ignores a player inside a vehicle', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 0, y: 0, z: 0 },
        radius: 2,
        requireOnFoot: true,
      },
    }),
  );
  machine.start();

  machine.update(0.1, drivingAt(0, 0));
  assert.equal(machine.status, 'Active');

  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.status, 'Completed');
});

test('deliver-vehicle only completes while driving', () => {
  const machine = new MissionStateMachine(deliverMission());
  machine.start();

  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.status, 'Active');

  machine.update(0.1, drivingAt(0, 0));
  assert.equal(machine.status, 'Completed');
});

test('timer expiry fails the mission', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 100, y: 0, z: 0 },
        radius: 1,
        requireOnFoot: false,
      },
      timeLimitSec: 1,
    }),
  );
  machine.start();

  machine.update(0.4, onFootAt(0, 0));
  assert.equal(machine.status, 'Active');
  assert.ok(machine.timeRemaining !== null && machine.timeRemaining > 0);

  machine.update(0.7, onFootAt(0, 0));
  assert.equal(machine.status, 'Failed');
  assert.equal(machine.timeRemaining, 0);
});

test('completion wins over timer expiry on the same step', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 0, y: 0, z: 0 },
        radius: 2,
        requireOnFoot: false,
      },
      timeLimitSec: 1,
    }),
  );
  machine.start();

  machine.update(1, onFootAt(0, 0));
  assert.equal(machine.status, 'Completed');
});

test('large frame delta expires the mission and clamps remaining time', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 100, y: 0, z: 0 },
        radius: 1,
        requireOnFoot: false,
      },
      timeLimitSec: 10,
    }),
  );
  machine.start();

  machine.update(25, onFootAt(0, 0));

  assert.equal(machine.status, 'Failed');
  assert.equal(machine.elapsedSeconds, 25);
  assert.equal(machine.timeRemaining, 0);
});

test('large frame delta still completes when the objective is satisfied', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 0, y: 0, z: 0 },
        radius: 2,
        requireOnFoot: false,
      },
      timeLimitSec: 5,
    }),
  );
  machine.start();

  machine.update(10, onFootAt(0, 0));

  assert.equal(machine.status, 'Completed');
});

test('large frame delta within the limit preserves remaining time', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 100, y: 0, z: 0 },
        radius: 1,
        requireOnFoot: false,
      },
      timeLimitSec: 100,
    }),
  );
  machine.start();

  machine.update(30, onFootAt(0, 0));

  assert.equal(machine.status, 'Active');
  assert.equal(machine.elapsedSeconds, 30);
  assert.equal(machine.timeRemaining, 70);
});

test('sequential large frame deltas expire once total exceeds the limit', () => {
  const machine = new MissionStateMachine(
    reachMission({
      completion: {
        kind: 'reach-location',
        position: { x: 100, y: 0, z: 0 },
        radius: 1,
        requireOnFoot: false,
      },
      timeLimitSec: 10,
    }),
  );
  machine.start();

  machine.update(6, onFootAt(0, 0));
  assert.equal(machine.status, 'Active');
  assert.equal(machine.timeRemaining, 4);

  machine.update(6, onFootAt(0, 0));
  assert.equal(machine.status, 'Failed');
  assert.equal(machine.elapsedSeconds, 12);
  assert.equal(machine.timeRemaining, 0);
});

test('checkpoints advance in order and complete on the last one', () => {
  const machine = new MissionStateMachine(checkpointMission());
  machine.start();
  assert.equal(machine.checkpointTotal, 3);
  assert.deepEqual(machine.currentTarget?.position, { x: 0, y: 0, z: 0 });

  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.status, 'Active');
  assert.equal(machine.checkpointIndex, 1);
  assert.deepEqual(machine.currentTarget?.position, { x: 10, y: 0, z: 0 });

  machine.update(0.1, onFootAt(10, 0));
  assert.equal(machine.checkpointIndex, 2);
  assert.deepEqual(machine.currentTarget?.position, { x: 20, y: 0, z: 0 });

  machine.update(0.1, onFootAt(20, 0));
  assert.equal(machine.status, 'Completed');
  assert.equal(machine.checkpointIndex, 3);
});

test('checkpoints ignore progress when a vehicle is required but absent', () => {
  const definition = checkpointMission();
  if (definition.completion.kind !== 'checkpoints') {
    throw new Error('expected checkpoint mission');
  }
  definition.completion.requireVehicle = true;

  const machine = new MissionStateMachine(definition);
  machine.start();
  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 0);
  assert.equal(machine.status, 'Active');
});

test('overlapping checkpoints do not advance while the player remains inside', () => {
  const machine = new MissionStateMachine({
    id: 'overlap',
    title: 'Overlap',
    objective: 'Hit overlapping checkpoints.',
    completion: {
      kind: 'checkpoints',
      checkpoints: [
        { id: 'cp1', position: { x: 0, y: 0, z: 0 }, radius: 5 },
        { id: 'cp2', position: { x: 1, y: 0, z: 0 }, radius: 5 },
        { id: 'cp3', position: { x: 10, y: 0, z: 0 }, radius: 1 },
      ],
      requireVehicle: false,
    },
    timeLimitSec: 60,
  });
  machine.start();

  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 1);

  // Still inside cp1 (and cp2) - must not consume cp2.
  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 1);
  assert.equal(machine.status, 'Active');

  machine.update(0.1, onFootAt(1, 0));
  assert.equal(machine.checkpointIndex, 1);

  // Leave cp1 without entering cp2, then re-enter cp2 deliberately.
  machine.update(0.1, onFootAt(20, 0));
  assert.equal(machine.checkpointIndex, 1);

  machine.update(0.1, onFootAt(1, 0));
  assert.equal(machine.checkpointIndex, 2);

  machine.update(0.1, onFootAt(10, 0));
  assert.equal(machine.status, 'Completed');
  assert.equal(machine.checkpointIndex, 3);
});

test('immediately adjacent checkpoints progress only after crossing the boundary', () => {
  const machine = new MissionStateMachine({
    id: 'adjacent',
    title: 'Adjacent',
    objective: 'Hit adjacent checkpoints.',
    completion: {
      kind: 'checkpoints',
      checkpoints: [
        { id: 'cp1', position: { x: 0, y: 0, z: 0 }, radius: 1 },
        { id: 'cp2', position: { x: 2, y: 0, z: 0 }, radius: 1 },
      ],
      requireVehicle: false,
    },
  });
  machine.start();

  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 1);

  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 1);
  assert.equal(machine.status, 'Active');

  machine.update(0.1, onFootAt(2, 0));
  assert.equal(machine.status, 'Completed');
  assert.equal(machine.checkpointIndex, 2);
});

test('restart resets status, elapsed time, and checkpoint progress', () => {
  const machine = new MissionStateMachine(checkpointMission());
  machine.start();
  machine.update(5, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 1);

  machine.restart();
  assert.equal(machine.status, 'Active');
  assert.equal(machine.elapsedSeconds, 0);
  assert.equal(machine.checkpointIndex, 0);

  // A stale leave/re-entry guard would block re-reaching the first checkpoint.
  machine.update(0.1, onFootAt(0, 0));
  assert.equal(machine.checkpointIndex, 1);
});

test('non-finite or negative dt does not advance the timer', () => {
  const machine = new MissionStateMachine(
    reachMission({ timeLimitSec: 10 }),
  );
  machine.start();
  machine.update(-5, onFootAt(50, 0));
  machine.update(Number.NaN, onFootAt(50, 0));
  assert.equal(machine.elapsedSeconds, 0);
  assert.equal(machine.status, 'Active');
});

test('distanceXZ ignores vertical offset', () => {
  assert.equal(distanceXZ({ x: 0, y: 100, z: 0 }, { x: 3, y: -100, z: 4 }), 5);
});

// ---------------------------------------------------------------------------
// MissionManager
// ---------------------------------------------------------------------------

test('manager starts the first mission and exposes its marker target', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(marker, [reachMission()]);
  manager.start();

  assert.equal(manager.getCurrentIndex(), 0);
  assert.equal(manager.getCurrentMissionId(), 'reach');
  assert.equal(manager.getStatus(), 'Active');
  assert.deepEqual(marker.lastTarget(), { x: 0, z: 0, radius: 2 });
  assert.equal(marker.lastStatus(), 'Active');
  assert.equal(manager.getHudState()?.title, 'Reach');
});

test('manager advances to the next mission after completion feedback', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(marker, [reachMission(), deliverMission()], {
    feedbackDurationSec: 0,
  });
  manager.start();

  manager.update(0.1, onFootAt(0, 0));
  assert.equal(manager.getCurrentIndex(), 1);
  assert.equal(manager.getCurrentMissionId(), 'deliver');
  assert.equal(manager.getStatus(), 'Active');
  assert.deepEqual(marker.lastTarget(), { x: 0, z: 0, radius: 2 });
});

test('manager reports all complete and hides the marker after the last mission', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(marker, [reachMission(), deliverMission()], {
    feedbackDurationSec: 0,
  });
  manager.start();

  manager.update(0.1, onFootAt(0, 0)); // completes reach, advances to deliver
  manager.update(0.1, drivingAt(0, 0)); // completes deliver

  assert.equal(manager.getStatus(), 'Completed');
  assert.equal(manager.getTarget(), null);
  assert.equal(manager.getHudState()?.title, 'All Missions Complete');
  assert.equal(marker.lastTarget(), null);
  assert.equal(marker.lastStatus(), 'Inactive');
});

test('manager restarts the same mission after a failure', () => {
  const marker = new FakeMarker();
  const timed: MissionDefinition = reachMission({
    completion: {
      kind: 'reach-location',
      position: { x: 100, y: 0, z: 0 },
      radius: 1,
      requireOnFoot: false,
    },
    timeLimitSec: 1,
  });
  const manager = new MissionManager(marker, [timed], { feedbackDurationSec: 0 });
  manager.start();

  manager.update(2, onFootAt(0, 0));

  assert.equal(manager.getCurrentIndex(), 0);
  assert.equal(manager.getStatus(), 'Active');
  assert.equal(manager.getHudState()?.timeRemainingSec, 1);
});

test('manual restart while active resets the mission timer', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(
    marker,
    [reachMission({ timeLimitSec: 10 })],
  );
  manager.start();

  manager.update(4, onFootAt(50, 0));
  assert.equal(manager.getHudState()?.timeRemainingSec, 6);

  manager.restartOrAdvance();
  assert.equal(manager.getStatus(), 'Active');
  assert.equal(manager.getHudState()?.timeRemainingSec, 10);
});

test('manual advance skips feedback and replays the set after completion', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(marker, [reachMission()], {
    feedbackDurationSec: 99,
  });
  manager.start();

  manager.update(0.1, onFootAt(0, 0));
  assert.equal(manager.getStatus(), 'Completed');

  manager.restartOrAdvance(); // completes the only mission -> all complete
  assert.equal(manager.getStatus(), 'Completed');
  assert.equal(manager.getTarget(), null);

  manager.restartOrAdvance(); // replay
  assert.equal(manager.getCurrentIndex(), 0);
  assert.equal(manager.getStatus(), 'Active');
});

test('manager updates the marker to the next checkpoint', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(marker, [checkpointMission()], {
    feedbackDurationSec: 0,
  });
  manager.start();

  manager.update(0.1, onFootAt(0, 0));
  assert.deepEqual(marker.lastTarget(), { x: 10, z: 0, radius: 1 });
  assert.equal(manager.getHudState()?.checkpointIndex, 1);
  assert.equal(manager.getHudState()?.checkpointTotal, 3);

  manager.update(0.1, onFootAt(10, 0));
  assert.deepEqual(marker.lastTarget(), { x: 20, z: 0, radius: 1 });
});

test('dispose releases the marker and makes updates inert', () => {
  const marker = new FakeMarker();
  const manager = new MissionManager(marker, [reachMission()]);
  manager.start();

  manager.dispose();
  assert.equal(marker.disposed, true);

  const updatesBefore = marker.updates;
  manager.update(0.1, onFootAt(0, 0));
  assert.equal(marker.updates, updatesBefore);

  manager.dispose(); // idempotent
  assert.equal(marker.disposed, true);
});
