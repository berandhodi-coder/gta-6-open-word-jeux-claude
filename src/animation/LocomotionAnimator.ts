import type { AnimationGroup } from '@babylonjs/core';

/**
 * Canonical locomotion states driven by real player/NPC physics & navigation telemetry.
 */
export type LocomotionState =
  | 'idle'
  | 'walk'
  | 'run'
  | 'jump'
  | 'strafeLeft'
  | 'strafeRight'
  | 'turnLeft'
  | 'turnRight';

/**
 * Canonical animation clip keys mapped from the supplied Mixamo locomotion packs.
 */
export type LocomotionClipKey =
  | 'idle'
  | 'walk'
  | 'run'
  | 'jump'
  | 'strafeLeft'
  | 'strafeRight'
  | 'turnLeft'
  | 'turnRight';

/**
 * Minimal runtime interface over Babylon's `AnimationGroup` so locomotion blending
 * and state transitions work identically in WebGL, NullEngine, and pure unit tests.
 */
export interface PlayableAnimationClip {
  readonly name: string;
  weight: number;
  speedRatio: number;
  readonly isPlaying: boolean;
  start(loop?: boolean, speedRatio?: number): unknown;
  stop(skipOnAnimationEnd?: boolean): unknown;
}

export type LocomotionClipMap = Partial<Record<LocomotionClipKey, PlayableAnimationClip>>;

export interface LocomotionTelemetry {
  /** Actual horizontal movement speed in world m/s. */
  horizontalSpeedMs: number;
  /** Signed vertical velocity in world m/s. */
  verticalVelocityMs: number;
  /** Whether the physics character controller reports grounded contact. */
  isGrounded: boolean;
  /** Whether sprint is actively engaged. */
  isSprinting: boolean;
  /** Whether the character is aiming/strafing (forces facing camera forward). */
  isAiming: boolean;
  /** Movement projection along character-local right (+1) / left (-1), normalized [-1, 1]. */
  localMoveX: number;
  /** Movement projection along character-local forward (+1) / backward (-1), normalized [-1, 1]. */
  localMoveZ: number;
  /** Signed angular turn rate of character visual facing in rad/s (+left/-right or vice versa). */
  yawRateRadPerSec: number;
  /** Optional override for whether the character should be playing locomotion at all. */
  enabled?: boolean;
}

export interface LocomotionAnimatorOptions {
  /** Reference walk clip ground speed (m/s) used to scale playback speedRatio against foot sliding. */
  walkReferenceSpeedMs?: number;
  /** Reference run clip ground speed (m/s) used when a dedicated run clip is available. */
  runReferenceSpeedMs?: number;
  /** Reference strafe clip ground speed (m/s). */
  strafeReferenceSpeedMs?: number;
  /** Cross-fade blend time in seconds for ground locomotion transitions. */
  blendDurationSec?: number;
  /** Faster cross-fade blend time in seconds when entering/leaving jump. */
  jumpBlendDurationSec?: number;
  /** Speed threshold below which horizontal motion settles into idle. */
  idleSpeedThresholdMs?: number;
  /** Minimum in-place angular speed (rad/s) to trigger turnLeft/turnRight clips. */
  turnRateThresholdRadPerSec?: number;
}

interface ClipRuntime {
  key: LocomotionClipKey;
  clip: PlayableAnimationClip;
  weight: number;
  active: boolean;
  loop: boolean;
  speedRatio: number;
}

const ALL_CLIP_KEYS: readonly LocomotionClipKey[] = [
  'idle',
  'walk',
  'run',
  'jump',
  'strafeLeft',
  'strafeRight',
  'turnLeft',
  'turnRight',
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Pure, deterministic state selector that picks the desired locomotion state
 * from movement telemetry without mutating physics or camera behavior.
 */
export function selectLocomotionState(
  telemetry: LocomotionTelemetry,
  _availableClips?: ReadonlySet<LocomotionClipKey>,
  options: {
    idleSpeedThresholdMs?: number;
    turnRateThresholdRadPerSec?: number;
  } = {},
): LocomotionState {
  const idleThreshold = options.idleSpeedThresholdMs ?? 0.35;
  const turnThreshold = options.turnRateThresholdRadPerSec ?? 1.4;

  // Airborne / jumping always takes precedence over grounded locomotion.
  if (!telemetry.isGrounded) {
    return 'jump';
  }

  const speed = Number.isFinite(telemetry.horizontalSpeedMs) ? telemetry.horizontalSpeedMs : 0;

  if (speed > idleThreshold) {
    // Use strafe animations when lateral movement dominates (e.g., aiming sideways).
    const absX = Math.abs(telemetry.localMoveX);
    const absZ = Math.abs(telemetry.localMoveZ);
    if (absX > 0.55 && absX > absZ * 1.15 && !telemetry.isSprinting) {
      return telemetry.localMoveX < 0 ? 'strafeLeft' : 'strafeRight';
    }

    if (telemetry.isSprinting) {
      return 'run';
    }

    return 'walk';
  }

  // Stationary in-place turning (primarily when RMB aiming rotates the character in place).
  if (Math.abs(telemetry.yawRateRadPerSec) >= turnThreshold) {
    return telemetry.yawRateRadPerSec > 0 ? 'turnLeft' : 'turnRight';
  }

  return 'idle';
}

/**
 * Resolves a desired `LocomotionState` to the closest actually loaded clip key.
 */
export function resolveClipForState(
  state: LocomotionState,
  availableClips: ReadonlySet<LocomotionClipKey>,
): LocomotionClipKey | null {
  if (availableClips.has(state)) {
    return state;
  }

  switch (state) {
    case 'run':
      return availableClips.has('walk')
        ? 'walk'
        : availableClips.has('idle')
          ? 'idle'
          : null;
    case 'strafeLeft':
    case 'strafeRight':
      return availableClips.has('walk')
        ? 'walk'
        : availableClips.has('idle')
          ? 'idle'
          : null;
    case 'turnLeft':
    case 'turnRight':
    case 'jump':
      return availableClips.has('idle')
        ? 'idle'
        : availableClips.has('walk')
          ? 'walk'
          : null;
    case 'walk':
      return availableClips.has('idle') ? 'idle' : null;
    case 'idle':
      return null;
  }
}

/**
 * Computes playback `speedRatio` to match actual horizontal world velocity against
 * the authored clip speed, minimizing foot sliding without touching physics speed.
 */
export function computeFootMatchedSpeedRatio(
  clipKey: LocomotionClipKey,
  telemetry: LocomotionTelemetry,
  options: Required<
    Pick<
      LocomotionAnimatorOptions,
      'walkReferenceSpeedMs' | 'runReferenceSpeedMs' | 'strafeReferenceSpeedMs'
    >
  >,
): number {
  const speed = Math.max(0, telemetry.horizontalSpeedMs);
  if (clipKey === 'walk') {
    if (speed < 0.05) return 1;
    return clamp(speed / options.walkReferenceSpeedMs, 0.55, 1.85);
  }
  if (clipKey === 'run') {
    if (speed < 0.05) return 1;
    return clamp(speed / options.runReferenceSpeedMs, 0.65, 1.65);
  }
  if (clipKey === 'strafeLeft' || clipKey === 'strafeRight') {
    if (speed < 0.05) return 1;
    return clamp(speed / options.strafeReferenceSpeedMs, 0.6, 1.6);
  }
  return 1.0;
}

/**
 * Wraps a Babylon `AnimationGroup` in `PlayableAnimationClip`.
 */
export function adaptBabylonAnimationGroup(group: AnimationGroup): PlayableAnimationClip {
  return {
    name: group.name,
    get weight() {
      return group.weight;
    },
    set weight(val: number) {
      group.weight = val;
      group.setWeightForAllAnimatables(val);
    },
    get speedRatio() {
      return group.speedRatio;
    },
    set speedRatio(val: number) {
      group.speedRatio = val;
    },
    get isPlaying() {
      return group.isPlaying;
    },
    start(loop = true, speedRatio = 1.0) {
      return group.start(loop, speedRatio);
    },
    stop(skipOnAnimationEnd = true) {
      return group.stop(skipOnAnimationEnd);
    },
  };
}

/**
 * Coordinates Mixamo locomotion `AnimationGroup` clips with smooth cross-fades,
 * single-start protection (never restarts the active clip every frame), mutually
 * exclusive steady-state weights, and velocity-matched playback speed.
 */
export class LocomotionAnimator {
  private readonly clips = new Map<LocomotionClipKey, ClipRuntime>();
  private readonly availableKeys = new Set<LocomotionClipKey>();

  private readonly walkRefSpeed: number;
  private readonly runRefSpeed: number;
  private readonly strafeRefSpeed: number;
  private readonly blendDurationSec: number;
  private readonly jumpBlendDurationSec: number;
  private readonly idleSpeedThresholdMs: number;
  private readonly turnRateThresholdRadPerSec: number;

  private currentState: LocomotionState = 'idle';
  private activeClipKey: LocomotionClipKey | null = null;
  private airborneDebounceSec = 0;
  private disposed = false;

  constructor(clipMap: LocomotionClipMap = {}, options: LocomotionAnimatorOptions = {}) {
    this.walkRefSpeed = options.walkReferenceSpeedMs ?? 5.2;
    this.runRefSpeed = options.runReferenceSpeedMs ?? 8.5;
    this.strafeRefSpeed = options.strafeReferenceSpeedMs ?? 3.8;
    this.blendDurationSec = Math.max(0.01, options.blendDurationSec ?? 0.16);
    this.jumpBlendDurationSec = Math.max(0.01, options.jumpBlendDurationSec ?? 0.08);
    this.idleSpeedThresholdMs = options.idleSpeedThresholdMs ?? 0.35;
    this.turnRateThresholdRadPerSec = options.turnRateThresholdRadPerSec ?? 1.4;

    this.setClips(clipMap);
  }

  public setClips(clipMap: LocomotionClipMap): void {
    if (this.disposed) {
      return;
    }

    this.stopAll();
    this.clips.clear();
    this.availableKeys.clear();
    this.activeClipKey = null;

    for (const key of ALL_CLIP_KEYS) {
      const clip = clipMap[key];
      if (!clip) {
        continue;
      }
      clip.weight = 0;
      clip.stop(true);
      this.clips.set(key, {
        key,
        clip,
        weight: 0,
        active: false,
        loop: key !== 'jump',
        speedRatio: 1,
      });
      this.availableKeys.add(key);
    }

    // Start cleanly in idle if an idle clip exists.
    const initialKey = resolveClipForState('idle', this.availableKeys);
    if (initialKey) {
      this.activateClip(initialKey, 1, 1);
      this.activeClipKey = initialKey;
      this.currentState = 'idle';
    }
  }

  public getState(): LocomotionState {
    return this.currentState;
  }

  public getActiveClipKey(): LocomotionClipKey | null {
    return this.activeClipKey;
  }

  public getAvailableClipKeys(): ReadonlySet<LocomotionClipKey> {
    return this.availableKeys;
  }

  public getClipWeight(key: LocomotionClipKey): number {
    return this.clips.get(key)?.weight ?? 0;
  }

  public isClipPlaying(key: LocomotionClipKey): boolean {
    const rt = this.clips.get(key);
    return rt ? rt.active && rt.clip.isPlaying : false;
  }

  public stopAll(): void {
    for (const rt of this.clips.values()) {
      rt.weight = 0;
      rt.active = false;
      rt.clip.weight = 0;
      if (rt.clip.isPlaying) {
        rt.clip.stop(true);
      }
    }
    this.activeClipKey = null;
  }

  public update(dt: number, telemetry: LocomotionTelemetry): LocomotionState {
    if (this.disposed) {
      return this.currentState;
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.2) : 0;

    if (telemetry.enabled === false) {
      this.stopAll();
      return this.currentState;
    }

    // Debounce tiny 1-tick ground contact gaps when walking over steps/curbs.
    if (telemetry.isGrounded) {
      this.airborneDebounceSec = 0;
    } else {
      this.airborneDebounceSec += safeDt;
    }

    const effectiveTelemetry: LocomotionTelemetry = {
      ...telemetry,
      isGrounded:
        telemetry.isGrounded ||
        (telemetry.verticalVelocityMs <= 0.45 && this.airborneDebounceSec < 0.1),
    };

    const desiredState = selectLocomotionState(effectiveTelemetry, this.availableKeys, {
      idleSpeedThresholdMs: this.idleSpeedThresholdMs,
      turnRateThresholdRadPerSec: this.turnRateThresholdRadPerSec,
    });
    const targetClipKey = resolveClipForState(desiredState, this.availableKeys);

    this.currentState = desiredState;

    if (!targetClipKey || this.clips.size === 0) {
      return this.currentState;
    }

    const desiredSpeedRatio = computeFootMatchedSpeedRatio(targetClipKey, effectiveTelemetry, {
      walkReferenceSpeedMs: this.walkRefSpeed,
      runReferenceSpeedMs: this.runRefSpeed,
      strafeReferenceSpeedMs: this.strafeRefSpeed,
    });

    if (this.activeClipKey !== targetClipKey) {
      this.activeClipKey = targetClipKey;
      const targetRt = this.clips.get(targetClipKey)!;
      if (!targetRt.active || !targetRt.clip.isPlaying) {
        this.activateClip(
          targetClipKey,
          safeDt <= 0 ? 1 : targetRt.weight > 0 ? targetRt.weight : 0.05,
          desiredSpeedRatio,
        );
      }
    }

    const blendTime =
      targetClipKey === 'jump' || this.isJumpBlendingOut()
        ? this.jumpBlendDurationSec
        : this.blendDurationSec;
    const step = safeDt > 0 ? clamp(safeDt / blendTime, 0, 1) : 1;

    // Advance weights smoothly and stop any clip once faded to zero so clips never fight.
    let activeWeightSum = 0;
    for (const rt of this.clips.values()) {
      if (rt.key === targetClipKey) {
        rt.weight = step >= 1 ? 1 : clamp(rt.weight + step, 0, 1);
        rt.speedRatio = desiredSpeedRatio;
        rt.clip.speedRatio = desiredSpeedRatio;
        if (!rt.active || !rt.clip.isPlaying) {
          this.activateClip(rt.key, rt.weight, desiredSpeedRatio);
        }
        activeWeightSum += rt.weight;
      } else if (rt.active || rt.weight > 0) {
        rt.weight = step >= 1 ? 0 : Math.max(0, rt.weight - step);
        if (rt.weight <= 0.001) {
          rt.weight = 0;
          rt.active = false;
          rt.clip.weight = 0;
          if (rt.clip.isPlaying) {
            rt.clip.stop(true);
          }
        } else {
          activeWeightSum += rt.weight;
        }
      }
    }

    // Normalize weights across concurrently cross-fading clips so skeletal pose never shrinks/over-rotates.
    if (activeWeightSum > 0) {
      for (const rt of this.clips.values()) {
        if (rt.active && rt.weight > 0) {
          rt.clip.weight = rt.weight / activeWeightSum;
        }
      }
    }

    return this.currentState;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopAll();
    this.clips.clear();
    this.availableKeys.clear();
  }

  private isJumpBlendingOut(): boolean {
    const jumpRt = this.clips.get('jump');
    return Boolean(jumpRt && jumpRt.active && this.activeClipKey !== 'jump');
  }

  private activateClip(
    key: LocomotionClipKey,
    initialWeight: number,
    speedRatio: number,
  ): void {
    const rt = this.clips.get(key);
    if (!rt) {
      return;
    }
    rt.active = true;
    rt.weight = clamp(initialWeight, 0, 1);
    rt.speedRatio = speedRatio;
    rt.clip.weight = rt.weight;
    rt.clip.speedRatio = speedRatio;
    rt.clip.start(rt.loop, speedRatio);
  }
}
