import {
  DEFAULT_MISSIONS,
  type MissionContext,
  type MissionDefinition,
  type MissionHudState,
  type MissionMarkerHandle,
  type MissionMarkerTarget,
  type MissionStatus,
} from './MissionTypes.ts';
import { MissionStateMachine } from './MissionStateMachine.ts';

export interface MissionManagerOptions {
  /** How long completion/failure feedback stays on screen before advancing. */
  feedbackDurationSec?: number;
}

interface MissionFeedback {
  text: string;
  kind: 'completed' | 'failed';
}

/**
 * Runs an ordered mission set and drives the world-space marker + HUD snapshot.
 *
 * The manager owns the mission lifecycle (start, feedback, advance, restart) and
 * is deliberately independent of Babylon.js so it can be tested with a fake
 * marker. `Game` supplies a real marker via `createMissionMarker`.
 */
export class MissionManager {
  private readonly marker: MissionMarkerHandle;
  private readonly definitions: MissionDefinition[];
  private readonly feedbackDurationSec: number;

  private mission: MissionStateMachine | null = null;
  private currentIndex = -1;
  private feedbackTimer = 0;
  private feedback: MissionFeedback | null = null;
  private allComplete = false;
  private disposed = false;

  constructor(
    marker: MissionMarkerHandle,
    definitions: MissionDefinition[] = DEFAULT_MISSIONS,
    options: MissionManagerOptions = {},
  ) {
    this.marker = marker;
    this.definitions = definitions;
    this.feedbackDurationSec = Math.max(0, options.feedbackDurationSec ?? 3.5);
  }

  public start(): void {
    this.startMission(0);
  }

  public getCurrentIndex(): number {
    return this.currentIndex;
  }

  public getCurrentMissionId(): string | null {
    return this.mission?.definition.id ?? null;
  }

  public getStatus(): MissionStatus | null {
    if (this.allComplete) {
      return 'Completed';
    }
    return this.mission?.status ?? null;
  }

  public getTarget(): MissionMarkerTarget | null {
    const target = this.mission?.currentTarget;
    if (!target) {
      return null;
    }
    return { x: target.position.x, z: target.position.z, radius: target.radius };
  }

  public getHudState(): MissionHudState | null {
    if (this.allComplete) {
      return {
        title: 'All Missions Complete',
        objective: 'Press M to replay the mission set.',
        status: 'Completed',
        timeRemainingSec: null,
        checkpointIndex: 0,
        checkpointTotal: 0,
        feedback: this.feedback?.text ?? null,
        feedbackKind: this.feedback?.kind ?? null,
      };
    }

    const mission = this.mission;
    if (!mission) {
      return null;
    }

    return {
      title: mission.definition.title,
      objective: mission.definition.objective,
      status: mission.status,
      timeRemainingSec: mission.timeRemaining,
      checkpointIndex: mission.checkpointIndex,
      checkpointTotal: mission.checkpointTotal,
      feedback: this.feedback?.text ?? null,
      feedbackKind: this.feedback?.kind ?? null,
    };
  }

  public update(dt: number, context: MissionContext): void {
    if (this.disposed) {
      return;
    }

    const mission = this.mission;
    if (!mission) {
      return;
    }

    this.marker.update(dt);

    if (mission.status === 'Active') {
      mission.update(dt, context);
      const updatedStatus = mission.status as MissionStatus;
      if (updatedStatus === 'Completed') {
        this.beginFeedback('Mission complete!', 'completed');
        this.marker.setStatus('Completed');
      } else if (updatedStatus === 'Failed') {
        this.beginFeedback('Mission failed!', 'failed');
        this.marker.setStatus('Failed');
      } else {
        // Checkpoint missions move the objective while still active.
        this.syncMarkerTarget();
      }
    }

    if (this.mission && this.mission.status !== 'Active') {
      if (this.feedbackTimer > 0) {
        this.feedbackTimer = Math.max(0, this.feedbackTimer - Math.max(0, dt));
      }
      if (this.feedbackTimer <= 0) {
        this.handleFeedbackEnd();
      }
    }
  }

  /**
   * Manual control (bound to `M`): restarts the current mission while active,
   * skips feedback to advance/restart afterwards, and replays the set when done.
   */
  public restartOrAdvance(): void {
    if (this.disposed) {
      return;
    }

    if (this.allComplete) {
      this.startMission(0);
      return;
    }

    const mission = this.mission;
    if (!mission) {
      this.startMission(0);
      return;
    }

    if (mission.status === 'Active') {
      mission.restart();
      this.feedback = null;
      this.feedbackTimer = 0;
      this.marker.setStatus('Active');
      this.syncMarkerTarget();
      return;
    }

    this.handleFeedbackEnd();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.mission = null;
    this.feedback = null;
    this.marker.dispose();
  }

  private startMission(index: number): void {
    const definition = this.definitions[index];
    if (!definition) {
      return;
    }

    this.currentIndex = index;
    this.mission = new MissionStateMachine(definition);
    this.mission.start();
    this.feedback = null;
    this.feedbackTimer = 0;
    this.allComplete = false;
    this.marker.setStatus('Active');
    this.syncMarkerTarget();
  }

  private beginFeedback(text: string, kind: 'completed' | 'failed'): void {
    this.feedback = { text, kind };
    this.feedbackTimer = this.feedbackDurationSec;
  }

  private handleFeedbackEnd(): void {
    const mission = this.mission;
    if (!mission) {
      return;
    }

    if (mission.status === 'Completed') {
      const nextIndex = this.currentIndex + 1;
      if (nextIndex < this.definitions.length) {
        this.startMission(nextIndex);
      } else {
        this.allComplete = true;
        this.currentIndex = this.definitions.length;
        this.mission = null;
        this.marker.setTarget(null);
        this.marker.setStatus('Inactive');
        this.feedback = { text: 'All missions complete!', kind: 'completed' };
        this.feedbackTimer = 0;
      }
      return;
    }

    // Failure restarts the same mission so the player can try again.
    this.startMission(this.currentIndex);
  }

  private syncMarkerTarget(): void {
    this.marker.setTarget(this.getTarget());
  }
}
