/**
 * Data-driven mission definitions and shared mission contracts.
 *
 * This module is intentionally free of Babylon.js/DOM imports so the mission
 * rules can be unit tested in plain Node.
 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type MissionStatus = 'Inactive' | 'Active' | 'Completed' | 'Failed';

export interface MissionCheckpoint {
  id: string;
  position: Vec3;
  radius: number;
}

/**
 * Completion rules. Each mission picks exactly one strategy.
 * - `reach-location`: arrive within radius (optionally on foot).
 * - `deliver-vehicle`: arrive within radius while driving.
 * - `checkpoints`: hit every checkpoint in order before the timer expires.
 */
export type MissionCompletion =
  | { kind: 'reach-location'; position: Vec3; radius: number; requireOnFoot: boolean }
  | { kind: 'deliver-vehicle'; position: Vec3; radius: number }
  | { kind: 'checkpoints'; checkpoints: MissionCheckpoint[]; requireVehicle: boolean };

export interface MissionDefinition {
  /** Stable identifier used by tests, HUD, and future save systems. */
  id: string;
  title: string;
  objective: string;
  completion: MissionCompletion;
  /** Optional limit in seconds. When omitted the mission has no timer. */
  timeLimitSec?: number;
}

export interface MissionContext {
  playerPosition: Vec3;
  isDriving: boolean;
}

/**
 * Snapshot rendered by the HUD mission panel.
 */
export interface MissionHudState {
  title: string;
  objective: string;
  status: MissionStatus;
  timeRemainingSec: number | null;
  checkpointIndex: number;
  checkpointTotal: number;
  feedback: string | null;
  feedbackKind: 'completed' | 'failed' | null;
}

export interface MissionMarkerTarget {
  x: number;
  z: number;
  radius: number;
}

/**
 * Rendering seam for the world-space objective marker. Kept as an interface so
 * the mission manager can be tested with a deterministic fake.
 */
export interface MissionMarkerHandle {
  setTarget(target: MissionMarkerTarget | null): void;
  setStatus(status: MissionStatus): void;
  update(dt: number): void;
  dispose(): void;
}

/**
 * Default playable mission set. Positions stay inside the 160m test arena and
 * avoid the fixed obstacle course where possible.
 */
export const DEFAULT_MISSIONS: MissionDefinition[] = [
  {
    id: 'm1-meet-contact',
    title: 'Meet the Contact',
    objective: 'Reach the plaza marker on foot.',
    completion: {
      kind: 'reach-location',
      position: { x: 0, y: 0, z: 52 },
      radius: 4,
      requireOnFoot: true,
    },
    timeLimitSec: 90,
  },
  {
    id: 'm2-vehicle-delivery',
    title: 'Vehicle Delivery',
    objective: 'Drive a car to the delivery point.',
    completion: {
      kind: 'deliver-vehicle',
      position: { x: 42, y: 0, z: 18 },
      radius: 5,
    },
    timeLimitSec: 120,
  },
  {
    id: 'm3-checkpoint-rush',
    title: 'Checkpoint Rush',
    objective: 'Hit all checkpoints before time runs out.',
    completion: {
      kind: 'checkpoints',
      checkpoints: [
        { id: 'cp1', position: { x: -40, y: 0, z: 20 }, radius: 4 },
        { id: 'cp2', position: { x: 0, y: 0, z: -40 }, radius: 4 },
        { id: 'cp3', position: { x: 40, y: 0, z: -40 }, radius: 4 },
      ],
      requireVehicle: false,
    },
    timeLimitSec: 75,
  },
];
