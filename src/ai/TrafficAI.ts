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
import type { EntityId } from 'bitecs';
import type { RoadGraph, RoadNode } from '../data/RoadGraph.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import type { GameWorld } from '../core/ecs.ts';
import { Transform, spawnKinematicEntity } from '../core/ecs.ts';
import { removeEntity } from 'bitecs';

export interface TrafficAIConfig {
  maxVehicles: number;
  spawnInterval: number;
  updateInterval: number;
  maxSpeed: number;
  pedestrianDensity: number;
}

interface AIVehicleState {
  entityId: EntityId;
  body: RAPIER.RigidBody;
  mesh: Mesh;
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  edgeProgress: number;
  speed: number;
}

interface PedestrianState {
  entityId: EntityId;
  body: RAPIER.RigidBody;
  mesh: Mesh;
  from: Vector3;
  to: Vector3;
  segmentProgress: number;
  direction: 1 | -1;
  speed: number;
}

/**
 * Traffic AI: vehicles follow connected RoadGraph edges between chunk intersections,
 * pedestrians walk along sidewalk offsets of those same edges. All movement is
 * kinematic (Rapier kinematic-position bodies), synced through the shared bitECS world.
 *
 * Spawning happens near the player using RoadGraph.getNearestIntersection; when a
 * chunk unloads, its road nodes disappear from the graph and any AI whose edge or
 * endpoints vanish is disposed (mesh, physics body, ECS entity) in the same pass.
 */
export class TrafficAI {
  private readonly config: TrafficAIConfig;
  private readonly vehicles = new Map<EntityId, AIVehicleState>();
  private readonly pedestrians = new Map<EntityId, PedestrianState>();

  private readonly vehicleMaterial: StandardMaterial;
  private readonly pedestrianMaterial: StandardMaterial;

  private lastSpawnTimeMs = 0;
  private lastUpdateTimeMs = 0;
  private spawnCounter = 0;

  // Reusable scratch vector to avoid per-frame allocations.
  private readonly scratchPos = new Vector3();

  constructor(
    private readonly scene: Scene,
    private readonly physics: PhysicsWorld,
    private readonly ecsWorld: GameWorld,
    private readonly roadGraph: RoadGraph,
    config: Partial<TrafficAIConfig> = {},
  ) {
    this.config = {
      maxVehicles: config.maxVehicles ?? 15,
      spawnInterval: config.spawnInterval ?? 2000,
      updateInterval: config.updateInterval ?? 100,
      maxSpeed: config.maxSpeed ?? 12,
      pedestrianDensity: config.pedestrianDensity ?? 0.15,
    };

    this.vehicleMaterial = new StandardMaterial('trafficAI_vehicleMat', this.scene);
    this.vehicleMaterial.diffuseColor = new Color3(0.85, 0.62, 0.12);
    this.vehicleMaterial.specularColor = new Color3(0.3, 0.3, 0.3);

    this.pedestrianMaterial = new StandardMaterial('trafficAI_pedestrianMat', this.scene);
    this.pedestrianMaterial.diffuseColor = new Color3(0.75, 0.72, 0.68);
  }

  public getVehicleCount(): number {
    return this.vehicles.size;
  }

  public getPedestrianCount(): number {
    return this.pedestrians.size;
  }

  /**
   * Advances spawn timers and AI movement. `playerPosition` anchors spawn probing
   * and drives vehicle slow-down near the player. Called once per fixed step.
   */
  public update(currentTimeMs: number, dt: number, playerPosition: Vector3): void {
    const deltaMs = currentTimeMs - this.lastUpdateTimeMs;
    this.lastUpdateTimeMs = currentTimeMs;

    if (currentTimeMs - this.lastSpawnTimeMs > this.config.spawnInterval) {
      this.spawnNearPlayer(playerPosition);
      this.lastSpawnTimeMs = currentTimeMs;
    }

    this.updateVehicles(dt, playerPosition);
    this.updatePedestrians(dt);

    // Damping pass over AI states whose roads just unloaded.
    if (deltaMs >= 0) {
      this.disposeInvalidStates();
    }
  }

  public dispose(): void {
    for (const state of [...this.vehicles.values()]) {
      this.disposeVehicle(state);
    }
    for (const state of [...this.pedestrians.values()]) {
      this.disposePedestrian(state);
    }
  }

  private spawnNearPlayer(playerPosition: Vector3): void {
    if (this.vehicles.size < this.config.maxVehicles) {
      this.spawnVehicleNearPlayer(playerPosition);
    }

    const targetPedestrians = Math.floor(this.vehicles.size * this.config.pedestrianDensity);
    if (this.pedestrians.size < targetPedestrians) {
      this.spawnPedestrianNearPlayer(playerPosition);
    }
  }

  private spawnVehicleNearPlayer(playerPosition: Vector3): void {
    // Probe a ring of points around the player so repeated spawns land on
    // different intersections instead of always the same nearest node.
    console.log(`[TrafficAI] Spawn check: ${this.vehicles.size}/${this.config.maxVehicles} vehicles active`);
    for (let attempt = 0; attempt < 4; attempt++) {
      const probeAngle = Math.random() * Math.PI * 2;
      const probeDist = 30 + Math.random() * 60;
      this.scratchPos.set(
        playerPosition.x + Math.cos(probeAngle) * probeDist,
        0,
        playerPosition.z + Math.sin(probeAngle) * probeDist,
      );

      if (this.trySpawnVehicleAtProbe()) {
        return;
      }
    }
  }

  private trySpawnVehicleAtProbe(): boolean {
    const node = this.roadGraph.getNearestIntersection(this.scratchPos, 60);
    if (!node) {
      console.log(`[TrafficAI] No road node found near probe ${this.scratchPos.x.toFixed(1)}, ${this.scratchPos.z.toFixed(1)}`);
      return false;
    }

    const edges = this.roadGraph.getConnectedEdges(node.id);
    if (edges.length === 0) {
      return false;
    }

    const edge = edges[Math.floor(Math.random() * edges.length)];
    const startsAtFrom = edge.fromId === node.id;
    const fromNode = this.roadGraph.getNode(startsAtFrom ? edge.fromId : edge.toId);
    const toNode = this.roadGraph.getNode(startsAtFrom ? edge.toId : edge.fromId);
    if (!fromNode || !toNode) {
      return false;
    }

    const startRotation = this.edgeHeading(fromNode, toNode);
    const startPosition = this.pointAlongEdge(fromNode, toNode, 0);

    const name = `trafficAI_vehicle_${this.spawnCounter++}`;
    const mesh = this.createVehicleMesh(name);
    const body = this.createKinematicBody(startPosition, startRotation, { x: 0.9, y: 0.5, z: 2.0 });

    const entityId = spawnKinematicEntity(this.ecsWorld, body, mesh);

    this.vehicles.set(entityId, {
      entityId,
      body,
      mesh,
      edgeId: edge.id,
      fromNodeId: fromNode.id,
      toNodeId: toNode.id,
      edgeProgress: 0,
      speed: 4 + Math.random() * (this.config.maxSpeed - 4),
    });

    return true;
  }

  private spawnPedestrianNearPlayer(playerPosition: Vector3): void {
    this.scratchPos.set(
      playerPosition.x + (Math.random() - 0.5) * 80,
      0,
      playerPosition.z + (Math.random() - 0.5) * 80,
    );

    const node = this.roadGraph.getNearestIntersection(this.scratchPos, 60);
    if (!node) {
      return;
    }

    const edges = this.roadGraph.getConnectedEdges(node.id);
    if (edges.length === 0) {
      return;
    }

    const edge = edges[Math.floor(Math.random() * edges.length)];
    const fromNode = this.roadGraph.getNode(edge.fromId);
    const toNode = this.roadGraph.getNode(edge.toId);
    if (!fromNode || !toNode) {
      return;
    }

    // Sidewalk offset: perpendicular to the edge, on a fixed side.
    const side = Math.random() < 0.5 ? -1 : 1;
    const from = this.sidewalkPoint(fromNode, toNode, side);
    const to = this.sidewalkPoint(toNode, fromNode, side);

    const name = `trafficAI_pedestrian_${this.spawnCounter++}`;
    const mesh = this.createPedestrianMesh(name);
    const body = this.createKinematicBody(from, Quaternion.Identity(), { x: 0.3, y: 0.75, z: 0.3 });

    const entityId = spawnKinematicEntity(this.ecsWorld, body, mesh);

    this.pedestrians.set(entityId, {
      entityId,
      body,
      mesh,
      from,
      to,
      segmentProgress: 0,
      direction: 1,
      speed: 1 + Math.random() * 1.5,
    });
  }

  private createVehicleMesh(name: string): Mesh {
    const body = MeshBuilder.CreateBox(
      name,
      { width: 1.8, height: 1.0, depth: 4.0 },
      this.scene,
    );
    body.position.y = 0.5;
    body.material = this.vehicleMaterial;
    return body;
  }

  private createPedestrianMesh(name: string): Mesh {
    const body = MeshBuilder.CreateCapsule(
      name,
      { height: 1.5, radius: 0.28 },
      this.scene,
    );
    body.position.y = 0.75;
    body.material = this.pedestrianMaterial;
    return body;
  }

  private createKinematicBody(
    position: Vector3,
    rotation: Quaternion,
    halfExtents: { x: number; y: number; z: number },
  ): RAPIER.RigidBody {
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
    );
    this.physics.world.createCollider(colliderDesc, body);
    return body;
  }

  private updateVehicles(dt: number, playerPosition: Vector3): void {
    for (const state of this.vehicles.values()) {
      const fromNode = this.roadGraph.getNode(state.fromNodeId);
      const toNode = this.roadGraph.getNode(state.toNodeId);
      if (!fromNode || !toNode) {
        continue; // disposed in disposeInvalidStates
      }

      // Slow down for the player when they are close to the road ahead.
      const vehicleBody = state.body;
      const vehiclePos = vehicleBody.translation();
      const distToPlayerSq =
        (vehiclePos.x - playerPosition.x) ** 2 +
        (vehiclePos.z - playerPosition.z) ** 2;
      if (distToPlayerSq < 12 * 12) {
        state.speed = Math.max(2, state.speed * 0.97);
      } else {
        state.speed = Math.min(this.config.maxSpeed, state.speed + dt * 2);
      }

      const edgeLength = Math.hypot(toNode.x - fromNode.x, toNode.z - fromNode.z);
      state.edgeProgress += (state.speed * dt) / Math.max(edgeLength, 1);

      if (state.edgeProgress >= 1) {
        this.pickNextEdge(state);
        continue;
      }

      const position = this.pointAlongEdge(fromNode, toNode, state.edgeProgress);
      const rotation = this.edgeHeading(fromNode, toNode);
      this.applyKinematicPose(vehicleBody, state.entityId, position, rotation);
    }
  }

  private pickNextEdge(state: AIVehicleState): void {
    const arrivalNode = this.roadGraph.getNode(state.toNodeId);
    if (!arrivalNode) {
      state.edgeProgress = 1; // stays put until disposal
      return;
    }

    const edges = this.roadGraph.getConnectedEdges(arrivalNode.id);
    // Prefer an edge that continues through the intersection (avoid immediate U-turn).
    const candidates = edges.filter((e) => e.id !== state.edgeId);
    const pool = candidates.length > 0 ? candidates : edges;
    const nextEdge = pool[Math.floor(Math.random() * pool.length)];
    if (!nextEdge) {
      state.edgeProgress = 1;
      return;
    }

    const goesFromNext = nextEdge.fromId === arrivalNode.id;
    const nextFrom = this.roadGraph.getNode(goesFromNext ? nextEdge.fromId : nextEdge.toId);
    const nextTo = this.roadGraph.getNode(goesFromNext ? nextEdge.toId : nextEdge.fromId);
    if (!nextFrom || !nextTo) {
      state.edgeProgress = 1;
      return;
    }

    state.edgeId = nextEdge.id;
    state.fromNodeId = nextFrom.id;
    state.toNodeId = nextTo.id;
    state.edgeProgress = 0;
  }

  private updatePedestrians(dt: number): void {
    for (const state of this.pedestrians.values()) {
      state.segmentProgress += (state.speed * dt) / 10;

      if (state.segmentProgress >= 1) {
        // Ping-pong along the sidewalk segment so pedestrians stay on the walkway.
        state.segmentProgress = 0;
        state.direction = state.direction === 1 ? -1 : 1;
        const oldFrom = state.from;
        state.from = state.to;
        state.to = oldFrom;
      }

      const t = state.direction === 1 ? state.segmentProgress : 1 - state.segmentProgress;
      this.scratchPos.set(
        state.from.x + (state.to.x - state.from.x) * t,
        state.from.y,
        state.from.z + (state.to.z - state.from.z) * t,
      );
      this.applyKinematicPose(state.body, state.entityId, this.scratchPos, null);
    }
  }

  /**
   * Removes AI whose road data vanished (chunk unload) or whose bodies are gone.
   * Runs after movement so a stale edge never animates.
   */
  private disposeInvalidStates(): void {
    for (const state of [...this.vehicles.values()]) {
      const fromNode = this.roadGraph.getNode(state.fromNodeId);
      const toNode = this.roadGraph.getNode(state.toNodeId);
      const edgeStillExists =
        fromNode !== null &&
        toNode !== null &&
        this.roadGraph.getConnectedEdges(fromNode.id).some((e) => e.id === state.edgeId);
      if (!edgeStillExists) {
        this.disposeVehicle(state);
      }
    }

    for (const state of [...this.pedestrians.values()]) {
      // Pedestrians anchor to sidewalk endpoints derived from road nodes.
      const fromAlive = this.roadGraph.getNearestIntersection(state.from, 20) !== null;
      if (!fromAlive) {
        this.disposePedestrian(state);
      }
    }
  }

  private applyKinematicPose(
    body: RAPIER.RigidBody,
    entityId: EntityId,
    position: Vector3,
    rotation: Quaternion | null,
  ): void {
    body.setNextKinematicTranslation({ x: position.x, y: position.y, z: position.z });
    if (rotation !== null) {
      body.setNextKinematicRotation({ x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w });
    }

    // Keep the shared ECS transform in sync for render interpolation.
    Transform.x[entityId] = position.x;
    Transform.y[entityId] = position.y;
    Transform.z[entityId] = position.z;
    if (rotation !== null) {
      Transform.qx[entityId] = rotation.x;
      Transform.qy[entityId] = rotation.y;
      Transform.qz[entityId] = rotation.z;
      Transform.qw[entityId] = rotation.w;
    }
  }

  private pointAlongEdge(from: RoadNode, to: RoadNode, t: number): Vector3 {
    return new Vector3(
      from.x + (to.x - from.x) * t,
      0.5,
      from.z + (to.z - from.z) * t,
    );
  }

  private edgeHeading(from: RoadNode, to: RoadNode): Quaternion {
    const angle = Math.atan2(to.x - from.x, to.z - from.z);
    return Quaternion.RotationAxis(Vector3.Up(), angle);
  }

  private sidewalkPoint(node: RoadNode, other: RoadNode, side: -1 | 1): Vector3 {
    const dx = other.x - node.x;
    const dz = other.z - node.z;
    const len = Math.hypot(dx, dz);
    if (len === 0) {
      return new Vector3(node.x, 0.1, node.z);
    }
    const ux = dx / len;
    const uz = dz / len;
    const offset = 8.5; // half road (7) + half sidewalk (1.5)
    return new Vector3(node.x - uz * offset * side, 0.1, node.z + ux * offset * side);
  }

  private disposeVehicle(state: AIVehicleState): void {
    this.ecsWorld.bodies.delete(state.entityId);
    this.ecsWorld.meshes.delete(state.entityId);
    removeEntity(this.ecsWorld, state.entityId);
    this.physics.world.removeRigidBody(state.body);
    state.mesh.dispose();
    this.vehicles.delete(state.entityId);
  }

  private disposePedestrian(state: PedestrianState): void {
    this.ecsWorld.bodies.delete(state.entityId);
    this.ecsWorld.meshes.delete(state.entityId);
    removeEntity(this.ecsWorld, state.entityId);
    this.physics.world.removeRigidBody(state.body);
    state.mesh.dispose();
    this.pedestrians.delete(state.entityId);
  }
}
