import { FreeCamera, Scene, Vector3 } from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { InputManager } from '../core/InputManager.ts';
import { COLLISION_GROUPS } from '../core/PhysicsGroups.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';

/**
 * Configuration options for the third-person spring-arm camera.
 */
export interface ThirdPersonCameraOptions {
  hipDistance?: number;
  aimDistance?: number;
  hipFov?: number;
  aimFov?: number;
  hipShoulderOffset?: number;
  aimShoulderOffset?: number;
  pivotHeightOffset?: number;
  sensitivity?: number;
  wallPadding?: number;
  initialYaw?: number;
  initialPitch?: number;
}

/**
 * GTA V / RDR2-style over-the-shoulder third-person camera with:
 * - Pointer-lock mouse orbit
 * - Rapier raycast spring-arm collision avoidance
 * - Smooth right-mouse-button aim zoom state
 */
export class ThirdPersonCamera {
  public readonly camera: FreeCamera;

  private yaw: number;
  private pitch: number;

  private hipDistance: number;
  private readonly aimDistance: number;
  private readonly hipFov: number;
  private readonly aimFov: number;
  private readonly hipShoulderOffset: number;
  private readonly aimShoulderOffset: number;
  private readonly pivotHeightOffset: number;
  private readonly sensitivity: number;
  private readonly wallPadding: number;

  private currentTargetDistance: number;
  private currentArmDistance: number;
  private currentShoulderOffset: number;
  private currentPivotHeightOffset: number;
  private _isAiming = false;
  private _isDriving = false;
  private manualOrbitTimer = 0;

  private readonly vehicleDistance = 8.4;
  private readonly vehicleFov = 0.94;
  private readonly vehiclePivotHeightOffset = 1.1;

  private excludeCollider: RAPIER.Collider | null = null;
  private disposed = false;

  private readonly canvas: HTMLCanvasElement;
  private readonly physics: PhysicsWorld;
  private readonly input: InputManager;

  // Scratch vectors to avoid per-frame allocations
  private readonly armOrigin = new Vector3();
  private readonly lookDir = new Vector3();
  private readonly rightDir = new Vector3();
  private readonly desiredCamPos = new Vector3();
  private readonly rayVec = new Vector3();
  private readonly rayDir = new Vector3();
  private readonly finalCamPos = new Vector3();
  private readonly lookTarget = new Vector3();

  constructor(
    scene: Scene,
    canvas: HTMLCanvasElement,
    physics: PhysicsWorld,
    input: InputManager,
    options: ThirdPersonCameraOptions = {},
  ) {
    this.canvas = canvas;
    this.physics = physics;
    this.input = input;

    this.hipDistance = options.hipDistance ?? 5.2;
    this.aimDistance = options.aimDistance ?? 2.2;
    this.hipFov = options.hipFov ?? 0.85;
    this.aimFov = options.aimFov ?? 0.56;
    this.hipShoulderOffset = options.hipShoulderOffset ?? 0.55;
    this.aimShoulderOffset = options.aimShoulderOffset ?? 0.82;
    this.pivotHeightOffset = options.pivotHeightOffset ?? 0.52;
    this.sensitivity = options.sensitivity ?? 0.0022;
    this.wallPadding = options.wallPadding ?? 0.25;

    this.yaw = options.initialYaw ?? 0;
    this.pitch = options.initialPitch ?? -0.22;

    this.currentTargetDistance = this.hipDistance;
    this.currentArmDistance = this.hipDistance;
    this.currentShoulderOffset = this.hipShoulderOffset;
    this.currentPivotHeightOffset = this.pivotHeightOffset;

    this.camera = new FreeCamera('thirdPersonCamera', new Vector3(0, 3, 6), scene);
    this.camera.minZ = 0.1;
    this.camera.maxZ = 500;
    this.camera.fov = this.hipFov;

    // We drive camera position & target manually each frame; detach Babylon's default input.
    this.camera.detachControl();
    scene.activeCamera = this.camera;

    this.canvas.addEventListener('mousedown', this.handleCanvasMouseDown);
  }

  /**
   * Registers the active target collider so spring-arm raycasts ignore it.
   */
  public setExcludedCollider(collider: RAPIER.Collider | null): void {
    this.excludeCollider = collider;
  }

  /**
   * Switches between on-foot shoulder camera and vehicle chase camera.
   */
  public setDrivingMode(driving: boolean): void {
    this._isDriving = driving;
    this.manualOrbitTimer = 0;
    if (driving) {
      this._isAiming = false;
    }
  }

  /**
   * Current horizontal orbit yaw in radians (0 = looking along -Z).
   */
  public getYaw(): number {
    return this.yaw;
  }

  /**
   * True while the player is holding the aim button (Right Mouse Button).
   */
  public get isAiming(): boolean {
    return this._isAiming;
  }

  /**
   * Returns the normalized horizontal forward vector of the camera on the XZ plane.
   */
  public getForwardXZ(out: Vector3 = new Vector3()): Vector3 {
    out.set(Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    return out;
  }

  /**
   * Returns the normalized horizontal right vector of the camera on the XZ plane.
   */
  public getRightXZ(out: Vector3 = new Vector3()): Vector3 {
    out.set(Math.cos(this.yaw), 0, Math.sin(this.yaw));
    return out;
  }

  /**
   * Updates orbit angles, aim zoom / vehicle chase interpolation, and raycast spring-arm positioning.
   */
  public update(
    dt: number,
    targetPosition: Vector3,
    vehicleForward?: Vector3,
    vehicleSpeedMs: number = 0,
  ): void {
    // Orbit camera when pointer lock is active.
    if (this.input.isPointerLocked) {
      const delta = this.input.getPointerDelta();
      if (Math.abs(delta.x) > 0.25 || Math.abs(delta.y) > 0.25) {
        this.manualOrbitTimer = 1.25;
      }
      this.yaw += delta.x * this.sensitivity;
      this.pitch -= delta.y * this.sensitivity;
      this.pitch = Math.max(-1.15, Math.min(0.95, this.pitch));
    }

    if (this.manualOrbitTimer > 0) {
      this.manualOrbitTimer = Math.max(0, this.manualOrbitTimer - dt);
    }

    // Smoothly align camera behind the driven car when the mouse is idle.
    if (this._isDriving && vehicleForward && this.manualOrbitTimer <= 0) {
      const targetYaw = Math.atan2(vehicleForward.x, -vehicleForward.z);
      let yawDiff = targetYaw - this.yaw;
      while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
      while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;

      const followRate = 2.6 + Math.min(4.5, Math.abs(vehicleSpeedMs) * 0.16);
      const yawAlpha = 1 - Math.exp(-followRate * dt);
      this.yaw += yawDiff * yawAlpha;

      const pitchAlpha = 1 - Math.exp(-2.8 * dt);
      this.pitch += (-0.23 - this.pitch) * pitchAlpha;
    }

    // Optional scroll wheel distance tuning while on foot and not aiming.
    this._isAiming = !this._isDriving && this.input.isMouseButtonDown(2);
    if (!this._isAiming && !this._isDriving) {
      const wheel = this.input.getWheelDelta();
      if (wheel !== 0) {
        this.hipDistance = Math.max(3.0, Math.min(9.0, this.hipDistance + wheel * 0.004));
      }
    }

    // Smoothly blend on-foot hip/aim vs driving chase camera parameters.
    const blend = 1 - Math.exp(-(this._isDriving ? 8 : 12) * dt);
    const goalDistance = this._isDriving
      ? this.vehicleDistance
      : this._isAiming
        ? this.aimDistance
        : this.hipDistance;
    const goalShoulder = this._isDriving
      ? 0
      : this._isAiming
        ? this.aimShoulderOffset
        : this.hipShoulderOffset;
    const goalFov = this._isDriving
      ? this.vehicleFov
      : this._isAiming
        ? this.aimFov
        : this.hipFov;
    const goalPivotY = this._isDriving
      ? this.vehiclePivotHeightOffset
      : this.pivotHeightOffset;

    this.currentTargetDistance += (goalDistance - this.currentTargetDistance) * blend;
    this.currentShoulderOffset += (goalShoulder - this.currentShoulderOffset) * blend;
    this.currentPivotHeightOffset += (goalPivotY - this.currentPivotHeightOffset) * blend;
    this.camera.fov += (goalFov - this.camera.fov) * blend;

    // Compute camera basis vectors from yaw & pitch in right-handed Y-up space.
    const cosPitch = Math.cos(this.pitch);
    const sinPitch = Math.sin(this.pitch);
    const sinYaw = Math.sin(this.yaw);
    const cosYaw = Math.cos(this.yaw);

    this.lookDir.set(sinYaw * cosPitch, sinPitch, -cosYaw * cosPitch);
    this.rightDir.set(cosYaw, 0, sinYaw);

    // Spring-arm origin starts at the character's head/chest or vehicle's roof/center pivot.
    this.armOrigin.set(
      targetPosition.x,
      targetPosition.y + this.currentPivotHeightOffset,
      targetPosition.z,
    );

    // Desired unobstructed camera position behind and slightly to the right shoulder.
    this.desiredCamPos.set(
      this.armOrigin.x +
        this.rightDir.x * this.currentShoulderOffset -
        this.lookDir.x * this.currentTargetDistance,
      this.armOrigin.y +
        this.rightDir.y * this.currentShoulderOffset -
        this.lookDir.y * this.currentTargetDistance,
      this.armOrigin.z +
        this.rightDir.z * this.currentShoulderOffset -
        this.lookDir.z * this.currentTargetDistance,
    );

    this.rayVec.copyFrom(this.desiredCamPos).subtractInPlace(this.armOrigin);
    const desiredLen = this.rayVec.length();

    let unobstructedLen = desiredLen;
    if (desiredLen > 0.001 && this.physics.isInitialized) {
      this.rayDir.copyFrom(this.rayVec).scaleInPlace(1 / desiredLen);
      const rapier = this.physics.rapier;
      const ray = new rapier.Ray(
        { x: this.armOrigin.x, y: this.armOrigin.y, z: this.armOrigin.z },
        { x: this.rayDir.x, y: this.rayDir.y, z: this.rayDir.z },
      );

      const hit = this.physics.world.castRay(
        ray,
        desiredLen,
        true,
        undefined,
        COLLISION_GROUPS.CAMERA_RAY,
        this.excludeCollider ?? undefined,
      );

      if (hit !== null) {
        unobstructedLen = Math.max(0.3, hit.timeOfImpact - this.wallPadding);
      }
    } else {
      this.rayDir.set(-this.lookDir.x, -this.lookDir.y, -this.lookDir.z);
    }

    // Pull in immediately on obstruction to prevent clipping, ease back out smoothly.
    if (unobstructedLen < this.currentArmDistance) {
      this.currentArmDistance = unobstructedLen;
    } else {
      const recoverBlend = 1 - Math.exp(-8 * dt);
      this.currentArmDistance += (unobstructedLen - this.currentArmDistance) * recoverBlend;
    }

    this.finalCamPos.set(
      this.armOrigin.x + this.rayDir.x * this.currentArmDistance,
      this.armOrigin.y + this.rayDir.y * this.currentArmDistance,
      this.armOrigin.z + this.rayDir.z * this.currentArmDistance,
    );

    this.lookTarget.set(
      this.finalCamPos.x + this.lookDir.x * 12,
      this.finalCamPos.y + this.lookDir.y * 12,
      this.finalCamPos.z + this.lookDir.z * 12,
    );

    this.camera.position.copyFrom(this.finalCamPos);
    this.camera.setTarget(this.lookTarget);
  }

  /**
   * Idempotently cleans up DOM listeners and disposes the Babylon camera.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.excludeCollider = null;
    this.canvas.removeEventListener('mousedown', this.handleCanvasMouseDown);
    this.camera.dispose();
  }

  private readonly handleCanvasMouseDown = (): void => {
    if (!this.disposed && !this.input.isPointerLocked) {
      this.input.requestPointerLock();
    }
  };
}
