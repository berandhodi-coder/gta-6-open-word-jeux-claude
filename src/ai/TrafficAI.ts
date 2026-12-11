import {
  Color3,
  Mesh,
  MeshBuilder,
  Quaternion,
  Scene,
  StandardMaterial,
  Vector3,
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
  PEDESTRIAN_HALF_HEIGHT,
  findReturnVehicleNav,
  spawnPedestrianNavNear,
  spawnVehicleNavNear,
  stepPedestrianNav,
  stepVehicleNav,
  type NavVec3,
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
}

interface PedestrianRuntime {
  entityId: EntityId;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: Mesh;
  nav: PedestrianNavState;
}

const MIN_VEHICLE_SPAWN_DIST_SQ = 8 * 8;
const MIN_PEDESTRIAN_SPAWN_DIST_SQ = 2.5 * 2.5;
const PLAYER_SLOWDOWN_RADIUS_SQ = 12 * 12;

/**
 * Traffic AI: vehicles follow connected RoadGraph lanes between chunk intersections,
 * and pedestrians traverse connected sidewalk segments/crosswalks along those same edges.
 * All movement is kinematic (Rapier kinematic-position bodies) synced through bitECS.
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
    };

    this.vehicleMaterial = new StandardMaterial('trafficAI_vehicleMat', this.scene);
    this.vehicleMaterial.diffuseColor = new Color3(0.85, 0.62, 0.12);
    this.vehicleMaterial.specularColor = new Color3(0.3, 0.3, 0.3);

    this.pedestrianMaterial = new StandardMaterial('trafficAI_pedestrianMat', this.scene);
    this.pedestrianMaterial.diffuseColor = new Color3(0.75, 0.72, 0.68);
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
    return findReturnVehicleNav(this.roadGraph, position, yaw, 8) !== null;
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
    for (let attempt = 0; attempt < 4; attempt++) {
      const probeAngle = Math.random() * Math.PI * 2;
      const probeDist = 30 + Math.random() * 60;
      this.scratchPos.set(
        playerPosition.x + Math.cos(probeAngle) * probeDist,
        0,
        playerPosition.z + Math.sin(probeAngle) * probeDist,
      );

      const nav = spawnVehicleNavNear(
        this.roadGraph,
        { x: this.scratchPos.x, z: this.scratchPos.z },
        80,
        this.config.maxSpeed,
      );
      if (!nav) {
        continue;
      }

      if (!this.isPositionClear(this.vehicles.values(), nav.position, MIN_VEHICLE_SPAWN_DIST_SQ)) {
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
      });
      return;
    }
  }

  private spawnPedestrianNearPlayer(playerPosition: Vector3): void {
    for (let attempt = 0; attempt < 4; attempt++) {
      const probeAngle = Math.random() * Math.PI * 2;
      const probeDist = 18 + Math.random() * 55;
      this.scratchPos.set(
        playerPosition.x + Math.cos(probeAngle) * probeDist,
        0,
        playerPosition.z + Math.sin(probeAngle) * probeDist,
      );

      const nav = spawnPedestrianNavNear(
        this.roadGraph,
        { x: this.scratchPos.x, z: this.scratchPos.z },
        80,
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

      this.pedestrians.set(entityId, {
        entityId,
        body,
        collider,
        mesh,
        nav,
      });
      return;
    }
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

  private updateVehicles(dt: number, playerPosition: Vector3): void {
    for (const state of [...this.vehicles.values()]) {
      const dx = state.nav.position.x - playerPosition.x;
      const dz = state.nav.position.z - playerPosition.z;
      const distToPlayerSq = dx * dx + dz * dz;

      if (distToPlayerSq < PLAYER_SLOWDOWN_RADIUS_SQ) {
        state.nav.speed = Math.max(2, state.nav.speed * 0.97);
      } else {
        state.nav.speed = Math.min(state.baseSpeed, state.nav.speed + dt * 4);
      }

      const status = stepVehicleNav(state.nav, dt, this.roadGraph);
      if (status === 'invalid') {
        this.disposeVehicle(state);
        continue;
      }

      this.applyKinematicPose(state.body, state.entityId, state.nav.position, state.nav.yaw);
    }
  }

  private updatePedestrians(dt: number): void {
    for (const state of [...this.pedestrians.values()]) {
      const status = stepPedestrianNav(state.nav, dt, this.roadGraph);
      if (status === 'invalid') {
        this.disposePedestrian(state);
        continue;
      }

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
