import {
  Color3,
  Mesh,
  MeshBuilder,
  Quaternion,
  Scene,
  ShadowGenerator,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import { removeEntity, type EntityId } from 'bitecs';
import {
  PreviousTransform,
  Transform,
  spawnKinematicEntity,
  type GameWorld,
} from '../core/ecs.ts';
import type { InputManager } from '../core/InputManager.ts';
import { COLLISION_GROUPS, SOLVER_GROUPS } from '../core/PhysicsGroups.ts';
import type { PhysicsWorld, Vec3Like } from '../core/PhysicsWorld.ts';
import type { ThirdPersonCamera } from './ThirdPersonCamera.ts';

/**
 * Configuration options for the player character controller.
 */
export interface PlayerOptions {
  startPosition?: Vec3Like;
  walkSpeed?: number;
  sprintSpeed?: number;
  jumpSpeed?: number;
  gravity?: number;
  maxStamina?: number;
  staminaDrainPerSec?: number;
  staminaRegenPerSec?: number;
  turnSpeed?: number;
}

/**
 * Wraps an angle in radians to the range [-PI, PI].
 */
function normalizeAngle(angle: number): number {
  let result = angle;
  while (result > Math.PI) result -= Math.PI * 2;
  while (result < -Math.PI) result += Math.PI * 2;
  return result;
}

/**
 * Playable third-person character built on Rapier's KinematicCharacterController
 * with capsule collision, auto-step, slope handling, ground detection, sprint stamina,
 * jumping, and smooth facing rotation.
 */
export class Player {
  public static readonly CAPSULE_RADIUS = 0.35;
  public static readonly CAPSULE_HALF_HEIGHT = 0.55;
  public static readonly TOTAL_HEIGHT =
    Player.CAPSULE_HALF_HEIGHT * 2 + Player.CAPSULE_RADIUS * 2;

  public readonly entityId: EntityId;
  public readonly body: RAPIER.RigidBody;
  public readonly collider: RAPIER.Collider;
  public readonly controller: RAPIER.KinematicCharacterController;
  public readonly mesh: Mesh;

  private readonly physics: PhysicsWorld;
  private readonly ecsWorld: GameWorld;
  private readonly ownedMaterials: StandardMaterial[] = [];
  private disposed = false;

  private readonly walkSpeed: number;
  private readonly sprintSpeed: number;
  private readonly jumpSpeed: number;
  private readonly gravity: number;
  private readonly turnSpeed: number;

  public readonly maxStamina: number;
  private _stamina: number;
  private readonly staminaDrainPerSec: number;
  private readonly staminaRegenPerSec: number;
  private staminaRegenDelay = 0;
  private exhausted = false;

  private verticalVelocity = 0;
  private _isGrounded = false;
  private _isSprinting = false;
  private _inVehicle = false;
  private coyoteTimer = 0;
  private jumpBufferTimer = 0;
  private facingYaw = 0;

  // Scratch vectors/quaternions for zero-allocation updates
  private readonly camForward = new Vector3();
  private readonly camRight = new Vector3();
  private readonly moveDir = new Vector3();
  private readonly facingQuat = new Quaternion();
  private readonly interpolatedPos = new Vector3();

  constructor(
    scene: Scene,
    physics: PhysicsWorld,
    ecsWorld: GameWorld,
    shadowGenerator?: ShadowGenerator,
    options: PlayerOptions = {},
  ) {
    this.physics = physics;
    this.ecsWorld = ecsWorld;
    this.walkSpeed = options.walkSpeed ?? 5.5;
    this.sprintSpeed = options.sprintSpeed ?? 9.5;
    this.jumpSpeed = options.jumpSpeed ?? 7.8;
    this.gravity = options.gravity ?? -20.0;
    this.turnSpeed = options.turnSpeed ?? 12.0;

    this.maxStamina = options.maxStamina ?? 100;
    this._stamina = this.maxStamina;
    this.staminaDrainPerSec = options.staminaDrainPerSec ?? 28;
    this.staminaRegenPerSec = options.staminaRegenPerSec ?? 18;

    const startPos = options.startPosition ?? { x: 0, y: 1.5, z: 6 };
    const rapier = this.physics.rapier;
    const world = this.physics.world;

    // Kinematic position-based rigid body driven by KinematicCharacterController.
    const bodyDesc = rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
      startPos.x,
      startPos.y,
      startPos.z,
    );
    this.body = world.createRigidBody(bodyDesc);

    const colliderDesc = rapier.ColliderDesc.capsule(
      Player.CAPSULE_HALF_HEIGHT,
      Player.CAPSULE_RADIUS,
    )
      .setFriction(0.0)
      .setCollisionGroups(COLLISION_GROUPS.PLAYER)
      .setSolverGroups(SOLVER_GROUPS.PLAYER);
    this.collider = world.createCollider(colliderDesc, this.body);

    // Configure Rapier's character controller: auto-step, slope limits, ground snap, dynamic pushing.
    this.controller = world.createCharacterController(0.04);
    this.controller.setUp({ x: 0, y: 1, z: 0 });
    this.controller.enableAutostep(0.45, 0.25, true);
    this.controller.setMaxSlopeClimbAngle((48 * Math.PI) / 180);
    this.controller.setMinSlopeSlideAngle((52 * Math.PI) / 180);
    this.controller.enableSnapToGround(0.3);
    this.controller.setApplyImpulsesToDynamicBodies(true);
    this.controller.setCharacterMass(75);

    // Simple capsule mesh with a front visor so facing rotation is immediately visible.
    this.mesh = MeshBuilder.CreateCapsule(
      'playerCapsule',
      {
        radius: Player.CAPSULE_RADIUS,
        height: Player.TOTAL_HEIGHT,
        subdivisions: 4,
        tessellation: 20,
      },
      scene,
    );
    this.mesh.receiveShadows = true;

    const bodyMat = new StandardMaterial('playerMat', scene);
    bodyMat.diffuseColor = new Color3(0.22, 0.56, 0.92);
    bodyMat.specularColor = new Color3(0.3, 0.35, 0.4);
    this.mesh.material = bodyMat;
    this.ownedMaterials.push(bodyMat);

    const visor = MeshBuilder.CreateBox(
      'playerVisor',
      { width: 0.38, height: 0.13, depth: 0.18 },
      scene,
    );
    // Local -Z is forward when facingYaw === 0 in right-handed Y-up space.
    visor.position.set(0, 0.48, -0.31);
    visor.parent = this.mesh;

    const visorMat = new StandardMaterial('playerVisorMat', scene);
    visorMat.diffuseColor = new Color3(0.1, 0.14, 0.2);
    visorMat.emissiveColor = new Color3(0.08, 0.22, 0.35);
    visor.material = visorMat;
    this.ownedMaterials.push(visorMat);

    if (shadowGenerator) {
      shadowGenerator.addShadowCaster(this.mesh, true);
    }

    this.entityId = spawnKinematicEntity(this.ecsWorld, this.body, this.mesh);
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public get stamina(): number {
    return this._stamina;
  }

  public get isGrounded(): boolean {
    return this._isGrounded;
  }

  public get isSprinting(): boolean {
    return this._isSprinting;
  }

  public get isInVehicle(): boolean {
    return this._inVehicle;
  }

  /**
   * Returns current player world position.
   */
  public getPosition(out: Vector3 = new Vector3()): Vector3 {
    if (this.disposed || !this.body.isValid()) {
      out.set(
        Transform.x[this.entityId] ?? 0,
        Transform.y[this.entityId] ?? 0,
        Transform.z[this.entityId] ?? 0,
      );
      return out;
    }
    const pos = this.body.translation();
    out.set(pos.x, pos.y, pos.z);
    return out;
  }

  /**
   * Disables character collision and hides the mesh when entering a vehicle.
   */
  public enterVehicle(): void {
    if (this.disposed) {
      return;
    }
    this._inVehicle = true;
    this._isSprinting = false;
    this.verticalVelocity = 0;
    this.jumpBufferTimer = 0;
    this.collider.setEnabled(false);
    this.mesh.setEnabled(false);
  }

  /**
   * Restores character collision and mesh at a safe exit position beside the vehicle.
   */
  public exitVehicle(position: Vec3Like, facingYaw?: number): void {
    if (this.disposed) {
      return;
    }
    this._inVehicle = false;
    this._isGrounded = false;
    this.verticalVelocity = 0;
    this.coyoteTimer = 0;
    this.jumpBufferTimer = 0;

    if (facingYaw !== undefined) {
      this.facingYaw = normalizeAngle(facingYaw);
    }

    this.body.setTranslation(position, true);
    this.body.setNextKinematicTranslation(position);
    this.collider.setEnabled(true);
    this.mesh.setEnabled(true);

    Quaternion.RotationAxisToRef(Vector3.Up(), this.facingYaw, this.facingQuat);
    Transform.x[this.entityId] = position.x;
    Transform.y[this.entityId] = position.y;
    Transform.z[this.entityId] = position.z;
    Transform.qx[this.entityId] = this.facingQuat.x;
    Transform.qy[this.entityId] = this.facingQuat.y;
    Transform.qz[this.entityId] = this.facingQuat.z;
    Transform.qw[this.entityId] = this.facingQuat.w;

    PreviousTransform.x[this.entityId] = position.x;
    PreviousTransform.y[this.entityId] = position.y;
    PreviousTransform.z[this.entityId] = position.z;
    PreviousTransform.qx[this.entityId] = this.facingQuat.x;
    PreviousTransform.qy[this.entityId] = this.facingQuat.y;
    PreviousTransform.qz[this.entityId] = this.facingQuat.z;
    PreviousTransform.qw[this.entityId] = this.facingQuat.w;

    this.mesh.position.set(position.x, position.y, position.z);
    this.mesh.rotationQuaternion?.copyFrom(this.facingQuat);
  }

  /**
   * Captures edge-triggered inputs (such as Jump) once per render frame
   * so taps are never missed on high-refresh-rate monitors where a frame
   * may run 0 physics steps.
   */
  public captureFrameInput(input: InputManager): void {
    if (this.disposed || this._inVehicle) {
      return;
    }
    if (input.wasKeyPressed('Space')) {
      this.jumpBufferTimer = 0.14;
    }
  }

  /**
   * Fixed-timestep physics update: computes camera-relative movement, stamina,
   * jumping, gravity, and executes Rapier's KinematicCharacterController sweep.
   */
  public fixedUpdate(
    dt: number,
    input: InputManager,
    camera: ThirdPersonCamera,
  ): void {
    if (this.disposed) {
      return;
    }
    if (this._inVehicle) {
      if (this._stamina < this.maxStamina) {
        this._stamina = Math.min(
          this.maxStamina,
          this._stamina + this.staminaRegenPerSec * dt,
        );
        if (this.exhausted && this._stamina >= 18) {
          this.exhausted = false;
        }
      }
      return;
    }
    this.coyoteTimer = Math.max(0, this.coyoteTimer - dt);
    this.jumpBufferTimer = Math.max(0, this.jumpBufferTimer - dt);

    const axes = input.getMoveAxes();
    camera.getForwardXZ(this.camForward);
    camera.getRightXZ(this.camRight);

    this.moveDir.set(
      this.camForward.x * axes.y + this.camRight.x * axes.x,
      0,
      this.camForward.z * axes.y + this.camRight.z * axes.x,
    );

    const moveMag = this.moveDir.length();
    const isMoving = moveMag > 0.001;
    if (isMoving) {
      this.moveDir.scaleInPlace(1 / moveMag);
    }

    // Sprint & stamina management (disabled while aiming with RMB).
    const wantsSprint =
      (input.isKeyDown('ShiftLeft') || input.isKeyDown('ShiftRight')) &&
      isMoving &&
      !camera.isAiming;

    if (wantsSprint && !this.exhausted && this._stamina > 0) {
      this._isSprinting = true;
      this._stamina = Math.max(0, this._stamina - this.staminaDrainPerSec * dt);
      this.staminaRegenDelay = 0.65;
      if (this._stamina === 0) {
        this.exhausted = true;
        this._isSprinting = false;
      }
    } else {
      this._isSprinting = false;
      if (this.staminaRegenDelay > 0) {
        this.staminaRegenDelay = Math.max(0, this.staminaRegenDelay - dt);
      } else if (this._stamina < this.maxStamina) {
        this._stamina = Math.min(
          this.maxStamina,
          this._stamina + this.staminaRegenPerSec * dt,
        );
        if (this.exhausted && this._stamina >= 18) {
          this.exhausted = false;
        }
      }
    }

    const moveSpeed = this._isSprinting
      ? this.sprintSpeed
      : camera.isAiming
        ? this.walkSpeed * 0.65
        : this.walkSpeed;

    // Jump check with coyote time + input buffering.
    if (this.jumpBufferTimer > 0 && (this._isGrounded || this.coyoteTimer > 0)) {
      this.verticalVelocity = this.jumpSpeed;
      this._isGrounded = false;
      this.coyoteTimer = 0;
      this.jumpBufferTimer = 0;
    }

    // Disable ground snapping while moving upward so jumps never stick to the floor.
    if (this.verticalVelocity > 0) {
      this.controller.disableSnapToGround();
    } else {
      this.controller.enableSnapToGround(0.3);
    }

    // Apply gravity while airborne; when grounded, rely on snapToGround rather than
    // pushing downward past the controller skin offset every tick.
    if (this._isGrounded && this.verticalVelocity <= 0) {
      this.verticalVelocity = 0;
    } else {
      this.verticalVelocity = Math.max(-45, this.verticalVelocity + this.gravity * dt);
    }

    const desiredTranslation = {
      x: this.moveDir.x * moveSpeed * moveMag * dt,
      y: this.verticalVelocity * dt,
      z: this.moveDir.z * moveSpeed * moveMag * dt,
    };

    this.controller.computeColliderMovement(
      this.collider,
      desiredTranslation,
      undefined,
      COLLISION_GROUPS.PLAYER,
      (col) => col.handle !== this.collider.handle,
    );

    const computedMove = this.controller.computedMovement();
    const groundedNow = this.controller.computedGrounded();

    if (groundedNow) {
      this._isGrounded = true;
      this.coyoteTimer = 0.1;
      if (this.verticalVelocity < 0) {
        this.verticalVelocity = 0;
      }
    } else {
      this._isGrounded = false;
    }

    const currentPos = this.body.translation();
    this.body.setNextKinematicTranslation({
      x: currentPos.x + computedMove.x,
      y: currentPos.y + computedMove.y,
      z: currentPos.z + computedMove.z,
    });

    // Smoothly rotate capsule toward movement direction (or camera aim direction when aiming).
    if (isMoving) {
      const targetYaw = Math.atan2(-this.moveDir.x, -this.moveDir.z);
      const yawDiff = normalizeAngle(targetYaw - this.facingYaw);
      const turnAlpha = 1 - Math.exp(-this.turnSpeed * dt);
      this.facingYaw = normalizeAngle(this.facingYaw + yawDiff * turnAlpha);
    } else if (camera.isAiming) {
      const targetYaw = Math.atan2(-this.camForward.x, -this.camForward.z);
      const yawDiff = normalizeAngle(targetYaw - this.facingYaw);
      const turnAlpha = 1 - Math.exp(-this.turnSpeed * dt);
      this.facingYaw = normalizeAngle(this.facingYaw + yawDiff * turnAlpha);
    }
  }

  /**
   * Synchronizes the player's bitECS Transform after `physics.step()` completes.
   */
  public syncAfterPhysics(): void {
    if (this.disposed || this._inVehicle) {
      return;
    }
    const pos = this.body.translation();
    Quaternion.RotationAxisToRef(Vector3.Up(), this.facingYaw, this.facingQuat);

    Transform.x[this.entityId] = pos.x;
    Transform.y[this.entityId] = pos.y;
    Transform.z[this.entityId] = pos.z;
    Transform.qx[this.entityId] = this.facingQuat.x;
    Transform.qy[this.entityId] = this.facingQuat.y;
    Transform.qz[this.entityId] = this.facingQuat.z;
    Transform.qw[this.entityId] = this.facingQuat.w;
  }

  /**
   * Returns the render-interpolated world position of the player capsule center.
   */
  public getInterpolatedPosition(alpha: number): Vector3 {
    const eid = this.entityId;
    this.interpolatedPos.set(
      PreviousTransform.x[eid] + (Transform.x[eid] - PreviousTransform.x[eid]) * alpha,
      PreviousTransform.y[eid] + (Transform.y[eid] - PreviousTransform.y[eid]) * alpha,
      PreviousTransform.z[eid] + (Transform.z[eid] - PreviousTransform.z[eid]) * alpha,
    );
    return this.interpolatedPos;
  }

  /**
   * Idempotently removes Rapier controller/body, ECS entity, and Babylon meshes/materials.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this._inVehicle = false;

    if (this.physics.isInitialized) {
      this.physics.world.removeCharacterController(this.controller);
      if (this.physics.world.getRigidBody(this.body.handle)) {
        this.physics.world.removeRigidBody(this.body);
      }
    }

    const deletedBody = this.ecsWorld.bodies.delete(this.entityId);
    const deletedMesh = this.ecsWorld.meshes.delete(this.entityId);
    if (deletedBody || deletedMesh) {
      removeEntity(this.ecsWorld, this.entityId);
    }

    for (const child of [...this.mesh.getChildMeshes()]) {
      if (!child.isDisposed()) {
        child.dispose();
      }
    }
    if (!this.mesh.isDisposed()) {
      this.mesh.dispose();
    }
    for (const mat of this.ownedMaterials) {
      mat.dispose();
    }
    this.ownedMaterials.length = 0;
  }
}
