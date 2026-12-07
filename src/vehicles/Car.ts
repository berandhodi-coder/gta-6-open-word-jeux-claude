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
import type { EntityId } from 'bitecs';
import {
  PreviousTransform,
  Transform,
  spawnDynamicPhysicsEntity,
  type GameWorld,
} from '../core/ecs.ts';
import type { InputManager } from '../core/InputManager.ts';
import type { PhysicsWorld, Vec3Like } from '../core/PhysicsWorld.ts';

/**
 * Configuration options for spawning a drivable Car instance.
 */
export interface CarOptions {
  position?: Vec3Like;
  yaw?: number;
  bodyColor?: Color3;
  name?: string;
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

  private readonly wheelHubs: TransformNode[] = [];
  private readonly wheelConnectionPoints: Vec3Like[] = [
    { x: 0.92, y: -0.1, z: 1.42 }, // 0: Front-Left (+X is left when +Z is forward)
    { x: -0.92, y: -0.1, z: 1.42 }, // 1: Front-Right
    { x: 0.92, y: -0.1, z: -1.42 }, // 2: Rear-Left
    { x: -0.92, y: -0.1, z: -1.42 }, // 3: Rear-Right
  ];

  private readonly brakeLightMat: StandardMaterial;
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
  private readonly interpolatedPos = new Vector3();
  private readonly rotMatrix = new Matrix();

  constructor(
    scene: Scene,
    private readonly physics: PhysicsWorld,
    private readonly ecsWorld: GameWorld,
    shadowGenerator?: ShadowGenerator,
    options: CarOptions = {},
  ) {
    const startPos = options.position ?? { x: 0, y: 1.0, z: 10 };
    const startYaw = options.yaw ?? 0;
    const prefix = options.name ?? 'car';
    const bodyColor = options.bodyColor ?? new Color3(0.82, 0.16, 0.16);

    const rapier = this.physics.rapier;
    const world = this.physics.world;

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
      .setRestitution(0.05);

    this.chassisCollider = world.createCollider(colliderDesc, this.chassisBody);

    // Initialize Rapier raycast vehicle controller (+Y up, +Z forward, -X right axle).
    this.vehicle = world.createVehicleController(this.chassisBody);
    this.vehicle.indexUpAxis = 1;
    this.vehicle.setIndexForwardAxis = 2;

    for (let i = 0; i < this.wheelConnectionPoints.length; i++) {
      const pt = this.wheelConnectionPoints[i];
      this.vehicle.addWheel(
        pt,
        { x: 0, y: -1, z: 0 },
        { x: -1, y: 0, z: 0 },
        Car.SUSPENSION_REST_LENGTH,
        Car.WHEEL_RADIUS,
      );
      this.vehicle.setWheelSuspensionStiffness(i, 42);
      this.vehicle.setWheelSuspensionCompression(i, 4.5);
      this.vehicle.setWheelSuspensionRelaxation(i, 5.4);
      this.vehicle.setWheelMaxSuspensionTravel(i, 0.28);
      this.vehicle.setWheelMaxSuspensionForce(i, 38000);
      this.vehicle.setWheelFrictionSlip(i, i < 2 ? 2.6 : Car.NORMAL_REAR_SLIP);
      this.vehicle.setWheelSideFrictionStiffness(
        i,
        i < 2 ? 1.55 : Car.NORMAL_REAR_SIDE_FRICTION,
      );
    }

    // Build visual car meshes (lower hull, cabin, glass, headlights, brake lights, 4 wheels).
    const bodyMat = new StandardMaterial(`${prefix}_bodyMat`, scene);
    bodyMat.diffuseColor = bodyColor;
    bodyMat.specularColor = new Color3(0.45, 0.45, 0.45);

    const glassMat = new StandardMaterial(`${prefix}_glassMat`, scene);
    glassMat.diffuseColor = new Color3(0.1, 0.14, 0.2);
    glassMat.specularColor = new Color3(0.7, 0.8, 0.9);

    const trimMat = new StandardMaterial(`${prefix}_trimMat`, scene);
    trimMat.diffuseColor = new Color3(0.14, 0.15, 0.18);
    trimMat.specularColor = new Color3(0.1, 0.1, 0.1);

    const headlightMat = new StandardMaterial(`${prefix}_headlightMat`, scene);
    headlightMat.diffuseColor = new Color3(0.95, 0.95, 0.88);
    headlightMat.emissiveColor = new Color3(0.85, 0.82, 0.65);

    this.brakeLightMat = new StandardMaterial(`${prefix}_brakeMat`, scene);
    this.brakeLightMat.diffuseColor = new Color3(0.6, 0.05, 0.05);
    this.brakeLightMat.emissiveColor = this.brakeDimColor.clone();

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

    const rimMat = new StandardMaterial(`${prefix}_rimMat`, scene);
    rimMat.diffuseColor = new Color3(0.75, 0.78, 0.82);
    rimMat.specularColor = new Color3(0.6, 0.6, 0.6);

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

  public get isOccupied(): boolean {
    return this._isOccupied;
  }

  /**
   * Marks whether a driver is currently controlling this vehicle.
   */
  public setOccupied(occupied: boolean): void {
    this._isOccupied = occupied;
    if (occupied) {
      this.chassisBody.wakeUp();
    } else {
      this._isBraking = false;
      this._isDrifting = false;
      this._isReversing = false;
      this.brakeLightMat.emissiveColor.copyFrom(this.brakeDimColor);
    }
  }

  /**
   * Returns current vehicle world position.
   */
  public getPosition(out: Vector3 = new Vector3()): Vector3 {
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
   * Computes a safe world-space exit point next to the driver door (or passenger/roof fallback).
   */
  public getSafeExitPosition(): Vec3Like {
    const pos = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    this.chassisQuat.set(rot.x, rot.y, rot.z, rot.w);
    this.chassisQuat.toRotationMatrix(this.rotMatrix);

    // Local +X is the left (driver) door side when +Z is forward.
    Vector3.TransformNormalFromFloatsToRef(1, 0, 0, this.rotMatrix, this.leftVec);
    this.leftVec.y = 0;
    if (this.leftVec.lengthSquared() < 0.001) {
      this.leftVec.set(1, 0, 0);
    } else {
      this.leftVec.normalize();
    }

    const rapier = this.physics.rapier;
    const world = this.physics.world;
    const rayOrigin = { x: pos.x, y: pos.y + 0.35, z: pos.z };
    const doorOffset = 2.05;

    // Try driver door (+leftVec)
    const leftRay = new rapier.Ray(rayOrigin, {
      x: this.leftVec.x,
      y: 0,
      z: this.leftVec.z,
    });
    const leftHit = world.castRay(
      leftRay,
      doorOffset + 0.4,
      true,
      undefined,
      undefined,
      this.chassisCollider,
    );
    if (leftHit === null) {
      return {
        x: pos.x + this.leftVec.x * doorOffset,
        y: Math.max(pos.y + 0.65, 1.0),
        z: pos.z + this.leftVec.z * doorOffset,
      };
    }

    // Try passenger door (-leftVec)
    const rightRay = new rapier.Ray(rayOrigin, {
      x: -this.leftVec.x,
      y: 0,
      z: -this.leftVec.z,
    });
    const rightHit = world.castRay(
      rightRay,
      doorOffset + 0.4,
      true,
      undefined,
      undefined,
      this.chassisCollider,
    );
    if (rightHit === null) {
      return {
        x: pos.x - this.leftVec.x * doorOffset,
        y: Math.max(pos.y + 0.65, 1.0),
        z: pos.z - this.leftVec.z * doorOffset,
      };
    }

    // Fallback above car roof if pinned on both sides
    return {
      x: pos.x,
      y: pos.y + 2.2,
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
      undefined,
      (col) => col.handle !== this.chassisCollider.handle,
    );
  }

  /**
   * Updates wheel hub suspension positions, steering/rolling rotations, and brake light glow.
   * Called each render frame after chassis interpolation.
   */
  public updateVisuals(): void {
    const lit = this._isOccupied && (this._isBraking || this._isReversing);
    this.brakeLightMat.emissiveColor.copyFrom(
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
   * Releases Rapier vehicle controller and Babylon meshes/materials.
   */
  public dispose(): void {
    if (this.physics.isInitialized) {
      this.physics.world.removeVehicleController(this.vehicle);
    }
    this.ecsWorld.bodies.delete(this.entityId);
    this.ecsWorld.meshes.delete(this.entityId);
    this.chassisMesh.dispose();
  }
}
