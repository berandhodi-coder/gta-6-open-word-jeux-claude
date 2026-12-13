import {
  Mesh,
  MeshBuilder,
  Quaternion,
  Scene,
  ShadowGenerator,
  StandardMaterial,
  Vector3,
  Color3,
} from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import { removeEntity, type EntityId } from 'bitecs';
import type { RoadGraph } from '../data/RoadGraph.ts';
import { COLLISION_GROUPS, SOLVER_GROUPS } from '../core/PhysicsGroups.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import {
  PreviousTransform,
  Transform,
  demoteDynamicToKinematicEntity,
  spawnKinematicEntity,
  type GameWorld,
} from '../core/ecs.ts';
import type { AmbientVehicleHandle } from '../vehicles/Car.ts';
import {
  LocomotionAnimator,
  type LocomotionState,
} from '../animation/LocomotionAnimator.ts';
import type { CharacterPackId } from '../animation/CharacterPackCatalog.ts';
import type {
  LoadedCharacterVisual,
  MixamoCharacterLoader,
} from '../animation/MixamoCharacterLoader.ts';
import {
  AI_VEHICLE_MIN_SPEED,
  PEDESTRIAN_HALF_HEIGHT,
  findReturnVehicleNav,
  replanPedestrianNav,
  replanVehicleNav,
  spawnPedestrianNavNear,
  spawnVehicleNavNear,
  stepPedestrianNav,
  stepVehicleNav,
  type NavVec3,
  type PathClearPredicate,
  type PedestrianNavState,
  type VehicleNavState,
} from './trafficNavigation.ts';

export interface TrafficAIConfig {
  maxVehicles: number;
  spawnInterval: number;
  updateInterval: number;
  maxSpeed: number;
  pedestrianDensity: number;
  sampleGroundY?: (x: number, z: number) => number;
  characterLoader?: MixamoCharacterLoader;
  pedestrianPackId?: CharacterPackId;
  pedestrianManifestUrl?: string;
  shadowGenerator?: ShadowGenerator;
}

export interface AmbientVehicleCandidate {
  entityId: EntityId;
  distanceSq: number;
}

interface AIVehicleRuntime {
  entityId: EntityId;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: Mesh;
  baseSpeed: number;
  nav: VehicleNavState;
  lastPosX: number;
  lastPosZ: number;
  lastYaw: number;
}

interface PedestrianRuntime {
  entityId: EntityId;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: Mesh;
  nav: PedestrianNavState;
  animator: LocomotionAnimator;
  visual: LoadedCharacterVisual | null;
  lastPosX: number;
  lastPosZ: number;
  lastYaw: number;
}

const MIN_VEHICLE_SPAWN_DIST_SQ = 8 * 8;
const MIN_PEDESTRIAN_SPAWN_DIST_SQ = 2.5 * 2.5;
const PLAYER_SLOWDOWN_RADIUS_SQ = 12 * 12;

/**
 * Traffic AI: vehicles follow connected RoadGraph lanes between chunk intersections,
 * and pedestrians traverse connected sidewalk segments/crosswalks along those same edges.
 * All movement is kinematic (Rapier kinematic-position bodies) synced through bitECS,
 * guarded by real Rapier shape-casts against static buildings, walls, and live traffic hazards.
 */
export class TrafficAI {
  private readonly scene: Scene;
  private readonly physics: PhysicsWorld;
  private readonly ecsWorld: GameWorld;
  private readonly roadGraph: RoadGraph;
  private readonly config: TrafficAIConfig;
  private readonly sampleGroundY: ((x: number, z: number) => number) | undefined;

  private readonly vehicles = new Map<EntityId, AIVehicleRuntime>();
  private readonly pedestrians = new Map<EntityId, PedestrianRuntime>();

  private readonly vehicleMaterial: StandardMaterial;
  private readonly pedestrianMaterial: StandardMaterial;

  private vehicleSweepBox: RAPIER.Cuboid | null = null;
  private pedestrianSweepCapsule: RAPIER.Capsule | null = null;
  private readonly staticPathChecker: PathClearPredicate;

  private lastSpawnTimeMs = Number.NEGATIVE_INFINITY;
  private spawnCounter = 0;
  private disposed = false;

  private readonly scratchPos = new Vector3();
  private readonly scratchQuat = new Quaternion();

  constructor(
    scene: Scene,
    physics: PhysicsWorld,
    ecsWorld: GameWorld,
    roadGraph: RoadGraph,
    config: Partial<TrafficAIConfig> = {},
  ) {
    this.scene = scene;
    this.physics = physics;
    this.ecsWorld = ecsWorld;
    this.roadGraph = roadGraph;
    this.sampleGroundY = config.sampleGroundY;
    this.config = {
      maxVehicles: config.maxVehicles ?? 15,
      spawnInterval: config.spawnInterval ?? 2000,
      updateInterval: config.updateInterval ?? 100,
      maxSpeed: config.maxSpeed ?? 12,
      pedestrianDensity: config.pedestrianDensity ?? 0.15,
      sampleGroundY: config.sampleGroundY,
      characterLoader: config.characterLoader,
      pedestrianPackId: config.pedestrianPackId ?? 'basic',
      pedestrianManifestUrl: config.pedestrianManifestUrl,
      shadowGenerator: config.shadowGenerator,
    };

    this.vehicleMaterial = new StandardMaterial('trafficAI_vehicleMat', this.scene);
    this.vehicleMaterial.diffuseColor = new Color3(0.85, 0.62, 0.12);
    this.vehicleMaterial.specularColor = new Color3(0.3, 0.3, 0.3);

    this.pedestrianMaterial = new StandardMaterial('trafficAI_pedestrianMat', this.scene);
    this.pedestrianMaterial.diffuseColor = new Color3(0.75, 0.72, 0.68);

    this.staticPathChecker = (ax, az, bx, bz, actorKind) =>
      this.isStaticCorridorClear(ax, az, bx, bz, actorKind);
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getVehicleCount(): number {
    return this.vehicles.size;
  }

  public getPedestrianCount(): number {
    return this.pedestrians.size;
  }

  public getPedestrianAnimationState(entityId: EntityId): LocomotionState | null {
    return this.pedestrians.get(entityId)?.animator.getState() ?? null;
  }

  public getPedestrianAnimator(entityId: EntityId): LocomotionAnimator | null {
    return this.pedestrians.get(entityId)?.animator ?? null;
  }

  private getVehicleSweepShape(): RAPIER.Cuboid | null {
    if (!this.physics.isInitialized) {
      return null;
    }
    if (!this.vehicleSweepBox) {
      this.vehicleSweepBox = new this.physics.rapier.Cuboid(0.85, 0.35, 1.95);
    }
    return this.vehicleSweepBox;
  }

  private getPedestrianSweepShape(): RAPIER.Capsule | null {
    if (!this.physics.isInitialized) {
      return null;
    }
    if (!this.pedestrianSweepCapsule) {
      this.pedestrianSweepCapsule = new this.physics.rapier.Capsule(0.35, 0.26);
    }
    return this.pedestrianSweepCapsule;
  }

  private yawToQuatObj(yaw: number): { x: number; y: number; z: number; w: number } {
    const half = yaw * 0.5;
    return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) };
  }

  private getClearanceCenterY(x: number, z: number): number {
    const g = this.sampleGroundY ? this.sampleGroundY(x, z) : 0;
    const baseY = Number.isFinite(g) ? g : 0;
    // Bottom of sweep shape sits >= 0.55m above road/ground surface so flat road/terrain heightfields never false-trigger
    return baseY + 0.90;
  }

  /**
   * Checks via real Rapier shape-cast whether a road or sidewalk segment is free of
   * static building, wall, landmark, and obstacle colliders.
   */
  public isStaticCorridorClear(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    actorKind: 'vehicle' | 'pedestrian',
  ): boolean {
    if (!this.physics.isInitialized) {
      return true;
    }
    const shape =
      actorKind === 'vehicle'
        ? this.getVehicleSweepShape()
        : this.getPedestrianSweepShape();
    if (!shape) {
      return true;
    }

    const startY = this.getClearanceCenterY(ax, az);
    const endY = this.getClearanceCenterY(bx, bz);
    const dx = bx - ax;
    const dz = bz - az;
    const rot =
      actorKind === 'vehicle'
        ? this.yawToQuatObj(Math.atan2(dx, dz))
        : { x: 0, y: 0, z: 0, w: 1 };

    const groups =
      actorKind === 'vehicle'
        ? COLLISION_GROUPS.AI_VEHICLE_OBSTACLE_CAST
        : COLLISION_GROUPS.PEDESTRIAN_OBSTACLE_CAST;
    const world = this.physics.world;
    const staticFilter = (col: RAPIER.Collider): boolean => {
      const parent = col.parent();
      if (!parent || !parent.isFixed()) return false;
      const shape = col.shape;
      if (shape && shape.type === this.physics.rapier.ShapeType.Cuboid) {
        const he = (shape as RAPIER.Cuboid).halfExtents;
        if (he.x > 30 || he.z > 30) {
          return false;
        }
      }
      return true;
    };

    if (dx * dx + dz * dz < 1e-4) {
      return (
        world.intersectionWithShape(
          { x: ax, y: startY, z: az },
          rot,
          shape,
          undefined,
          groups,
          undefined,
          undefined,
          staticFilter,
        ) === null
      );
    }

    const hit = world.castShape(
      { x: ax, y: startY, z: az },
      rot,
      { x: dx, y: endY - startY, z: dz },
      shape,
      1.0,
      1.0,
      true,
      undefined,
      groups,
      undefined,
      undefined,
      staticFilter,
    );
    return hit === null;
  }

  private castObstacleAhead(
    ax: number,
    az: number,
    dirX: number,
    dirZ: number,
    distance: number,
    yaw: number,
    actorKind: 'vehicle' | 'pedestrian',
    excludeBody: RAPIER.RigidBody,
  ): { toi: number; isFixed: boolean } | null {
    if (!this.physics.isInitialized || distance <= 1e-4) {
      return null;
    }
    const shape =
      actorKind === 'vehicle'
        ? this.getVehicleSweepShape()
        : this.getPedestrianSweepShape();
    if (!shape) {
      return null;
    }

    const startY = this.getClearanceCenterY(ax, az);
    const endY = this.getClearanceCenterY(ax + dirX * distance, az + dirZ * distance);
    const rot =
      actorKind === 'vehicle'
        ? this.yawToQuatObj(yaw)
        : { x: 0, y: 0, z: 0, w: 1 };
    const groups =
      actorKind === 'vehicle'
        ? COLLISION_GROUPS.AI_VEHICLE_OBSTACLE_CAST
        : COLLISION_GROUPS.PEDESTRIAN_OBSTACLE_CAST;

    const staticFilter = (col: RAPIER.Collider): boolean => {
      if (col.parent() === excludeBody) return false;
      const parent = col.parent();
      if (!parent || !parent.isFixed()) return false;
      const shape = col.shape;
      if (shape && shape.type === this.physics.rapier.ShapeType.Cuboid) {
        const he = (shape as RAPIER.Cuboid).halfExtents;
        if (he.x > 30 || he.z > 30) {
          return false;
        }
      }
      return true;
    };

    const hit = this.physics.world.castShape(
      { x: ax, y: startY, z: az },
      rot,
      { x: dirX * distance, y: endY - startY, z: dirZ * distance },
      shape,
      1.0,
      1.0,
      true,
      undefined,
      groups,
      undefined,
      undefined,
      staticFilter,
    );
    if (!hit) {
      return null;
    }
    const parent = hit.collider.parent();
    return {
      toi: hit.time_of_impact,
      isFixed: Boolean(parent?.isFixed()),
    };
  }

  private isStaticPointBlocked(
    x: number,
    z: number,
    yaw: number,
    actorKind: 'vehicle' | 'pedestrian',
    excludeBody?: RAPIER.RigidBody,
  ): boolean {
    if (!this.physics.isInitialized) {
      return false;
    }
    const shape =
      actorKind === 'vehicle'
        ? this.getVehicleSweepShape()
        : this.getPedestrianSweepShape();
    if (!shape) {
      return false;
    }
    const y = this.getClearanceCenterY(x, z);
    const rot =
      actorKind === 'vehicle'
        ? this.yawToQuatObj(yaw)
        : { x: 0, y: 0, z: 0, w: 1 };
    const groups =
      actorKind === 'vehicle'
        ? COLLISION_GROUPS.AI_VEHICLE_OBSTACLE_CAST
        : COLLISION_GROUPS.PEDESTRIAN_OBSTACLE_CAST;
    return (
      this.physics.world.intersectionWithShape(
        { x, y, z },
        rot,
        shape,
        undefined,
        groups,
        undefined,
        excludeBody,
        (col) => Boolean(col.parent()?.isFixed()),
      ) !== null
    );
  }

  /**
   * Finds the nearest active, non-disposed ambient vehicle within `maxRadius`.
   */
  public findNearestVehicleInRange(
    position: { x: number; y: number; z: number },
    maxRadius: number,
  ): AmbientVehicleCandidate | null {
    if (this.disposed || maxRadius <= 0) {
      return null;
    }

    let bestEntityId: EntityId | null = null;
    let bestDistSq = maxRadius * maxRadius;

    for (const state of this.vehicles.values()) {
      if (
        !state.body.isValid() ||
        state.mesh.isDisposed() ||
        !this.ecsWorld.bodies.has(state.entityId)
      ) {
        continue;
      }

      const pos = state.body.translation();
      const dx = pos.x - position.x;
      const dy = pos.y - position.y;
      const dz = pos.z - position.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq <= bestDistSq) {
        bestDistSq = distSq;
        bestEntityId = state.entityId;
      }
    }

    return bestEntityId !== null
      ? { entityId: bestEntityId, distanceSq: bestDistSq }
      : null;
  }

  /**
   * Transfers ownership of a registered ambient vehicle out of AI control without
   * duplicating or destroying its mesh, rigid body, collider, or ECS entity.
   * Returns `null` if the vehicle is already promoted, disposed, or unregistered.
   */
  public promoteVehicle(entityId: EntityId): AmbientVehicleHandle | null {
    if (this.disposed || !this.physics.isInitialized) {
      return null;
    }

    const state = this.vehicles.get(entityId);
    if (!state) {
      return null;
    }

    if (
      !state.body.isValid() ||
      state.mesh.isDisposed() ||
      this.ecsWorld.bodies.get(entityId) !== state.body ||
      this.ecsWorld.meshes.get(entityId) !== state.mesh
    ) {
      this.disposeVehicle(state);
      return null;
    }

    this.vehicles.delete(entityId);
    return {
      entityId: state.entityId,
      body: state.body,
      collider: state.collider,
      mesh: state.mesh,
      baseSpeed: state.baseSpeed,
    };
  }

  /**
   * Checks whether the active RoadGraph has a valid nearby lane to safely absorb a returned vehicle.
   */
  public canReturnVehicle(
    position: { x: number; y: number; z: number },
    yaw: number,
  ): boolean {
    if (this.disposed || !this.physics.isInitialized) {
      return false;
    }
    return (
      findReturnVehicleNav(
        this.roadGraph,
        position,
        yaw,
        8,
        25,
        this.staticPathChecker,
      ) !== null
    );
  }

  /**
   * Reclaims a promoted vehicle back into ambient kinematic AI control on the nearest lane.
   */
  public returnPromotedVehicle(
    handle: AmbientVehicleHandle,
    position: { x: number; y: number; z: number },
    yaw: number,
  ): boolean {
    if (
      this.disposed ||
      !this.physics.isInitialized ||
      this.vehicles.has(handle.entityId) ||
      !handle.body.isValid() ||
      handle.mesh.isDisposed() ||
      this.ecsWorld.bodies.get(handle.entityId) !== handle.body ||
      this.ecsWorld.meshes.get(handle.entityId) !== handle.mesh
    ) {
      return false;
    }

    const nav = findReturnVehicleNav(
      this.roadGraph,
      position,
      yaw,
      handle.baseSpeed,
      25,
      this.staticPathChecker,
    );
    if (!nav) {
      return false;
    }

    Quaternion.RotationAxisToRef(Vector3.Up(), nav.yaw, this.scratchQuat);
    const quatObj = {
      x: this.scratchQuat.x,
      y: this.scratchQuat.y,
      z: this.scratchQuat.z,
      w: this.scratchQuat.w,
    };

    const resolvedPos = {
      x: nav.position.x,
      y: this.resolveGroundY(nav.position),
      z: nav.position.z,
    };
    handle.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    handle.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    handle.body.resetForces(true);
    handle.body.resetTorques(true);
    handle.body.setBodyType(
      this.physics.rapier.RigidBodyType.KinematicPositionBased,
      true,
    );
    handle.body.setTranslation(resolvedPos, true);
    handle.body.setRotation(quatObj, true);
    handle.body.setNextKinematicTranslation(resolvedPos);
    handle.body.setNextKinematicRotation(quatObj);

    handle.collider.setCollisionGroups(COLLISION_GROUPS.AI_VEHICLE);
    handle.collider.setSolverGroups(SOLVER_GROUPS.AI_VEHICLE);

    demoteDynamicToKinematicEntity(this.ecsWorld, handle.entityId);

    Transform.x[handle.entityId] = resolvedPos.x;
    Transform.y[handle.entityId] = resolvedPos.y;
    Transform.z[handle.entityId] = resolvedPos.z;
    Transform.qx[handle.entityId] = quatObj.x;
    Transform.qy[handle.entityId] = quatObj.y;
    Transform.qz[handle.entityId] = quatObj.z;
    Transform.qw[handle.entityId] = quatObj.w;

    PreviousTransform.x[handle.entityId] = resolvedPos.x;
    PreviousTransform.y[handle.entityId] = resolvedPos.y;
    PreviousTransform.z[handle.entityId] = resolvedPos.z;
    PreviousTransform.qx[handle.entityId] = quatObj.x;
    PreviousTransform.qy[handle.entityId] = quatObj.y;
    PreviousTransform.qz[handle.entityId] = quatObj.z;
    PreviousTransform.qw[handle.entityId] = quatObj.w;

    this.vehicles.set(handle.entityId, {
      entityId: handle.entityId,
      body: handle.body,
      collider: handle.collider,
      mesh: handle.mesh,
      baseSpeed: handle.baseSpeed,
      nav,
      lastPosX: nav.position.x,
      lastPosZ: nav.position.z,
      lastYaw: nav.yaw,
    });
    return true;
  }

  /**
   * Advances spawn timers, reconciles actors with the active RoadGraph, and moves
   * vehicles and pedestrians kinematically. Safe to call after dispose() (no-op).
   */
  public update(currentTimeMs: number, dt: number, playerPosition: Vector3): void {
    if (this.disposed) {
      return;
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;

    if (
      this.roadGraph.getEdgeCount() > 0 &&
      currentTimeMs - this.lastSpawnTimeMs >= this.config.spawnInterval
    ) {
      this.spawnNearPlayer(playerPosition);
      this.lastSpawnTimeMs = currentTimeMs;
    }

    this.updateVehicles(safeDt, playerPosition);
    this.updatePedestrians(safeDt);
  }

  /**
   * Idempotently releases all spawned vehicles, pedestrians, physics bodies,
   * ECS entities, meshes, and shared materials.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const state of [...this.vehicles.values()]) {
      this.disposeVehicle(state);
    }
    for (const state of [...this.pedestrians.values()]) {
      this.disposePedestrian(state);
    }

    this.vehicleMaterial.dispose();
    this.pedestrianMaterial.dispose();
  }

  private spawnNearPlayer(playerPosition: Vector3): void {
    if (this.vehicles.size < this.config.maxVehicles) {
      this.spawnVehicleNearPlayer(playerPosition);
    }

    const targetPedestrians = Math.max(
      this.config.pedestrianDensity > 0 ? 1 : 0,
      Math.floor(this.vehicles.size * this.config.pedestrianDensity),
    );
    if (this.pedestrians.size < targetPedestrians) {
      this.spawnPedestrianNearPlayer(playerPosition);
    }
  }

  private spawnVehicleNearPlayer(playerPosition: Vector3): void {
    for (let attempt = 0; attempt < 6; attempt++) {
      const probeAngle = Math.random() * Math.PI * 2;
      const probeDist = attempt === 0 && this.vehicles.size === 0 ? 0 : 30 + Math.random() * 60;
      const probeMaxDist = attempt === 0 && this.vehicles.size === 0 ? 150 : 80;
      this.scratchPos.set(
        playerPosition.x + Math.cos(probeAngle) * probeDist,
        0,
        playerPosition.z + Math.sin(probeAngle) * probeDist,
      );

      const nav = spawnVehicleNavNear(
        this.roadGraph,
        { x: this.scratchPos.x, z: this.scratchPos.z },
        probeMaxDist,
        this.config.maxSpeed,
        Math.random,
        undefined,
      );
      if (!nav) {
        continue;
      }

      if (!this.isPositionClear(this.vehicles.values(), nav.position, MIN_VEHICLE_SPAWN_DIST_SQ)) {
        continue;
      }

      if (this.isStaticPointBlocked(nav.position.x, nav.position.z, nav.yaw, 'vehicle')) {
        continue;
      }

      const name = `trafficAI_vehicle_${this.spawnCounter++}`;
      const mesh = this.createVehicleMesh(name);
      Quaternion.RotationAxisToRef(Vector3.Up(), nav.yaw, this.scratchQuat);
      const { body, collider } = this.createKinematicBody(
        { x: nav.position.x, y: this.resolveGroundY(nav.position), z: nav.position.z },
        this.scratchQuat,
        {
          x: 0.9,
          y: 0.5,
          z: 2.0,
        },
        COLLISION_GROUPS.AI_VEHICLE,
        SOLVER_GROUPS.AI_VEHICLE,
      );

      const entityId = spawnKinematicEntity(this.ecsWorld, body, mesh);

      this.vehicles.set(entityId, {
        entityId,
        body,
        collider,
        mesh,
        baseSpeed: nav.speed,
        nav,
        lastPosX: nav.position.x,
        lastPosZ: nav.position.z,
        lastYaw: nav.yaw,
      });
      return;
    }
  }

  private spawnPedestrianNearPlayer(playerPosition: Vector3): void {
    for (let attempt = 0; attempt < 6; attempt++) {
      const probeAngle = Math.random() * Math.PI * 2;
      const probeDist = attempt === 0 && this.pedestrians.size === 0 ? 0 : 18 + Math.random() * 55;
      const probeMaxDist = attempt === 0 && this.pedestrians.size === 0 ? 120 : 80;
      this.scratchPos.set(
        playerPosition.x + Math.cos(probeAngle) * probeDist,
        0,
        playerPosition.z + Math.sin(probeAngle) * probeDist,
      );

      const nav = spawnPedestrianNavNear(
        this.roadGraph,
        { x: this.scratchPos.x, z: this.scratchPos.z },
        probeMaxDist,
        Math.random,
        undefined,
      );
      if (!nav) {
        continue;
      }

      if (
        !this.isPositionClear(
          this.pedestrians.values(),
          nav.position,
          MIN_PEDESTRIAN_SPAWN_DIST_SQ,
        )
      ) {
        continue;
      }

      if (this.isStaticPointBlocked(nav.position.x, nav.position.z, nav.yaw, 'pedestrian')) {
        continue;
      }

      const name = `trafficAI_pedestrian_${this.spawnCounter++}`;
      const mesh = this.createPedestrianMesh(name);
      Quaternion.RotationAxisToRef(Vector3.Up(), nav.yaw, this.scratchQuat);
      const { body, collider } = this.createKinematicBody(
        { x: nav.position.x, y: this.resolveGroundY(nav.position), z: nav.position.z },
        this.scratchQuat,
        {
          x: 0.28,
          y: PEDESTRIAN_HALF_HEIGHT,
          z: 0.28,
        },
        COLLISION_GROUPS.PEDESTRIAN,
        SOLVER_GROUPS.PEDESTRIAN,
      );

      const entityId = spawnKinematicEntity(this.ecsWorld, body, mesh);
      const animator = new LocomotionAnimator({}, {
        walkReferenceSpeedMs: 1.4,
        runReferenceSpeedMs: 4.5,
        idleSpeedThresholdMs: 0.2,
      });

      const runtime: PedestrianRuntime = {
        entityId,
        body,
        collider,
        mesh,
        nav,
        animator,
        visual: null,
        lastPosX: nav.position.x,
        lastPosZ: nav.position.z,
        lastYaw: nav.yaw,
      };
      this.pedestrians.set(entityId, runtime);

      if (this.config.characterLoader) {
        void this.attachPedestrianVisual(runtime);
      }
      return;
    }
  }

  private async attachPedestrianVisual(runtime: PedestrianRuntime): Promise<void> {
    const loader = this.config.characterLoader;
    if (!loader || this.disposed || !this.pedestrians.has(runtime.entityId)) {
      return;
    }

    const visual = await loader.instantiateCharacter(
      this.config.pedestrianPackId ?? 'basic',
      runtime.mesh,
      {
        groundOffsetY: -PEDESTRIAN_HALF_HEIGHT,
        modelScale: (PEDESTRIAN_HALF_HEIGHT * 2) / 1.809,
        facingOffsetYaw: 0,
        shadowGenerator: this.config.shadowGenerator,
        manifestUrl: this.config.pedestrianManifestUrl,
      },
    );

    if (!visual) {
      return;
    }

    if (this.disposed || !this.pedestrians.has(runtime.entityId) || runtime.mesh.isDisposed()) {
      visual.dispose();
      return;
    }

    runtime.visual = visual;
    runtime.animator.setClips(visual.clips);
    runtime.mesh.isVisible = false;
  }

  private isPositionClear(
    actors: Iterable<{ nav: { position: NavVec3 } }>,
    candidate: NavVec3,
    minDistSq: number,
  ): boolean {
    for (const actor of actors) {
      const dx = actor.nav.position.x - candidate.x;
      const dz = actor.nav.position.z - candidate.z;
      if (dx * dx + dz * dz < minDistSq) {
        return false;
      }
    }
    return true;
  }

  private createVehicleMesh(name: string): Mesh {
    const body = MeshBuilder.CreateBox(
      name,
      { width: 1.8, height: 1.0, depth: 4.0 },
      this.scene,
    );
    body.material = this.vehicleMaterial;
    return body;
  }

  private createPedestrianMesh(name: string): Mesh {
    const body = MeshBuilder.CreateCapsule(
      name,
      { height: PEDESTRIAN_HALF_HEIGHT * 2, radius: 0.28 },
      this.scene,
    );
    body.material = this.pedestrianMaterial;
    return body;
  }

  private createKinematicBody(
    position: NavVec3,
    rotation: Quaternion,
    halfExtents: { x: number; y: number; z: number },
    collisionGroups: number,
    solverGroups: number,
  ): { body: RAPIER.RigidBody; collider: RAPIER.Collider } {
    const bodyDesc = this.physics.rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
      position.x,
      position.y,
      position.z,
    );
    bodyDesc.setRotation({ x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w });
    const body = this.physics.world.createRigidBody(bodyDesc);
    const colliderDesc = this.physics.rapier.ColliderDesc.cuboid(
      halfExtents.x,
      halfExtents.y,
      halfExtents.z,
    )
      .setCollisionGroups(collisionGroups)
      .setSolverGroups(solverGroups);
    const collider = this.physics.world.createCollider(colliderDesc, body);
    return { body, collider };
  }

  private computeLeadVehicleGapSpeed(state: AIVehicleRuntime, targetSpeed: number): number {
    const fx = Math.sin(state.nav.yaw);
    const fz = Math.cos(state.nav.yaw);
    let capped = targetSpeed;

    for (const other of this.vehicles.values()) {
      if (other.entityId === state.entityId) continue;
      const dx = other.nav.position.x - state.nav.position.x;
      const dz = other.nav.position.z - state.nav.position.z;
      const forwardDist = dx * fx + dz * fz;
      if (forwardDist <= 0 || forwardDist > 12.0) {
        continue;
      }
      const lateralDist = Math.abs(dx * -fz + dz * fx);
      if (lateralDist > 2.0) {
        continue;
      }
      // Match or yield when another AI vehicle occupies the lane ahead
      if (forwardDist < 5.2) {
        return 0;
      }
      if (forwardDist < 10.5) {
        const factor = Math.max(0, (forwardDist - 5.2) / (10.5 - 5.2));
        capped = Math.min(capped, Math.max(other.nav.speed * 0.9, state.baseSpeed * factor));
      }
    }

    return capped;
  }

  private updateVehicles(dt: number, playerPosition: Vector3): void {
    for (const state of [...this.vehicles.values()]) {
      const prevX = state.nav.position.x;
      const prevZ = state.nav.position.z;
      const prevYaw = state.nav.yaw;

      let targetSpeed = Math.min(state.baseSpeed, this.config.maxSpeed);

      const pdx = state.nav.position.x - playerPosition.x;
      const pdz = state.nav.position.z - playerPosition.z;
      const distToPlayerSq = pdx * pdx + pdz * pdz;
      if (distToPlayerSq < PLAYER_SLOWDOWN_RADIUS_SQ) {
        targetSpeed = Math.min(targetSpeed, Math.max(2, state.nav.speed * 0.95));
      }

      // Check spacing to leading AI vehicles
      targetSpeed = this.computeLeadVehicleGapSpeed(state, targetSpeed);

      // Forward Rapier shape-cast against static buildings/walls, player, dynamic props, & player car
      const fx = Math.sin(state.nav.yaw);
      const fz = Math.cos(state.nav.yaw);
      const lookAhead = Math.max(4.5, targetSpeed * dt + 3.2);
      const obstacleHit = this.castObstacleAhead(
        state.nav.position.x,
        state.nav.position.z,
        fx,
        fz,
        lookAhead,
        state.nav.yaw,
        'vehicle',
        state.body,
      );

      let staticBlockedAhead = false;
      if (obstacleHit !== null) {
        const hitDist = obstacleHit.toi * lookAhead;
        if (hitDist <= 2.4) {
          targetSpeed = 0;
          staticBlockedAhead = obstacleHit.isFixed;
        } else {
          const brakeScale = Math.max(0, (hitDist - 2.4) / Math.max(0.5, lookAhead - 2.4));
          targetSpeed = Math.min(targetSpeed, state.baseSpeed * brakeScale);
        }
      }

      if (targetSpeed <= 0.05) {
        state.nav.speed = 0;
        if (staticBlockedAhead) {
          // Try replanning onto an unobstructed alternate connected road edge
          const rerouted = replanVehicleNav(
            state.nav,
            this.roadGraph,
            Math.random,
            this.staticPathChecker,
            this.config.maxSpeed,
          );
          if (!rerouted) {
            // Confirm underlying edge hasn't unloaded; stay parked safely outside the building
            const checkStatus = stepVehicleNav(
              state.nav,
              0,
              this.roadGraph,
              Math.random,
              this.staticPathChecker,
              this.config.maxSpeed,
            );
            if (checkStatus === 'invalid') {
              this.disposeVehicle(state);
              continue;
            }
          }
        } else {
          const checkStatus = stepVehicleNav(
            state.nav,
            0,
            this.roadGraph,
            Math.random,
            this.staticPathChecker,
            this.config.maxSpeed,
          );
          if (checkStatus === 'invalid') {
            this.disposeVehicle(state);
            continue;
          }
        }
        this.applyKinematicPose(state.body, state.entityId, state.nav.position, state.nav.yaw);
        continue;
      }

      if (state.nav.blocked) {
        state.nav.speed = 0;
      } else if (state.nav.speed < targetSpeed) {
        state.nav.speed = Math.min(
          targetSpeed,
          Math.max(AI_VEHICLE_MIN_SPEED * 0.5, state.nav.speed + dt * 6),
        );
      } else {
        state.nav.speed = Math.max(targetSpeed, state.nav.speed - dt * 10);
      }

      const status = stepVehicleNav(
        state.nav,
        dt,
        this.roadGraph,
        Math.random,
        this.staticPathChecker,
        this.config.maxSpeed,
      );
      if (status === 'invalid') {
        this.disposeVehicle(state);
        continue;
      }

      if (status === 'stopped') {
        state.nav.speed = 0;
      }

      // Final static collider safety gate: never advance into a fixed building/wall
      if (
        (Math.abs(state.nav.position.x - prevX) > 1e-4 ||
          Math.abs(state.nav.position.z - prevZ) > 1e-4) &&
        this.isStaticPointBlocked(
          state.nav.position.x,
          state.nav.position.z,
          state.nav.yaw,
          'vehicle',
          state.body,
        )
      ) {
        state.nav.position.x = prevX;
        state.nav.position.z = prevZ;
        state.nav.yaw = prevYaw;
        state.nav.speed = 0;
        replanVehicleNav(
          state.nav,
          this.roadGraph,
          Math.random,
          this.staticPathChecker,
          this.config.maxSpeed,
        );
      }

      state.lastPosX = state.nav.position.x;
      state.lastPosZ = state.nav.position.z;
      state.lastYaw = state.nav.yaw;

      this.applyKinematicPose(state.body, state.entityId, state.nav.position, state.nav.yaw);
    }
  }

  private updatePedestrians(dt: number): void {
    for (const state of [...this.pedestrians.values()]) {
      const prevX = state.lastPosX;
      const prevZ = state.lastPosZ;
      const prevYaw = state.lastYaw;

      const fx = Math.sin(state.nav.yaw);
      const fz = Math.cos(state.nav.yaw);
      const lookAhead = Math.max(1.1, state.nav.speed * dt + 0.65);
      const obstacleHit = this.castObstacleAhead(
        state.nav.position.x,
        state.nav.position.z,
        fx,
        fz,
        lookAhead,
        state.nav.yaw,
        'pedestrian',
        state.body,
      );

      let blockedAhead = false;
      if (obstacleHit !== null && obstacleHit.toi * lookAhead <= 0.8) {
        blockedAhead = true;
      }

      let status = 'active' as ReturnType<typeof stepPedestrianNav>;
      if (blockedAhead && obstacleHit?.isFixed) {
        const rerouted = replanPedestrianNav(
          state.nav,
          this.roadGraph,
          Math.random,
          this.staticPathChecker,
        );
        status = rerouted
          ? stepPedestrianNav(
              state.nav,
              0,
              this.roadGraph,
              Math.random,
              this.staticPathChecker,
            )
          : stepPedestrianNav(
              state.nav,
              0,
              this.roadGraph,
              Math.random,
              this.staticPathChecker,
            );
      } else if (blockedAhead) {
        // Yield briefly for player vehicle without stepping into it
        status = stepPedestrianNav(
          state.nav,
          0,
          this.roadGraph,
          Math.random,
          this.staticPathChecker,
        );
      } else {
        status = stepPedestrianNav(
          state.nav,
          dt,
          this.roadGraph,
          Math.random,
          this.staticPathChecker,
        );
      }

      if (status === 'invalid') {
        this.disposePedestrian(state);
        continue;
      }

      if (
        (Math.abs(state.nav.position.x - prevX) > 1e-4 ||
          Math.abs(state.nav.position.z - prevZ) > 1e-4) &&
        this.isStaticPointBlocked(
          state.nav.position.x,
          state.nav.position.z,
          state.nav.yaw,
          'pedestrian',
          state.body,
        )
      ) {
        state.nav.position.x = prevX;
        state.nav.position.z = prevZ;
        state.nav.yaw = prevYaw;
        replanPedestrianNav(
          state.nav,
          this.roadGraph,
          Math.random,
          this.staticPathChecker,
        );
      }

      const safeDt = dt > 1e-5 ? dt : 1 / 60;
      const horizSpeed =
        dt > 1e-5
          ? Math.hypot(state.nav.position.x - prevX, state.nav.position.z - prevZ) / safeDt
          : state.nav.speed;

      let yawDiff = state.nav.yaw - prevYaw;
      while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
      while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
      const yawRate = yawDiff / safeDt;

      state.animator.update(dt, {
        horizontalSpeedMs: horizSpeed,
        verticalVelocityMs: 0,
        isGrounded: true,
        isSprinting: horizSpeed > 2.8,
        isAiming: false,
        localMoveX: 0,
        localMoveZ: horizSpeed > 0.05 ? 1 : 0,
        yawRateRadPerSec: yawRate,
        enabled: true,
      });

      state.lastPosX = state.nav.position.x;
      state.lastPosZ = state.nav.position.z;
      state.lastYaw = state.nav.yaw;

      this.applyKinematicPose(state.body, state.entityId, state.nav.position, state.nav.yaw);
    }
  }

  private resolveGroundY(position: NavVec3): number {
    if (!this.sampleGroundY) {
      return position.y;
    }
    const groundY = this.sampleGroundY(position.x, position.z);
    return Number.isFinite(groundY) ? position.y + groundY : position.y;
  }

  private applyKinematicPose(
    body: RAPIER.RigidBody,
    entityId: EntityId,
    position: NavVec3,
    yaw: number,
  ): void {
    Quaternion.RotationAxisToRef(Vector3.Up(), yaw, this.scratchQuat);
    const resolvedY = this.resolveGroundY(position);

    body.setNextKinematicTranslation({ x: position.x, y: resolvedY, z: position.z });
    body.setNextKinematicRotation({
      x: this.scratchQuat.x,
      y: this.scratchQuat.y,
      z: this.scratchQuat.z,
      w: this.scratchQuat.w,
    });

    Transform.x[entityId] = position.x;
    Transform.y[entityId] = resolvedY;
    Transform.z[entityId] = position.z;
    Transform.qx[entityId] = this.scratchQuat.x;
    Transform.qy[entityId] = this.scratchQuat.y;
    Transform.qz[entityId] = this.scratchQuat.z;
    Transform.qw[entityId] = this.scratchQuat.w;
  }

  private disposeVehicle(state: AIVehicleRuntime): void {
    if (!this.vehicles.has(state.entityId)) {
      return;
    }
    this.vehicles.delete(state.entityId);
    this.releaseActorResources(state.entityId, state.body, state.mesh);
  }

  private disposePedestrian(state: PedestrianRuntime): void {
    if (!this.pedestrians.has(state.entityId)) {
      return;
    }
    this.pedestrians.delete(state.entityId);
    state.animator.dispose();
    state.visual?.dispose();
    state.visual = null;
    this.releaseActorResources(state.entityId, state.body, state.mesh);
  }

  private releaseActorResources(
    entityId: EntityId,
    body: RAPIER.RigidBody,
    mesh: Mesh,
  ): void {
    const deletedBody = this.ecsWorld.bodies.delete(entityId);
    const deletedMesh = this.ecsWorld.meshes.delete(entityId);
    if (deletedBody || deletedMesh) {
      removeEntity(this.ecsWorld, entityId);
    }

    if (this.physics.isInitialized && this.physics.world.getRigidBody(body.handle)) {
      this.physics.world.removeRigidBody(body);
    }

    if (!mesh.isDisposed()) {
      mesh.dispose();
    }
  }
}
