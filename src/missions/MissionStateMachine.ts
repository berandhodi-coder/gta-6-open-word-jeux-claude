import type {
  MissionCheckpoint,
  MissionContext,
  MissionDefinition,
  MissionStatus,
  Vec3,
} from './MissionTypes.ts';

export interface MissionTarget {
  position: Vec3;
  radius: number;
}

/**
 * Horizontal distance helper. Mission zones are authored on the ground plane,
 * so the player capsule's height must not affect proximity checks.
 */
export function distanceXZ(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * Deterministic mission state machine.
 *
 * Transitions:
 *   Inactive -> Active (start/restart)
 *   Active   -> Completed (objective satisfied)
 *   Active   -> Failed (time limit reached)
 *   Completed/Failed -> Active (restart)
 *
 * Completion is evaluated before the timer so a player standing in the zone at
 * the exact moment the clock hits zero still completes the mission.
 */
export class MissionStateMachine {
  public readonly definition: MissionDefinition;

  private _status: MissionStatus = 'Inactive';
  private _elapsed = 0;
  private _checkpointIndex = 0;
  /**
   * Checkpoint the player just reached. The next checkpoint cannot advance
   * until the player leaves this zone, so overlapping or adjacent zones cannot
   * consume multiple checkpoints while the player stands still.
   */
  private _pendingExitCheckpoint: MissionCheckpoint | null = null;

  constructor(definition: MissionDefinition) {
    this.definition = definition;
  }

  public get status(): MissionStatus {
    return this._status;
  }

  public get elapsedSeconds(): number {
    return this._elapsed;
  }

  public get timeLimitSec(): number | null {
    return this.definition.timeLimitSec ?? null;
  }

  public get timeRemaining(): number | null {
    const limit = this.timeLimitSec;
    if (limit === null) {
      return null;
    }
    return Math.max(0, limit - this._elapsed);
  }

  public get checkpointIndex(): number {
    return this._checkpointIndex;
  }

  public get checkpointTotal(): number {
    return this.definition.completion.kind === 'checkpoints'
      ? this.definition.completion.checkpoints.length
      : 0;
  }

  public get currentTarget(): MissionTarget | null {
    const completion = this.definition.completion;
    switch (completion.kind) {
      case 'reach-location':
      case 'deliver-vehicle':
        return { position: completion.position, radius: completion.radius };
      case 'checkpoints': {
        const index = Math.min(
          this._checkpointIndex,
          completion.checkpoints.length - 1,
        );
        const checkpoint = completion.checkpoints[index];
        return checkpoint ? { position: checkpoint.position, radius: checkpoint.radius } : null;
      }
    }
  }

  public start(): void {
    if (this._status !== 'Active') {
      this.resetToActive();
    }
  }

  public restart(): void {
    this.resetToActive();
  }

  /**
   * Advances mission time by `dt` seconds of real elapsed time supplied by the
   * caller. Non-finite/non-positive deltas are ignored. Large deltas are
   * applied in full so timers stay accurate after low-FPS frames or long
   * frame gaps; `timeRemaining` clamps at zero so timers never go negative.
   */
  public update(dt: number, context: MissionContext): void {
    if (this._status !== 'Active') {
      return;
    }

    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    this._elapsed += step;

    if (this.evaluateObjective(context)) {
      this._status = 'Completed';
      return;
    }

    const limit = this.timeLimitSec;
    if (limit !== null && this._elapsed >= limit) {
      this._status = 'Failed';
    }
  }

  private resetToActive(): void {
    this._status = 'Active';
    this._elapsed = 0;
    this._checkpointIndex = 0;
    this._pendingExitCheckpoint = null;
  }

  private evaluateObjective(context: MissionContext): boolean {
    const completion = this.definition.completion;
    switch (completion.kind) {
      case 'reach-location':
        return (
          (!completion.requireOnFoot || !context.isDriving) &&
          distanceXZ(context.playerPosition, completion.position) <= completion.radius
        );
      case 'deliver-vehicle':
        return (
          context.isDriving &&
          distanceXZ(context.playerPosition, completion.position) <= completion.radius
        );
      case 'checkpoints': {
        if (completion.requireVehicle && !context.isDriving) {
          return false;
        }

        // Require a leave/re-entry transition between checkpoints. Without
        // this, standing in an overlap would consume several checkpoints.
        if (this._pendingExitCheckpoint) {
          const stillInside =
            distanceXZ(context.playerPosition, this._pendingExitCheckpoint.position) <=
            this._pendingExitCheckpoint.radius;
          if (stillInside) {
            return false;
          }
          this._pendingExitCheckpoint = null;
        }

        const checkpoint = completion.checkpoints[this._checkpointIndex];
        if (!checkpoint) {
          return this._checkpointIndex >= completion.checkpoints.length;
        }
        if (distanceXZ(context.playerPosition, checkpoint.position) > checkpoint.radius) {
          return false;
        }

        this._checkpointIndex += 1;
        if (this._checkpointIndex >= completion.checkpoints.length) {
          return true;
        }
        this._pendingExitCheckpoint = checkpoint;
        return false;
      }
    }
  }
}
