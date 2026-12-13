import {
  Color3,
  Matrix,
  Mesh,
  MeshBuilder,
  Quaternion,
  Scene,
  ShadowGenerator,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import { removeEntity, type EntityId } from 'bitecs';
import {
  PreviousTransform,
  Transform,
  promoteKinematicToDynamicEntity,
  spawnDynamicPhysicsEntity,
  type GameWorld,
} from '../core/ecs.ts';
import type { InputManager } from '../core/InputManager.ts';
import { COLLISION_GROUPS, SOLVER_GROUPS } from '../core/PhysicsGroups.ts';
import type { PhysicsWorld, Vec3Like } from '../core/PhysicsWorld.ts';

/**
 * Existing ambient AI vehicle runtime resources transferred cleanly into a drivable Car
 * without duplicating the mesh, rigid body, collider, or bitECS entity.
 */
export interface AmbientVehicleHandle {
  entityId: EntityId;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: Mesh;
  baseSpeed: number;
}

/**
 * Configuration options for spawning a drivable Car instance.
 */
export interface CarOptions {
  position?: Vec3Like;
  yaw?: number;
  bodyColor?: Color3;
  name?: string;
  existingVehicle?: AmbientVehicleHandle;
}

/**
 * Driving state summary exposed to the HUD and camera.
 */
export interface CarTelemetry {
  speedKmh: number;
  forwardSpeedMs: number;
  isBraking: boolean;
  isDrifting: boolean;
  isReversing: boolean;
}

/**
 * Drivable 4-wheel car built on Rapier's DynamicRayCastVehicleController.
 * Features suspension springs, speed-sensitive steering, smart reverse/brake,
 * handbrake lateral-friction drift tuning, animated wheel meshes, and brake lights.
 */
export class Car {
  public static readonly CHASSIS_HALF_EXTENTS = { x: 0.98, y: 0.36, z: 2.18 };
  public static readonly WHEEL_RADIUS = 0.36;
  public static readonly WHEEL_WIDTH = 0.26;
  public static readonly SUSPENSION_REST_LENGTH = 0.42;

  private static readonly MAX_STEER_ANGLE = 0.52;
  private static readonly STEER_SPEED = 6.5;
  private static readonly ENGINE_FORCE = 4500;
  private static readonly REVERSE_FORCE = 2800;
  private static readonly MAX_SPEED_MS = 38; // ~137 km/h
  private static readonly MAX_REVERSE_MS = 14; // ~50 km/h
  private static readonly BRAKE_FORCE = 75;
  private static readonly HANDBRAKE_REAR_FORCE = 95;
  private static readonly PARK_BRAKE_FORCE = 20;

  private static readonly NORMAL_REAR_SIDE_FRICTION = 1.4;
  private static readonly DRIFT_REAR_SIDE_FRICTION = 0.36;
  private static readonly NORMAL_REAR_SLIP = 2.4;
  private static readonly DRIFT_REAR_SLIP = 1.05;

  public readonly entityId: EntityId;
  public readonly chassisBody: RAPIER.RigidBody;
  public readonly chassisCollider: RAPIER.Collider;
  public readonly vehicle: RAPIER.DynamicRayCastVehicleController;
  public readonly chassisMesh: Mesh;

  private readonly physics: PhysicsWorld;
  private readonly ecsWorld: GameWorld;
  private readonly ownedMaterials: StandardMaterial[] = [];
  private readonly _isPromotedFromAmbient: boolean;
  private readonly ambientBaseSpeed: number;
  private disposed = false;
  private controllerActive = true;

  private readonly wheelHubs: TransformNode[] = [];
  private readonly wheelConnectionPoints: Vec3Like[];

  private readonly brakeLightMat: StandardMaterial | null;
  private readonly brakeDimColor = new Color3(0.28, 0.02, 0.02);
  private readonly brakeBrightColor = new Color3(1.0, 0.08, 0.05);

  private currentSteer = 0;
  private currentRearSideFriction = Car.NORMAL_REAR_SIDE_FRICTION;
  private currentRearSlip = Car.NORMAL_REAR_SLIP;
  private _isOccupied = false;
  private _isBraking = false;
  private _isDrifting = false;
  private _isReversing = false;

  // Reusable scratch objects
  private readonly steerQuat = new Quaternion();
  private readonly rollQuat = new Quaternion();
  private readonly chassisQuat = new Quaternion();
  private readonly forwardVec = new Vector3();
  private readonly leftVec = new Vector3();
  private readonly upVec = new Vector3();
  private readonly interpolatedPos = new Vector3();
  private readonly rotMatrix = new Matrix();

  constructor(
    scene: Scene,
    physics: PhysicsWorld,
    ecsWorld: GameWorld,
    shadowGenerator?: ShadowGenerator,
    options: CarOptions = {},
  ) {
    this.physics = physics;
    this.ecsWorld = ecsWorld;

    const rapier = this.physics.rapier;
    const world = this.physics.world;
    const existing = options.existingVehicle;

    if (existing) {
      if (!existing.body.isValid() || existing.mesh.isDisposed()) {
        throw new Error('Cannot promote a disposed or invalid ambient vehicle.');
      }
      if (this.ecsWorld.bodies.get(existing.entityId) !== existing.body) {
        throw new Error('Cannot promote an ambient vehicle missing from ECS registry.');
      }

      this._isPromotedFromAmbient = true;
      this.ambientBaseSpeed = existing.baseSpeed;
      this.entityId = existing.entityId;
      this.chassisBody = existing.body;
      this.chassisCollider = existing.collider;
      this.chassisMesh = existing.mesh;
      this.brakeLightMat = null;
      this.wheelConnectionPoints = [
        { x: 0.84, y: -0.1, z: 1.32 },
        { x: -0.84, y: -0.1, z: 1.32 },
        { x: 0.84, y: -0.1, z: -1.32 },
        { x: -0.84, y: -0.1, z: -1.32 },
      ];

      // Convert kinematic traffic body in-place to dynamic driving physics.
      const pos = this.chassisBody.translation();
      if (pos.y < 0.72) {
        this.chassisBody.setTranslation({ x: pos.x, y: 0.72, z: pos.z }, true);
      }
      this.chassisBody.setBodyType(rapier.RigidBodyType.Dynamic, true);
      this.chassisBody.setLinearDamping(0.04);
      this.chassisBody.setAngularDamping(0.35);
      this.chassisBody.enableCcd(true);
      this.chassisBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
      this.chassisBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
      this.chassisBody.resetForces(true);
      this.chassisBody.resetTorques(true);

      this.chassisCollider.setMass(1200);
      this.chassisCollider.setFriction(0.25);
      this.chassisCollider.setRestitution(0.05);
      this.chassisCollider.setCollisionGroups(COLLISION_GROUPS.PLAYER_VEHICLE);
      this.chassisCollider.setSolverGroups(SOLVER_GROUPS.PLAYER_VEHICLE);
      this.chassisBody.recomputeMassPropertiesFromColliders();

      promoteKinematicToDynamicEntity(this.ecsWorld, this.entityId);

      const nextPos = this.chassisBody.translation();
      const nextRot = this.chassisBody.rotation();
      Transform.x[this.entityId] = nextPos.x;
      Transform.y[this.entityId] = nextPos.y;
      Transform.z[this.entityId] = nextPos.z;
      Transform.qx[this.entityId] = nextRot.x;
      Transform.qy[this.entityId] = nextRot.y;
      Transform.qz[this.entityId] = nextRot.z;
      Transform.qw[this.entityId] = nextRot.w;

      PreviousTransform.x[this.entityId] = nextPos.x;
      PreviousTransform.y[this.entityId] = nextPos.y;
      PreviousTransform.z[this.entityId] = nextPos.z;
      PreviousTransform.qx[this.entityId] = nextRot.x;
      PreviousTransform.qy[this.entityId] = nextRot.y;
      PreviousTransform.qz[this.entityId] = nextRot.z;
      PreviousTransform.qw[this.entityId] = nextRot.w;

      this.vehicle = this.initVehicleController(world, this.chassisBody);
      return;
    }

    this._isPromotedFromAmbient = false;
    this.ambientBaseSpeed = 12;
    this.wheelConnectionPoints = [
      { x: 0.92, y: -0.1, z: 1.42 }, // 0: Front-Left (+X is left when +Z is forward)
      { x: -0.92, y: -0.1, z: 1.42 }, // 1: Front-Right
      { x: 0.92, y: -0.1, z: -1.42 }, // 2: Rear-Left
      { x: -0.92, y: -0.1, z: -1.42 }, // 3: Rear-Right
    ];

    const startPos = options.position ?? { x: 0, y: 1.0, z: 10 };
    const startYaw = options.yaw ?? 0;
    const prefix = options.name ?? 'car';
    const bodyColor = options.bodyColor ?? new Color3(0.82, 0.16, 0.16);

    const initialQuat = Quaternion.RotationAxis(Vector3.Up(), startYaw);

    const bodyDesc = rapier.RigidBodyDesc.dynamic()
      .setTranslation(startPos.x, startPos.y, startPos.z)
      .setRotation({
        x: initialQuat.x,
        y: initialQuat.y,
        z: initialQuat.z,
        w: initialQuat.w,
      })
      .setLinearDamping(0.04)
      .setAngularDamping(0.35)
      .setCcdEnabled(true);

    this.chassisBody = world.createRigidBody(bodyDesc);

    const colliderDesc = rapier.ColliderDesc.cuboid(
      Car.CHASSIS_HALF_EXTENTS.x,
      Car.CHASSIS_HALF_EXTENTS.y,
      Car.CHASSIS_HALF_EXTENTS.z,
    )
      .setMass(1200)
      .setFriction(0.25)
      .setRestitution(0.05)
      .setCollisionGroups(COLLISION_GROUPS.PLAYER_VEHICLE)
      .setSolverGroups(SOLVER_GROUPS.PLAYER_VEHICLE);

    this.chassisCollider = world.createCollider(colliderDesc, this.chassisBody);
    this.vehicle = this.initVehicleController(world, this.chassisBody);

    // Build visual car meshes (lower hull, cabin, glass, headlights, brake lights, 4 wheels).
    const bodyMat = new StandardMaterial(`${prefix}_bodyMat`, scene);
    bodyMat.diffuseColor = bodyColor;
    bodyMat.specularColor = new Color3(0.45, 0.45, 0.45);
    this.ownedMaterials.push(bodyMat);

    const glassMat = new StandardMaterial(`${prefix}_glassMat`, scene);
    glassMat.diffuseColor = new Color3(0.1, 0.14, 0.2);
    glassMat.specularColor = new Color3(0.7, 0.8, 0.9);
    this.ownedMaterials.push(glassMat);

    const trimMat = new StandardMaterial(`${prefix}_trimMat`, scene);
    trimMat.diffuseColor = new Color3(0.14, 0.15, 0.18);
    trimMat.specularColor = new Color3(0.1, 0.1, 0.1);
    this.ownedMaterials.push(trimMat);

    const headlightMat = new StandardMaterial(`${prefix}_headlightMat`, scene);
    headlightMat.diffuseColor = new Color3(0.95, 0.95, 0.88);
    headlightMat.emissiveColor = new Color3(0.85, 0.82, 0.65);
    this.ownedMaterials.push(headlightMat);

    this.brakeLightMat = new StandardMaterial(`${prefix}_brakeMat`, scene);
    this.brakeLightMat.diffuseColor = new Color3(0.6, 0.05, 0.05);
    this.brakeLightMat.emissiveColor = this.brakeDimColor.clone();
    this.ownedMaterials.push(this.brakeLightMat);

    this.chassisMesh = MeshBuilder.CreateBox(
      `${prefix}_chassis`,
      {
        width: Car.CHASSIS_HALF_EXTENTS.x * 2,
        height: Car.CHASSIS_HALF_EXTENTS.y * 1.6,
        depth: Car.CHASSIS_HALF_EXTENTS.z * 2,
      },
      scene,
    );
    this.chassisMesh.receiveShadows = true;
    this.chassisMesh.material = bodyMat;

    // Upper cabin
    const cabin = MeshBuilder.CreateBox(
      `${prefix}_cabin`,
      { width: 1.66, height: 0.56, depth: 2.15 },
      scene,
    );
    cabin.position.set(0, 0.52, -0.2);
    cabin.material = bodyMat;
    cabin.receiveShadows = true;
    cabin.parent = this.chassisMesh;

    // Tinted glass wrap
    const glass = MeshBuilder.CreateBox(
      `${prefix}_glass`,
      { width: 1.7, height: 0.38, depth: 1.96 },
      scene,
    );
    glass.position.set(0, 0.5, -0.2);
    glass.material = glassMat;
    glass.parent = this.chassisMesh;

    // Front & rear bumpers
    const frontBumper = MeshBuilder.CreateBox(
      `${prefix}_frontBumper`,
      { width: 1.98, height: 0.24, depth: 0.16 },
      scene,
    );
    frontBumper.position.set(0, -0.14, Car.CHASSIS_HALF_EXTENTS.z + 0.04);
    frontBumper.material = trimMat;
    frontBumper.parent = this.chassisMesh;

    const rearBumper = MeshBuilder.CreateBox(
      `${prefix}_rearBumper`,
      { width: 1.98, height: 0.24, depth: 0.16 },
      scene,
    );
    rearBumper.position.set(0, -0.14, -Car.CHASSIS_HALF_EXTENTS.z - 0.04);
    rearBumper.material = trimMat;
    rearBumper.parent = this.chassisMesh;

    // Front headlights (+Z)
    for (const side of [-1, 1]) {
      const headlight = MeshBuilder.CreateBox(
        `${prefix}_headlight_${side}`,
        { width: 0.36, height: 0.14, depth: 0.08 },
        scene,
      );
      headlight.position.set(side * 0.68, 0.04, Car.CHASSIS_HALF_EXTENTS.z + 0.01);
      headlight.material = headlightMat;
      headlight.parent = this.chassisMesh;
    }

    // Rear brake lights (-Z)
    for (const side of [-1, 1]) {
      const brakeLight = MeshBuilder.CreateBox(
        `${prefix}_brakeLight_${side}`,
        { width: 0.42, height: 0.14, depth: 0.08 },
        scene,
      );
      brakeLight.position.set(side * 0.68, 0.08, -Car.CHASSIS_HALF_EXTENTS.z - 0.01);
      brakeLight.material = this.brakeLightMat;
      brakeLight.parent = this.chassisMesh;
    }

    // 4 animated wheels
    const tireMat = new StandardMaterial(`${prefix}_tireMat`, scene);
    tireMat.diffuseColor = new Color3(0.11, 0.11, 0.13);
    tireMat.specularColor = new Color3(0.08, 0.08, 0.08);
    this.ownedMaterials.push(tireMat);

    const rimMat = new StandardMaterial(`${prefix}_rimMat`, scene);
    rimMat.diffuseColor = new Color3(0.75, 0.78, 0.82);
    rimMat.specularColor = new Color3(0.6, 0.6, 0.6);
    this.ownedMaterials.push(rimMat);

    for (let i = 0; i < this.wheelConnectionPoints.length; i++) {
      const pt = this.wheelConnectionPoints[i];
      const hub = new TransformNode(`${prefix}_wheelHub_${i}`, scene);
      hub.parent = this.chassisMesh;
      hub.position.set(pt.x, pt.y - Car.SUSPENSION_REST_LENGTH, pt.z);
      hub.rotationQuaternion = new Quaternion();

      const tire = MeshBuilder.CreateCylinder(
        `${prefix}_tire_${i}`,
        {
          diameter: Car.WHEEL_RADIUS * 2,
          height: Car.WHEEL_WIDTH,
          tessellation: 22,
        },
        scene,
      );
      tire.rotation.z = Math.PI * 0.5;
      tire.material = tireMat;
      tire.parent = hub;

      const rim = MeshBuilder.CreateCylinder(
        `${prefix}_rim_${i}`,
        {
          diameter: Car.WHEEL_RADIUS * 1.18,
          height: Car.WHEEL_WIDTH + 0.02,
          tessellation: 16,
        },
        scene,
      );
      rim.rotation.z = Math.PI * 0.5;
      rim.material = rimMat;
      rim.parent = hub;

      // Crossbar spoke so wheel rotation is immediately legible
      const spoke = MeshBuilder.CreateBox(
        `${prefix}_spoke_${i}`,
        {
          width: Car.WHEEL_WIDTH + 0.04,
          height: Car.WHEEL_RADIUS * 1.05,
          depth: 0.08,
        },
        scene,
      );
      spoke.material = rimMat;
      spoke.parent = hub;

      this.wheelHubs.push(hub);
    }

    if (shadowGenerator) {
      shadowGenerator.addShadowCaster(this.chassisMesh, true);
    }

    this.entityId = spawnDynamicPhysicsEntity(
      this.ecsWorld,
      this.chassisBody,
      this.chassisMesh,
    );
  }

  public static fromAmbientVehicle(
    scene: Scene,
    physics: PhysicsWorld,
    ecsWorld: GameWorld,
    ambientVehicle: AmbientVehicleHandle,
  ): Car {
    return new Car(scene, physics, ecsWorld, undefined, {
      existingVehicle: ambientVehicle,
    });
  }

  private initVehicleController(
    world: RAPIER.World,
    body: RAPIER.RigidBody,
  ): RAPIER.DynamicRayCastVehicleController {
    const vehicle = world.createVehicleController(body);
    vehicle.indexUpAxis = 1;
    vehicle.setIndexForwardAxis = 2;

    for (let i = 0; i < this.wheelConnectionPoints.length; i++) {
      const pt = this.wheelConnectionPoints[i];
      vehicle.addWheel(
        pt,
        { x: 0, y: -1, z: 0 },
        { x: -1, y: 0, z: 0 },
        Car.SUSPENSION_REST_LENGTH,
        Car.WHEEL_RADIUS,
      );
      vehicle.setWheelSuspensionStiffness(i, 42);
      vehicle.setWheelSuspensionCompression(i, 4.5);
      vehicle.setWheelSuspensionRelaxation(i, 5.4);
      vehicle.setWheelMaxSuspensionTravel(i, 0.28);
      vehicle.setWheelMaxSuspensionForce(i, 38000);
      vehicle.setWheelFrictionSlip(i, i < 2 ? 2.6 : Car.NORMAL_REAR_SLIP);
      vehicle.setWheelSideFrictionStiffness(
        i,
        i < 2 ? 1.55 : Car.NORMAL_REAR_SIDE_FRICTION,
      );
    }

    return vehicle;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public get isPromotedFromAmbient(): boolean {
    return this._isPromotedFromAmbient;
  }

  public get isOccupied(): boolean {
    return this._isOccupied;
  }

  /**
   * Marks whether a driver is currently controlling this vehicle.
   */
  public setOccupied(occupied: boolean): void {
    if (this.disposed) {
      return;
    }
    this._isOccupied = occupied;
    if (occupied) {
      this.chassisBody.wakeUp();
    } else {
      this._isBraking = false;
      this._isDrifting = false;
      this._isReversing = false;
      this.brakeLightMat?.emissiveColor.copyFrom(this.brakeDimColor);
    }
  }

  /**
   * Returns current vehicle world position.
   */
  public getPosition(out: Vector3 = new Vector3()): Vector3 {
    if (this.disposed || !this.chassisBody.isValid()) {
      out.set(
        Transform.x[this.entityId] ?? 0,
        Transform.y[this.entityId] ?? 0,
        Transform.z[this.entityId] ?? 0,
      );
      return out;
    }
    const pos = this.chassisBody.translation();
    out.set(pos.x, pos.y, pos.z);
    return out;
  }

  /**
   * Returns the render-interpolated world position of the car chassis.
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
   * Returns horizontal world-space forward direction (+Z local axis).
   */
  public getForwardXZ(out: Vector3 = new Vector3()): Vector3 {
    const rot = this.chassisBody.rotation();
    this.chassisQuat.set(rot.x, rot.y, rot.z, rot.w);
    this.chassisQuat.toRotationMatrix(this.rotMatrix);
    Vector3.TransformNormalFromFloatsToRef(
      0,
      0,
      1,
      this.rotMatrix,
      this.forwardVec,
    );
    this.forwardVec.y = 0;
    const len = this.forwardVec.length();
    if (len > 0.0001) {
      this.forwardVec.scaleInPlace(1 / len);
    } else {
      this.forwardVec.set(0, 0, 1);
    }
    out.copyFrom(this.forwardVec);
    return out;
  }

  /**
   * Computes a safe world-space exit point next to the driver door (or passenger/front/rear/roof fallback),
   * sweeping and overlap-testing the full player capsule shape against static obstacles so exiting near
   * walls, corners, or buildings never spawns the player inside solid geometry.
   */
  public getSafeExitPosition(): Vec3Like {
    const pos = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    this.chassisQuat.set(rot.x, rot.y, rot.z, rot.w);
    this.chassisQuat.toRotationMatrix(this.rotMatrix);

    // Local +X is the left (driver) door side; local +Z is forward.
    Vector3.TransformNormalFromFloatsToRef(1, 0, 0, this.rotMatrix, this.leftVec);
    this.leftVec.y = 0;
    if (this.leftVec.lengthSquared() < 0.001) {
      this.leftVec.set(1, 0, 0);
    } else {
      this.leftVec.normalize();
    }

    Vector3.TransformNormalFromFloatsToRef(0, 0, 1, this.rotMatrix, this.forwardVec);
    this.forwardVec.y = 0;
    if (this.forwardVec.lengthSquared() < 0.001) {
      this.forwardVec.set(0, 0, 1);
    } else {
      this.forwardVec.normalize();
    }

    const rapier = this.physics.rapier;
    const world = this.physics.world;
    const capsuleHalfHeight = 0.55;
    const capsuleRadius = 0.35;
    const exitCapsule = new rapier.Capsule(capsuleHalfHeight, capsuleRadius);
    const identityRot = { x: 0, y: 0, z: 0, w: 1 };

    const candidates: Array<{ x: number; z: number; checkDoorSweep: boolean }> = [
      // Primary driver & passenger doors
      { x: pos.x + this.leftVec.x * 2.05, z: pos.z + this.leftVec.z * 2.05, checkDoorSweep: true },
      { x: pos.x - this.leftVec.x * 2.05, z: pos.z - this.leftVec.z * 2.05, checkDoorSweep: true },
      // Wider side clearance in case curb/prop hugs 2.05m
      { x: pos.x + this.leftVec.x * 2.45, z: pos.z + this.leftVec.z * 2.45, checkDoorSweep: true },
      { x: pos.x - this.leftVec.x * 2.45, z: pos.z - this.leftVec.z * 2.45, checkDoorSweep: true },
      // Tighter side clearance when wall sits just outside 2.05m
      { x: pos.x + this.leftVec.x * 1.72, z: pos.z + this.leftVec.z * 1.72, checkDoorSweep: true },
      { x: pos.x - this.leftVec.x * 1.72, z: pos.z - this.leftVec.z * 1.72, checkDoorSweep: true },
      // Rear and front exits if pinned on both flanks
      { x: pos.x - this.forwardVec.x * 3.1, z: pos.z - this.forwardVec.z * 3.1, checkDoorSweep: true },
      { x: pos.x + this.forwardVec.x * 3.1, z: pos.z + this.forwardVec.z * 3.1, checkDoorSweep: true },
      // Diagonal corners
      {
        x: pos.x + this.leftVec.x * 1.85 - this.forwardVec.x * 2.1,
        z: pos.z + this.leftVec.z * 1.85 - this.forwardVec.z * 2.1,
        checkDoorSweep: true,
      },
      {
        x: pos.x - this.leftVec.x * 1.85 - this.forwardVec.x * 2.1,
        z: pos.z - this.leftVec.z * 1.85 - this.forwardVec.z * 2.1,
        checkDoorSweep: true,
      },
    ];

    const resolveGroundY = (wx: number, wz: number): number => {
      const groundRay = new rapier.Ray(
        { x: wx, y: pos.y + 1.8, z: wz },
        { x: 0, y: -1, z: 0 },
      );
      const groundHit = world.castRay(
        groundRay,
        6.0,
        true,
        undefined,
        COLLISION_GROUPS.EXIT_DOOR_RAY,
        this.chassisCollider,
      );
      if (groundHit !== null) {
        const hitY = pos.y + 1.8 - groundHit.timeOfImpact;
        if (hitY <= pos.y + 0.6) {
          return hitY;
        }
      }
      return pos.y - 0.35;
    };

    for (const cand of candidates) {
      const groundY = resolveGroundY(cand.x, cand.z);
      const candY = Math.max(groundY + capsuleHalfHeight + capsuleRadius + 0.08, pos.y + 0.65, 1.0);

      if (cand.checkDoorSweep) {
        const sweepOrigin = { x: pos.x, y: candY, z: pos.z };
        const sweepDir = { x: cand.x - pos.x, y: 0, z: cand.z - pos.z };
        const sweepHit = world.castShape(
          sweepOrigin,
          identityRot,
          sweepDir,
          exitCapsule,
          1.0,
          1.0,
          true,
          undefined,
          COLLISION_GROUPS.EXIT_DOOR_RAY,
          this.chassisCollider,
        );
        if (sweepHit !== null) {
          continue;
        }
      }

      const overlap = world.intersectionWithShape(
        { x: cand.x, y: candY, z: cand.z },
        identityRot,
        exitCapsule,
        undefined,
        COLLISION_GROUPS.EXIT_DOOR_RAY,
        this.chassisCollider,
      );
      if (overlap === null) {
        return { x: cand.x, y: candY, z: cand.z };
      }
    }

    // Elevated roof fallback if surrounded on all sides
    for (const roofY of [pos.y + 2.25, pos.y + 2.85]) {
      const overlap = world.intersectionWithShape(
        { x: pos.x, y: roofY, z: pos.z },
        identityRot,
        exitCapsule,
        undefined,
        COLLISION_GROUPS.EXIT_DOOR_RAY,
        this.chassisCollider,
      );
      if (overlap === null) {
        return { x: pos.x, y: roofY, z: pos.z };
      }
    }

    return {
      x: pos.x,
      y: pos.y + 2.4,
      z: pos.z,
    };
  }

  /**
   * Returns current driving telemetry for the HUD.
   */
  public getTelemetry(): CarTelemetry {
    const forwardSpeedMs = this.vehicle.currentVehicleSpeed();
    const absKmh = Math.abs(forwardSpeedMs) * 3.6;
    return {
      speedKmh: absKmh < 0.8 ? 0 : Math.round(absKmh),
      forwardSpeedMs,
      isBraking: this._isBraking,
      isDrifting: this._isDrifting,
      isReversing: this._isReversing,
    };
  }

  /**
   * Fixed-timestep vehicle physics update: applies throttle, braking/reverse,
   * speed-sensitive steering, handbrake drift friction tuning, and steps the vehicle controller.
   */
  public fixedUpdate(dt: number, input: InputManager): void {
    if (this.disposed || !this.controllerActive) {
      return;
    }
    const forwardSpeed = this.vehicle.currentVehicleSpeed();

    let throttleInput = 0;
    let steerInput = 0;
    let handbrake = false;

    if (this._isOccupied) {
      if (input.isKeyDown('KeyW') || input.isKeyDown('ArrowUp')) throttleInput += 1;
      if (input.isKeyDown('KeyS') || input.isKeyDown('ArrowDown')) throttleInput -= 1;
      if (input.isKeyDown('KeyA') || input.isKeyDown('ArrowLeft')) steerInput += 1;
      if (input.isKeyDown('KeyD') || input.isKeyDown('ArrowRight')) steerInput -= 1;
      handbrake = input.isKeyDown('Space');
    }

    // Smooth steering with mild high-speed sensitivity reduction for control at speed.
    const speedNorm = Math.min(1, Math.abs(forwardSpeed) / 30);
    const dynamicMaxSteer = Car.MAX_STEER_ANGLE * (1 - 0.42 * speedNorm);
    const targetSteer = steerInput * dynamicMaxSteer;
    const steerAlpha = 1 - Math.exp(-Car.STEER_SPEED * dt);
    this.currentSteer += (targetSteer - this.currentSteer) * steerAlpha;

    let engineForce = 0;
    let frontBrake = 0;
    let rearBrake = 0;
    this._isBraking = false;
    this._isReversing = false;
    this._isDrifting = false;

    if (!this._isOccupied) {
      // Gentle parking brake when unoccupied so parked cars stay put.
      frontBrake = Car.PARK_BRAKE_FORCE;
      rearBrake = Car.PARK_BRAKE_FORCE;
    } else {
      if (throttleInput > 0) {
        if (forwardSpeed < -0.8) {
          // Pressing W while reversing acts as service brake first.
          frontBrake = Car.BRAKE_FORCE;
          rearBrake = Car.BRAKE_FORCE * 0.85;
          this._isBraking = true;
        } else if (forwardSpeed < Car.MAX_SPEED_MS) {
          engineForce = Car.ENGINE_FORCE * throttleInput;
        }
      } else if (throttleInput < 0) {
        if (forwardSpeed > 0.8) {
          // Pressing S while rolling forward brakes first.
          frontBrake = Car.BRAKE_FORCE;
          rearBrake = Car.BRAKE_FORCE * 0.85;
          this._isBraking = true;
        } else if (forwardSpeed > -Car.MAX_REVERSE_MS) {
          engineForce = Car.REVERSE_FORCE * throttleInput;
          this._isReversing = true;
        }
      }

      if (handbrake) {
        // Handbrake locks rear wheels and drops rear lateral friction for drifting.
        engineForce = 0;
        rearBrake = Car.HANDBRAKE_REAR_FORCE;
        this._isBraking = true;
        if (Math.abs(forwardSpeed) > 3.0) {
          this._isDrifting = true;
        }
      }
    }

    // Smoothly transition rear lateral friction for controlled handbrake drifts.
    const goalSideFriction = handbrake
      ? Car.DRIFT_REAR_SIDE_FRICTION
      : Car.NORMAL_REAR_SIDE_FRICTION;
    const goalSlip = handbrake ? Car.DRIFT_REAR_SLIP : Car.NORMAL_REAR_SLIP;
    const gripBlend = 1 - Math.exp(-(handbrake ? 14 : 6) * dt);

    this.currentRearSideFriction +=
      (goalSideFriction - this.currentRearSideFriction) * gripBlend;
    this.currentRearSlip += (goalSlip - this.currentRearSlip) * gripBlend;

    // Front wheels steer; rear wheels drive (RWD sports handling).
    this.vehicle.setWheelSteering(0, this.currentSteer);
    this.vehicle.setWheelSteering(1, this.currentSteer);

    this.vehicle.setWheelEngineForce(0, 0);
    this.vehicle.setWheelEngineForce(1, 0);
    this.vehicle.setWheelEngineForce(2, engineForce);
    this.vehicle.setWheelEngineForce(3, engineForce);

    this.vehicle.setWheelBrake(0, frontBrake);
    this.vehicle.setWheelBrake(1, frontBrake);
    this.vehicle.setWheelBrake(2, rearBrake);
    this.vehicle.setWheelBrake(3, rearBrake);

    for (const rearIdx of [2, 3]) {
      this.vehicle.setWheelSideFrictionStiffness(rearIdx, this.currentRearSideFriction);
      this.vehicle.setWheelFrictionSlip(rearIdx, this.currentRearSlip);
    }

    this.vehicle.updateVehicle(
      dt,
      undefined,
      COLLISION_GROUPS.VEHICLE_WHEEL_RAY,
      (col) => col.handle !== this.chassisCollider.handle,
    );
  }

  /**
   * Returns true when this promoted vehicle is stopped/slow, upright, and near ground level
   * so returning it to kinematic ambient AI control will not cause visual snapping.
   */
  public canSafelyReturnToAmbient(maxSpeedMs = 4.5, groundY = 0): boolean {
    if (
      this.disposed ||
      !this._isPromotedFromAmbient ||
      this._isOccupied ||
      !this.physics.isInitialized ||
      !this.chassisBody.isValid() ||
      this.chassisMesh.isDisposed()
    ) {
      return false;
    }

    const forwardSpeed = Math.abs(this.vehicle.currentVehicleSpeed());
    const lv = this.chassisBody.linvel();
    const linSpeedSq = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
    if (forwardSpeed > maxSpeedMs || linSpeedSq > (maxSpeedMs + 1.0) * (maxSpeedMs + 1.0)) {
      return false;
    }

    const pos = this.chassisBody.translation();
    if (pos.y < groundY - 0.5 || pos.y > groundY + 2.2) {
      return false;
    }

    const rot = this.chassisBody.rotation();
    this.chassisQuat.set(rot.x, rot.y, rot.z, rot.w);
    this.chassisQuat.toRotationMatrix(this.rotMatrix);
    Vector3.TransformNormalFromFloatsToRef(0, 1, 0, this.rotMatrix, this.upVec);
    return this.upVec.y >= 0.75;
  }

  /**
   * Detaches the RayCastVehicleController and hands back the shared entity, body,
   * collider, and mesh to TrafficAI without disposing or duplicating them.
   */
  public releaseForAmbientReturn(): AmbientVehicleHandle | null {
    if (this.disposed || !this._isPromotedFromAmbient) {
      return null;
    }

    this.disposed = true;
    this._isOccupied = false;

    if (this.physics.isInitialized && this.controllerActive) {
      this.physics.world.removeVehicleController(this.vehicle);
    }
    this.controllerActive = false;

    return {
      entityId: this.entityId,
      body: this.chassisBody,
      collider: this.chassisCollider,
      mesh: this.chassisMesh,
      baseSpeed: this.ambientBaseSpeed,
    };
  }

  /**
   * Updates wheel hub suspension positions, steering/rolling rotations, and brake light glow.
   * Called each render frame after chassis interpolation.
   */
  public updateVisuals(): void {
    if (this.disposed || !this.controllerActive) {
      return;
    }

    const lit = this._isOccupied && (this._isBraking || this._isReversing);
    this.brakeLightMat?.emissiveColor.copyFrom(
      lit ? this.brakeBrightColor : this.brakeDimColor,
    );

    for (let i = 0; i < this.wheelHubs.length; i++) {
      const hub = this.wheelHubs[i];
      const pt = this.wheelConnectionPoints[i];
      const suspLen =
        this.vehicle.wheelSuspensionLength(i) ?? Car.SUSPENSION_REST_LENGTH;
      const steer = this.vehicle.wheelSteering(i) ?? 0;
      const roll = this.vehicle.wheelRotation(i) ?? 0;

      hub.position.set(pt.x, pt.y - suspLen, pt.z);

      Quaternion.RotationAxisToRef(Vector3.Up(), steer, this.steerQuat);
      Quaternion.RotationAxisToRef(Vector3.Right(), roll, this.rollQuat);
      if (!hub.rotationQuaternion) {
        hub.rotationQuaternion = new Quaternion();
      }
      this.steerQuat.multiplyToRef(this.rollQuat, hub.rotationQuaternion);
    }
  }

  /**
   * Idempotently releases Rapier vehicle controller, rigid body, ECS entity,
   * Babylon meshes, and owned materials.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this._isOccupied = false;

    if (this.physics.isInitialized) {
      if (this.controllerActive) {
        this.physics.world.removeVehicleController(this.vehicle);
        this.controllerActive = false;
      }
      if (this.physics.world.getRigidBody(this.chassisBody.handle)) {
        this.physics.world.removeRigidBody(this.chassisBody);
      }
    } else {
      this.controllerActive = false;
    }

    const deletedBody = this.ecsWorld.bodies.delete(this.entityId);
    const deletedMesh = this.ecsWorld.meshes.delete(this.entityId);
    if (deletedBody || deletedMesh) {
      removeEntity(this.ecsWorld, this.entityId);
    }

    for (const hub of this.wheelHubs) {
      hub.dispose(false, false);
    }
    this.wheelHubs.length = 0;

    for (const child of [...this.chassisMesh.getChildMeshes()]) {
      if (!child.isDisposed()) {
        child.dispose();
      }
    }
    if (!this.chassisMesh.isDisposed()) {
      this.chassisMesh.dispose();
    }
    for (const mat of this.ownedMaterials) {
      mat.dispose();
    }
    this.ownedMaterials.length = 0;
  }
}
