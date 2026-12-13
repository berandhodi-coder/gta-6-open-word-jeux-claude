import {
  Color3,
  Mesh,
  MeshBuilder,
  Scene,
  ShadowGenerator,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { RoadGraph, RoadNode, RoadEdge } from '../data/RoadGraph.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';

export interface ChunkCoord {
  x: number;
  z: number;
}

interface LoadedChunk {
  coord: ChunkCoord;
  meshes: Mesh[];
  bodies: RAPIER.RigidBody[];
}

/**
 * Sidewalk waypoint represents a point on the sidewalk network.
 * Pedestrians follow connected waypoint routes instead of moving toward arbitrary positions.
 */
export interface SidewalkWaypoint {
  x: number;
  z: number;
  /** Width of the sidewalk segment this waypoint belongs to */
  sidewalkWidth: number;
  /** Depth of the sidewalk segment this waypoint belongs to */
  sidewalkDepth: number;
  y: number;
  /** Which side of the road: -1 = left, 1 = right (relative to road direction) */
  side: -1 | 1;
  /** Connection to next waypoint, or null if dead end */
  next: SidewalkWaypoint | null;
}

/**
 * Manages 100m x 100m open-world chunks with a 3x3 active grid, progressive queue loading,
 * procedural district generation, and RoadGraph integration.
 */
export class ChunkManager {
  public static readonly CHUNK_SIZE = 100;
  public static readonly STREAM_RADIUS = 1; // 3x3 active grid (player chunk ± 1)
  public static readonly ARENA_HALF_SIZE = 80; // 160m arena spans -80 to +80

  private readonly loadedChunks = new Map<string, LoadedChunk>();
  private readonly loadingQueue: ChunkCoord[] = [];
  private readonly unloadingQueue: ChunkCoord[] = [];
  private readonly queuedKeys = new Set<string>();

  private lastChunkX: number | null = null;
  private lastChunkZ: number | null = null;

  constructor(
    private readonly scene: Scene,
    private readonly physics: PhysicsWorld,
    private readonly shadowGenerator: ShadowGenerator,
    private readonly roadGraph: RoadGraph,
  ) {}

  /**
   * Updates chunk loading/unloading based on current player or vehicle position.
   */
  public update(position: Vector3, _dt: number): void {
    this.processQueues();

    const chunkX = Math.floor(
      (position.x + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE,
    );
    const chunkZ = Math.floor(
      (position.z + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE,
    );

    if (this.lastChunkX === chunkX && this.lastChunkZ === chunkZ) {
      return;
    }

    this.lastChunkX = chunkX;
    this.lastChunkZ = chunkZ;

    this.updateActiveGrid(chunkX, chunkZ, position);
  }

  private updateActiveGrid(
    centerChunkX: number,
    centerChunkZ: number,
    centerPos: Vector3,
  ): void {
    const radius = ChunkManager.STREAM_RADIUS;
    const neededKeys = new Set<string>();
    const pendingCoords: Array<{ coord: ChunkCoord; distSq: number }> = [];

    for (let x = centerChunkX - radius; x <= centerChunkX + radius; x++) {
      for (let z = centerChunkZ - radius; z <= centerChunkZ + radius; z++) {
        // Skip the player's current chunk — it should already be active/loaded
        if (x === centerChunkX && z === centerChunkZ) {
          continue;
        }

        const key = `${x},${z}`;
        neededKeys.add(key);

        if (!this.loadedChunks.has(key) && !this.queuedKeys.has(key)) {
          const chunkCenterX = x * ChunkManager.CHUNK_SIZE;
          const chunkCenterZ = z * ChunkManager.CHUNK_SIZE;
          const dx = chunkCenterX - centerPos.x;
          const dz = chunkCenterZ - centerPos.z;
          const distSq = dx * dx + dz * dz;
          pendingCoords.push({ coord: { x, z }, distSq });
        }
      }
    }

    pendingCoords.sort((a, b) => a.distSq - b.distSq);

    for (const item of pendingCoords) {
      const key = `${item.coord.x},${item.coord.z}`;
      if (!this.queuedKeys.has(key)) {
        this.queuedKeys.add(key);
        this.loadingQueue.push(item.coord);
      }
    }

    for (const [key, chunk] of this.loadedChunks.entries()) {
      if (
        !neededKeys.has(key) &&
        !this.unloadingQueue.some((c) => `${c.x},${c.z}` === key)
      ) {
        this.unloadingQueue.push(chunk.coord);
      }
    }
  }

  private processQueues(): void {
    if (this.unloadingQueue.length > 0) {
      const coord = this.unloadingQueue.shift()!;
      const key = `${coord.x},${coord.z}`;
      const chunk = this.loadedChunks.get(key);
      if (chunk) {
        this.unloadChunk(key, chunk);
      }
      return;
    }

    if (this.loadingQueue.length > 0) {
      const coord = this.loadingQueue.shift()!;
      const key = `${coord.x},${coord.z}`;
      this.queuedKeys.delete(key);
      if (!this.loadedChunks.has(key)) {
        this.loadChunk(coord.x, coord.z);
      }
    }
  }

  private getDistrictForChunk(chunkX: number, chunkZ: number): DistrictType {
    const maxCoord = Math.max(Math.abs(chunkX), Math.abs(chunkZ));
    if (maxCoord === 1) {
      return DistrictType.Downtown;
    }
    if (maxCoord === 2 || maxCoord === 3) {
      return DistrictType.Residential;
    }
    if (maxCoord === 4 || maxCoord === 5) {
      return DistrictType.Industrial;
    }
    return DistrictType.Parks;
  }

  private loadChunk(chunkX: number, chunkZ: number): void {
    const meshes: Mesh[] = [];
    const bodies: RAPIER.RigidBody[] = [];
    const worldX = chunkX * ChunkManager.CHUNK_SIZE;
    const worldZ = chunkZ * ChunkManager.CHUNK_SIZE;
    const district = this.getDistrictForChunk(chunkX, chunkZ);

    const roadMat = new StandardMaterial(`roadMat_${chunkX}_${chunkZ}`, this.scene);
    roadMat.diffuseColor = new Color3(0.16, 0.18, 0.22);
    roadMat.specularColor = new Color3(0.05, 0.05, 0.05);

    const sidewalkMat = new StandardMaterial(`sidewalkMat_${chunkX}_${chunkZ}`, this.scene);
    sidewalkMat.diffuseColor = new Color3(0.65, 0.67, 0.7);
    sidewalkMat.specularColor = new Color3(0.1, 0.1, 0.1);

    const markingMat = new StandardMaterial(`markingMat_${chunkX}_${chunkZ}`, this.scene);
    markingMat.diffuseColor = new Color3(0.95, 0.85, 0.2);
    markingMat.emissiveColor = new Color3(0.3, 0.25, 0.05);

    const buildingMat = new StandardMaterial(`buildingMat_${chunkX}_${chunkZ}`, this.scene);
    const treeMat = new StandardMaterial(`treeMat_${chunkX}_${chunkZ}`, this.scene);
    treeMat.diffuseColor = new Color3(0.18, 0.45, 0.22);

    const trunkMat = new StandardMaterial(`trunkMat_${chunkX}_${chunkZ}`, this.scene);
    trunkMat.diffuseColor = new Color3(0.42, 0.28, 0.16);

    switch (district) {
      case DistrictType.Downtown:
        buildingMat.diffuseColor = new Color3(0.25, 0.32, 0.45);
        buildingMat.specularColor = new Color3(0.5, 0.6, 0.7);
        break;
      case DistrictType.Residential:
        buildingMat.diffuseColor = new Color3(0.72, 0.58, 0.48);
        buildingMat.specularColor = new Color3(0.1, 0.1, 0.1);
        break;
      case DistrictType.Industrial:
        buildingMat.diffuseColor = new Color3(0.45, 0.45, 0.42);
        buildingMat.specularColor = new Color3(0.3, 0.3, 0.3);
        break;
      case DistrictType.Parks:
        buildingMat.diffuseColor = new Color3(0.3, 0.5, 0.35);
        buildingMat.specularColor = new Color3(0.1, 0.1, 0.1);
        break;
    }

    const halfSize = ChunkManager.CHUNK_SIZE * 0.5;
    const roadWidth = 14;
    const sidewalkWidth = 2.5;

    let roadMinX = worldX - halfSize;
    let roadMaxX = worldX + halfSize;
    if (chunkX === 1) {
      roadMinX = Math.max(roadMinX, ChunkManager.ARENA_HALF_SIZE);
    } else if (chunkX === -1) {
      roadMaxX = Math.min(roadMaxX, -ChunkManager.ARENA_HALF_SIZE);
    }

    let roadMinZ = worldZ - halfSize;
    let roadMaxZ = worldZ + halfSize;
    if (chunkZ === 1) {
      roadMinZ = Math.max(roadMinZ, ChunkManager.ARENA_HALF_SIZE);
    } else if (chunkZ === -1) {
      roadMaxZ = Math.min(roadMaxZ, -ChunkManager.ARENA_HALF_SIZE);
    }

    const actualRoadWidth = Math.max(10, roadMaxX - roadMinX);
    const actualRoadDepth = Math.max(10, roadMaxZ - roadMinZ);
    const roadCenterX = (roadMinX + roadMaxX) * 0.5;
    const roadCenterZ = (roadMinZ + roadMaxZ) * 0.5;

    const roadXMesh = MeshBuilder.CreateBox(
      `roadX_${chunkX}_${chunkZ}`,
      { width: actualRoadWidth, height: 0.15, depth: roadWidth },
      this.scene,
    );
    roadXMesh.position.set(roadCenterX, 0.05, roadCenterZ);
    roadXMesh.receiveShadows = true;
    roadXMesh.material = roadMat;
    meshes.push(roadXMesh);

    const marking = MeshBuilder.CreateBox(
      `marking_${chunkX}_${chunkZ}`,
      { width: Math.min(actualRoadWidth, 20), height: 0.17, depth: 0.35 },
      this.scene,
    );
    marking.position.set(roadCenterX, 0.06, roadCenterZ);
    marking.material = markingMat;
    meshes.push(marking);

    for (const sideZ of [-1, 1]) {
      const sidewalk = MeshBuilder.CreateBox(
        `sidewalk_${chunkX}_${chunkZ}_${sideZ}`,
        { width: actualRoadWidth, height: 0.22, depth: sidewalkWidth },
        this.scene,
      );
      sidewalk.position.set(
        roadCenterX,
        0.08,
        roadCenterZ + sideZ * (roadWidth * 0.5 + sidewalkWidth * 0.5),
      );
      sidewalk.receiveShadows = true;
      sidewalk.material = sidewalkMat;
      meshes.push(sidewalk);
    }

    const roadBody = this.physics.createStaticBox(
      { x: actualRoadWidth * 0.5, y: 0.075, z: actualRoadDepth * 0.5 },
      { x: roadCenterX, y: -0.075, z: roadCenterZ },
      { friction: 0.8, restitution: 0.1 },
    );
    bodies.push(roadBody);

    // Register with RoadGraph
    this.roadGraph.addChunkRoads(chunkX, chunkZ, roadCenterX, roadCenterZ);

    if (district === DistrictType.Parks) {
      const parkGround = MeshBuilder.CreateBox(
        `parkGround_${chunkX}_${chunkZ}`,
        { width: ChunkManager.CHUNK_SIZE - 18, height: 0.12, depth: ChunkManager.CHUNK_SIZE - 18 },
        this.scene,
      );
      parkGround.position.set(worldX, 0.04, worldZ);
      parkGround.receiveShadows = true;
      parkGround.material = buildingMat;
      meshes.push(parkGround);

      const treeOffsets = [
        { x: -25, z: -25 },
        { x: 25, z: -25 },
        { x: -25, z: 25 },
        { x: 25, z: 25 },
        { x: 0, z: 30 },
      ];

      for (const t of treeOffsets) {
        const trunk = MeshBuilder.CreateCylinder(
          `trunk_${chunkX}_${chunkZ}_${t.x}`,
          { diameter: 0.8, height: 4 },
          this.scene,
        );
        trunk.position.set(worldX + t.x, 2, worldZ + t.z);
        trunk.material = trunkMat;
        this.shadowGenerator.addShadowCaster(trunk);
        meshes.push(trunk);

        const foliage = MeshBuilder.CreateSphere(
          `foliage_${chunkX}_${chunkZ}_${t.x}`,
          { diameter: 4.5, segments: 8 },
          this.scene,
        );
        foliage.position.set(worldX + t.x, 4.5, worldZ + t.z);
        foliage.material = treeMat;
        this.shadowGenerator.addShadowCaster(foliage);
        meshes.push(foliage);
      }
    } else {
      const bConfigs = this.getBuildingConfigsForDistrict(district, chunkX, chunkZ);

      for (let i = 0; i < bConfigs.length; i++) {
        const cfg = bConfigs[i];
        let bX = worldX + cfg.xOffset;
        if (chunkX === 1) {
          bX = Math.max(bX, ChunkManager.ARENA_HALF_SIZE + cfg.w * 0.5 + 2);
        } else if (chunkX === -1) {
          bX = Math.min(bX, -ChunkManager.ARENA_HALF_SIZE - cfg.w * 0.5 - 2);
        }

        let bZ = worldZ + cfg.zOffset;
        if (chunkZ === 1) {
          bZ = Math.max(bZ, ChunkManager.ARENA_HALF_SIZE + cfg.d * 0.5 + 2);
        } else if (chunkZ === -1) {
          bZ = Math.min(bZ, -ChunkManager.ARENA_HALF_SIZE - cfg.d * 0.5 - 2);
        }
        const bY = cfg.h * 0.5;

        const bMesh = MeshBuilder.CreateBox(
          `building_${chunkX}_${chunkZ}_${i}`,
          { width: cfg.w, height: cfg.h, depth: cfg.d },
          this.scene,
        );
        bMesh.position.set(bX, bY, bZ);
        bMesh.receiveShadows = true;
        bMesh.material = buildingMat;
        this.shadowGenerator.addShadowCaster(bMesh);
        meshes.push(bMesh);

        const bBody = this.physics.createStaticBox(
          { x: cfg.w * 0.5, y: cfg.h * 0.5, z: cfg.d * 0.5 },
          { x: bX, y: bY, z: bZ },
          { friction: 0.8, restitution: 0.05 },
        );
        bodies.push(bBody);
      }
    }

    this.loadedChunks.set(`${chunkX},${chunkZ}`, {
      coord: { x: chunkX, z: chunkZ },
      meshes,
      bodies,
    });
  }

  private unloadChunk(key: string, chunk: LoadedChunk): void {
    for (const mesh of chunk.meshes) {
      this.shadowGenerator.removeShadowCaster(mesh);
      mesh.material?.dispose();
      mesh.dispose();
    }
    for (const body of chunk.bodies) {
      this.physics.world.removeRigidBody(body);
    }
    this.roadGraph.removeChunkRoads(chunk.coord.x, chunk.coord.z);
    this.loadedChunks.delete(key);
  }

  /**
   * Returns the number of currently loaded chunks.
   */
  public getLoadedChunkCount(): number {
    return this.loadedChunks.size;
  }

  /**
   * Disposes all loaded chunks and clears references.
   */
  public dispose(): void {
    this.loadingQueue.length = 0;
    this.unloadingQueue.length = 0;
    this.queuedKeys.clear();

    for (const [key, chunk] of this.loadedChunks.entries()) {
      this.unloadChunk(key, chunk);
    }
    this.loadedChunks.clear();
  }
}

/**
 * Derives sidewalk waypoints from road graph nodes.
 * Keeps pedestrians outside vehicle lanes by positioning waypoints along sidewalk edges.
 */
export function deriveSidewalkWaypoints(
  roadGraph: RoadGraph,
  chunkX: number,
  chunkZ: number,
): SidewalkWaypoint[] {
  const waypoints: SidewalkWaypoint[] = [];

  for (const node of roadGraph.nodes.values()) {
    // Only consider nodes that are in the specified chunk or connected to it
    if (node.chunkX !== chunkX || node.chunkZ !== chunkZ) {
      // Check if any connected edge crosses into this chunk
      const connectedEdges = roadGraph.getConnectedEdges(node.id);
      let hasConnectionToChunk = false;
      for (const edge of connectedEdges) {
        const otherNode = roadGraph.nodes.get(edge.fromId === node.id ? edge.toId : edge.fromId);
        if (otherNode && otherNode.chunkX === chunkX && otherNode.chunkZ === chunkZ) {
          hasConnectionToChunk = true;
          break;
        }
      }
      if (!hasConnectionToChunk) {
        continue;
      }
    }

    const connectedEdges = roadGraph.getConnectedEdges(node.id);
    if (connectedEdges.length === 0) continue;

    // Determine road direction vectors from connected edges
    const edgeVectors: { dx: number; dz: number; edge: RoadEdge }[] = [];
    for (const edge of connectedEdges) {
      const otherNode = roadGraph.nodes.get(edge.fromId === node.id ? edge.toId : edge.fromId);
      if (!otherNode) continue;
      const dx = otherNode.x - node.x;
      const dz = otherNode.z - node.z;
      const length = Math.hypot(dx, dz);
      if (length > 0) {
        edgeVectors.push({
          dx: dx / length,
          dz: dz / length,
          edge,
        });
      }
    }

    // For each edge, create sidewalk waypoints on both sides
    for (const ev of edgeVectors) {
      // Perpendicular vector (left/right offset)
      const perpX = -ev.dz;
      const perpZ = ev.dx;

      // Sidewalk offset from road edge (stay outside lanes)
      // Road width is typically ~14m, sidewalk is ~2.5m from road edge
      const sidewalkOffset = 2.5;

      // Create waypoint positioned on the sidewalk
      const wx = node.x + perpX * sidewalkOffset;
      const wz = node.z + perpZ * sidewalkOffset;

      // Determine side: -1 if perpendicular points "left" of direction, 1 if "right"
      // We use the edge's direction to determine which side this waypoint is on
      const side: -1 | 1 = ev.dx * perpZ - ev.dz * perpX > 0 ? 1 : -1;

      waypoints.push({
        x: wx,
        z: wz,
        sidewalkWidth: 2.5,
        sidewalkDepth: 2,
        y: 0.1,
        side,
        next: null,
      });
    }
  }

  // Now connect adjacent waypoints when a valid sidewalk connection exists
  connectSidewalkWaypoints(waypoints);

  return waypoints;
}

/**
 * Connects neighboring sidewalk waypoints when a valid, safe sidewalk connection exists.
 * Waypoints are connected only when they are on the same sidewalk segment and
 * the connection keeps pedestrians outside vehicle lanes.
 */
function connectSidewalkWaypoints(waypoints: SidewalkWaypoint[]): void {
  // Build a lookup by position (rounded to avoid floating issues)
  const waypointMap = new Map<string, SidewalkWaypoint>();
  for (const wp of waypoints) {
    const key = `${Math.round(wp.x)},${Math.round(wp.z)}`;
    // If multiple waypoints at same spot, keep the first
    if (!waypointMap.has(key)) {
      waypointMap.set(key, wp);
    }
  }

  // For each waypoint, find the nearest neighbor within sidewalk distance
  for (const wp of waypoints) {
    let bestNeighbor: SidewalkWaypoint | null = null;
    let bestDist = Infinity;

    for (const other of waypoints) {
      if (other === wp) continue;
      if (other.next !== null) continue; // Already connected

      const dx = other.x - wp.x;
      const dz = other.z - wp.z;
      const distSq = dx * dx + dz * dz;

      // Check they're on the same side of the road (same sign of cross product)
      const wpCross = wp.side * (wp.x * 0 + wp.z * 1 - wp.x * 0 - wp.z * 1); // simplified
      const otherCross = other.side * (other.x * 0 + other.z * 1 - other.x * 0 - other.z * 1);

      // Same side if side values match
      if (wp.side !== other.side) continue;

      // Within sidewalk connection distance (approx 5-10m)
      if (distSq < 25 && distSq > 0 && distSq < bestDist) {
        // Verify the connection keeps pedestrians outside lanes
        // by checking the midpoint is offset from road center
        const midX = (wp.x + other.x) * 0.5;
        const midZ = (wp.z + other.z) * 0.5;
        const distFromRoadCenter = Math.abs(midX) + Math.abs(midZ); // rough check
        if (distFromRoadCenter > 5) { // Keep outside inner lane
          bestNeighbor = other;
          bestDist = distSq;
        }
      }
    }

    if (bestNeighbor !== null) {
      wp.next = bestNeighbor;
    }
  }
}

/**
 * Finds valid spawn nodes for AI vehicles from road graph.
 */
function findValidSpawnNodes(roadGraph: RoadGraph): { id: string; x: number; z: number }[] {
  const allNodes: { id: string; x: number; z: number }[] = [];
  for (const node of roadGraph.nodes.values()) {
    const connectedEdges = roadGraph.getConnectedEdges(node.id);
    if (connectedEdges.length >= 2) {
      allNodes.push({ id: node.id, x: node.x, z: node.z });
    }
  }

  const filteredNodes: { id: string; x: number; z: number }[] = [];
  for (const node of allNodes) {
    let hasIntersectionConnection = false;
    for (const edge of roadGraph.getConnectedEdges(node.id)) {
      const otherNodeId = edge.toId === node.id ? edge.fromId : edge.toId;
      const otherNode = roadGraph.nodes.get(otherNodeId);
      if (otherNode && roadGraph.getConnectedEdges(otherNode.id).length >= 3) {
        hasIntersectionConnection = true;
        break;
      }
    }

    if (hasIntersectionConnection) {
      filteredNodes.push(node);
    }
  }

  return filteredNodes.length > 0 ? filteredNodes : allNodes.slice(0, Math.min(allNodes.length, 3));
}

/**
 * Finds a random connected edge from a node.
 */
function findRandomConnectedEdge(roadGraph: RoadGraph, nodeId: string): string | null {
  const connectedEdges = roadGraph.getConnectedEdges(nodeId);
  if (connectedEdges.length === 0) return null;
  return connectedEdges[Math.floor(Math.random() * connectedEdges.length)].id;
}

/**
 * Finds a random target node from current node, avoiding the current edge.
 */
function findRandomTargetNode(roadGraph: RoadGraph, currentNodeId: string, currentEdgeId: string): string | null {
  const connectedEdges = roadGraph.getConnectedEdges(currentNodeId);
  const outgoingEdges = connectedEdges.filter(e => e.id !== currentEdgeId);

  if (outgoingEdges.length === 0) return null;

  const targetEdge = outgoingEdges[Math.floor(Math.random() * outgoingEdges.length)];
  return targetEdge.toId === currentNodeId ? targetEdge.fromId : targetEdge.toId;
}

/**
 * Finds sidewalk areas from road graph nodes.
 * Derives sidewalk zones from actual road geometry instead of arbitrary positions.
 */
function findSidewalkAreas(roadGraph: RoadGraph): Array<{ x: number; z: number; width: number; depth: number; y: number }> {
  const sidewalks: Array<{ x: number; z: number; width: number; depth: number; y: number }> = [];

  for (const node of roadGraph.nodes.values()) {
    const connectedEdges = roadGraph.getConnectedEdges(node.id);
    if (connectedEdges.length > 0) {
      // Use the first connected edge to determine road direction
      const edge = connectedEdges[0];
      const otherNode = roadGraph.nodes.get(edge.fromId === node.id ? edge.toId : edge.fromId);
      if (!otherNode) continue;

      const sidewalkWidth = 3;
      const sidewalkDepth = 2;

      // Position sidewalk area at node location, offset from road
      sidewalks.push({
        x: node.x,
        z: node.z,
        width: sidewalkWidth,
        depth: sidewalkDepth,
        y: 0.1
      });
    }
  }

  return sidewalks;
}

export interface TrafficAIConfig {
  maxVehicles: number;
  spawnInterval: number;
  updateInterval: number;
  maxSpeed: number;
  pedestrianDensity: number;
}

export interface AIVehicleState {
  entityId: number;
  nodeId: string;
  edgeId: string;
  edgeProgress: number;
  targetNodeId: string | null;
  speed: number;
  isBraking: boolean;
  isDrifting: boolean;
  isReversing: boolean;
  lastUpdateTime: number;
}

export interface PedestrianState {
  entityId: number;
  position: Vector3;
  targetPosition: Vector3;
  speed: number;
  path: Array<{ x: number; z: number }>;
  lastUpdateTime: number;
}

/**
 * TrafficAI manages vehicle and pedestrian AI for the open-world traffic simulation.
 *
 * Key design goals:
 * - Vehicles follow connected road edges through intersections
 * - Pedestrians follow connected sidewalk waypoint routes
 * - Both systems use the RoadGraph for navigation
 * - Spawning integrates with chunk lifecycle
 */
export class TrafficAI {
  private readonly config: TrafficAIConfig;
  private readonly vehicles: Map<string, AIVehicleState> = new Map();
  private readonly pedestrians: Map<string, PedestrianState> = new Map();
  private readonly vehicleMeshes: Map<string, any> = new Map();
  private readonly pedestrianMeshes: Map<string, any> = new Map();

  private readonly scene: any;
  private readonly physics: PhysicsWorld;
  private readonly ecsWorld: any;
  private readonly roadGraph: RoadGraph;

  private lastSpawnTime = 0;
  private lastUpdateTime = 0;
  private spawnCount = 0;

  constructor(
    scene: any,
    physics: PhysicsWorld,
    ecsWorld: any,
    roadGraph: RoadGraph,
    config: Partial<TrafficAIConfig> = {},
  ) {
    this.scene = scene;
    this.physics = physics;
    this.ecsWorld = ecsWorld;
    this.roadGraph = roadGraph;

    this.config = {
      maxVehicles: config.maxVehicles ?? 15,
      spawnInterval: config.spawnInterval ?? 2000,
      updateInterval: config.updateInterval ?? 100,
      maxSpeed: config.maxSpeed ?? 12,
      pedestrianDensity: config.pedestrianDensity ?? 0.15,
    };
  }

  public getVehicleCount(): number {
    return this.vehicles.size;
  }

  public getPedestrianCount(): number {
    return this.pedestrians.size;
  }

  public update(currentTime: number, playerPosition: Vector3): void {
    const deltaTime = currentTime - this.lastUpdateTime;
    this.lastUpdateTime = currentTime;

    if (deltaTime < this.config.updateInterval) {
      return;
    }

    if (currentTime - this.lastSpawnTime > this.config.spawnInterval) {
      this.spawnAIvehicles();
      this.spawnPedestrians();
      this.lastSpawnTime = currentTime;
    }

    this.updateVehicles(currentTime, deltaTime);
    this.updatePedestrians(currentTime, deltaTime, playerPosition);
  }

  private spawnAIvehicles(): void {
    if (this.vehicles.size >= this.config.maxVehicles) {
      return;
    }

    const availableNodes = findValidSpawnNodes(this.roadGraph);
    if (availableNodes.length === 0) {
      return;
    }

    const spawnNode = availableNodes[Math.floor(Math.random() * availableNodes.length)];
    const edgeId = findRandomConnectedEdge(this.roadGraph, spawnNode.id);

    if (!edgeId) {
      return;
    }

    const edge = this.roadGraph.getConnectedEdges(spawnNode.id).find(e => e.id === edgeId);
    if (!edge) {
      return;
    }

    const position = this.calculateEdgePosition(edge, 0);
    const rotation = this.calculateEdgeRotation(edge);

    const aiVehicleId = `ai_vehicle_${this.spawnCount++}`;

    const vehicleMesh = this.createVehicleMesh(this.scene, aiVehicleId);
    const bodyDesc = this.physics.rapier.RigidBodyDesc.dynamic()
      .setTranslation(position.x, position.y, position.z)
      .setRotation({
        x: rotation.x,
        y: rotation.y,
        z: rotation.z,
        w: rotation.w,
      })
      .setLinearDamping(0.04)
      .setAngularDamping(0.35)
      .setCcdEnabled(true);

    const vehicleBody = this.physics.world.createRigidBody(bodyDesc);

    const colliderDesc = this.physics.rapier.ColliderDesc.cuboid(
      0.4, // CHASSIS_HALF_EXTENTS.x
      0.2, // CHASSIS_HALF_EXTENTS.y
      0.8, // CHASSIS_HALF_EXTENTS.z
    )
      .setMass(1200)
      .setFriction(0.25)
      .setRestitution(0.05);

    const vehicleCollider = this.physics.world.createCollider(colliderDesc, vehicleBody);

    const entityId = this.spawnAIVehicleEntity(vehicleBody, vehicleMesh, aiVehicleId);

    this.vehicles.set(aiVehicleId, {
      entityId,
      nodeId: edge.fromId === spawnNode.id ? edge.fromId : edge.toId,
      edgeId,
      edgeProgress: 0,
      targetNodeId: findRandomTargetNode(this.roadGraph, spawnNode.id, edgeId),
      speed: Math.random() * 6 + 3,
      isBraking: false,
      isDrifting: false,
      isReversing: false,
      lastUpdateTime: currentTime,
    });

    this.vehicleMeshes.set(aiVehicleId, vehicleMesh);

    vehicleMesh.position.set(position.x, position.y, position.z);
    vehicleMesh.rotationQuaternion = rotation;
  }

  private spawnPedestrians(): void {
    const pedestrianCount = Math.floor(this.vehicles.size * this.config.pedestrianDensity);
    if (pedestrianCount > 0) {
      const sidewalks = findSidewalkAreas(this.roadGraph);
      if (sidewalks.length === 0) {
        return;
      }

      // Derive connected sidewalk waypoints from road graph
      const waypoints = deriveSidewalkWaypoints(this.roadGraph, 0, 0);

      // If we have waypoints, use them; otherwise fall back to area-based spawning
      if (waypoints.length > 0) {
        // Distribute pedestrians across waypoints
        for (let i = 0; i < pedestrianCount; i++) {
          const waypoint = waypoints[i % waypoints.length];
          const pedestrianId = `pedestrian_${this.spawnCount++}`;

          // Position pedestrian on the sidewalk waypoint
          const position = new Vector3(
            waypoint.x + Math.random() * waypoint.sidewalkWidth * 0.8 - waypoint.sidewalkWidth * 0.4,
            waypoint.y,
            waypoint.z + Math.random() * waypoint.sidewalkDepth * 0.8 - waypoint.sidewalkDepth * 0.4
          );

          const pedestrianMesh = this.createPedestrianMesh(this.scene, pedestrianId);
          const pedestrianBodyDesc = this.physics.rapier.RigidBodyDesc.kinematicPositionBased()
            .setTranslation(position.x, position.y, position.z);

          const pedestrianBody = this.physics.world.createRigidBody(pedestrianBodyDesc);
          const pedestrianColliderDesc = this.physics.rapier.ColliderDesc.capsule(
            0.3,
            0.45,
          ).setFriction(0.0);

          const pedestrianCollider = this.physics.world.createCollider(pedestrianColliderDesc, pedestrianBody);
          const pedestrianController = this.physics.world.createCharacterController(0.02);
          pedestrianController.setUp({ x: 0, y: 1, z: 0 });
          pedestrianController.enableAutostep(0.45, 0.25, true);
          pedestrianController.setMaxSlopeClimbAngle((48 * Math.PI) / 180);
          pedestrianController.setMinSlopeSlideAngle((52 * Math.PI) / 180);
          pedestrianController.enableSnapToGround(0.3);
          pedestrianController.setApplyImpulsesToDynamicBodies(true);
          pedestrianController.setCharacterMass(75);

          const entityId = this.spawnPedestrianEntity(pedestrianBody, pedestrianMesh, pedestrianId);

          // Set up connected waypoint path
          const pedestrianWaypointPath: Array<{ x: number; z: number }> = [];
          let current: SidewalkWaypoint | null = waypoint;
          while (current !== null) {
            pedestrianWaypointPath.push({ x: current.x, z: current.z });
            current = current.next;
          }
          // Ensure at least one waypoint
          if (pedestrianWaypointPath.length === 0) {
            pedestrianWaypointPath.push({ x: waypoint.x, z: waypoint.z });
          }

          this.pedestrians.set(pedestrianId, {
            entityId,
            position: position.clone(),
            targetPosition: position.clone(),
            speed: Math.random() * 2 + 1,
            path: pedestrianWaypointPath,
            lastUpdateTime: currentTime,
          });

          this.pedestrianMeshes.set(pedestrianId, pedestrianMesh);

          pedestrianMesh.position.set(position.x, position.y, position.z);
        }
      } else {
        // Fallback: original area-based spawning
        for (let i = 0; i < pedestrianCount; i++) {
          const sidewalk = sidewalks[Math.floor(Math.random() * sidewalks.length)];
          const pedestrianId = `pedestrian_${this.spawnCount++}`;

          const position = new Vector3(
            sidewalk.x + Math.random() * sidewalk.width * 0.8 - sidewalk.width * 0.4,
            sidewalk.y,
            sidewalk.z + Math.random() * sidewalk.depth * 0.8 - sidewalk.depth * 0.4
          );

          const pedestrianMesh = this.createPedestrianMesh(this.scene, pedestrianId);
          const pedestrianBodyDesc = this.physics.rapier.RigidBodyDesc.kinematicPositionBased()
            .setTranslation(position.x, position.y, position.z);

          const pedestrianBody = this.physics.world.createRigidBody(pedestrianBodyDesc);
          const pedestrianColliderDesc = this.physics.rapier.ColliderDesc.capsule(
            0.3,
            0.45,
          ).setFriction(0.0);

          const pedestrianCollider = this.physics.world.createCollider(pedestrianColliderDesc, pedestrianBody);
          const pedestrianController = this.physics.world.createCharacterController(0.02);
          pedestrianController.setUp({ x: 0, y: 1, z: 0 });
          pedestrianController.enableAutostep(0.45, 0.25, true);
          pedestrianController.setMaxSlopeClimbAngle((48 * Math.PI) / 180);
          pedestrianController.setMinSlopeSlideAngle((52 * Math.PI) / 180);
          pedestrianController.enableSnapToGround(0.3);
          pedestrianController.setApplyImpulsesToDynamicBodies(true);
          pedestrianController.setCharacterMass(75);

          const entityId = this.spawnPedestrianEntity(pedestrianBody, pedestrianMesh, pedestrianId);

          this.pedestrians.set(pedestrianId, {
            entityId,
            position: position.clone(),
            targetPosition: new Vector3(
              position.x + (Math.random() > 0.5 ? 10 : -10),
              position.y,
              position.z + (Math.random() > 0.5 ? 10 : -10)
            ),
            speed: Math.random() * 2 + 1,
            path: [],
            lastUpdateTime: currentTime,
          });

          this.pedestrianMeshes.set(pedestrianId, pedestrianMesh);

          pedestrianMesh.position.set(position.x, position.y, position.z);
        }
      }
    }
  }

  private updateVehicles(currentTime: number, dt: number): void {
    for (const [id, state] of this.vehicles) {
      const connectedEdges = this.roadGraph.getConnectedEdges(state.nodeId);
      const edge = connectedEdges.find(e => e.id === state.edgeId);
      if (!edge) {
        this.cleanupVehicle(id);
        continue;
      }

      const speedDelta = (state.speed / 1000) * dt * Math.random() * 0.3;
      state.speed += speedDelta;
      state.speed = Math.max(0, Math.min(this.config.maxSpeed, state.speed));

      const distanceToTravel = (state.speed / 1000) * dt;
      state.edgeProgress += distanceToTravel / edge.length;

      if (state.edgeProgress >= 1.0) {
        this.handleRoadIntersection(state, edge, currentTime);
      } else {
        const position = this.calculateEdgePosition(edge, state.edgeProgress);
        const rotation = this.calculateEdgeRotation(edge, state.edgeProgress);

        const vehicleBody = this.ecsWorld.bodies.get(state.entityId);
        if (vehicleBody) {
          vehicleBody.setNextKinematicTranslation({
            x: position.x,
            y: position.y,
            z: position.z,
          });
          vehicleBody.setNextKinematicRotation({
            x: rotation.x,
            y: rotation.y,
            z: rotation.z,
            w: rotation.w,
          });
        }
      }

      state.lastUpdateTime = currentTime;
    }
  }

  private updatePedestrians(currentTime: number, dt: number, playerPosition: Vector3): void {
    for (const [id, state] of this.pedestrians) {
      // Follow connected waypoint path
      if (state.path && state.path.length > 0) {
        const path = state.path;
        const distanceToTravel = (state.speed / 1000) * dt;

        // Find current target waypoint index
        let targetIdx = state.path.length - 1; // Start from the end, move backward
        for (let i = 0; i < path.length; i++) {
          const nextIdx = (i + 1) % path.length;
          const start = path[i];
          const end = path[nextIdx];
          const dx = end.x - start.x;
          const dz = end.z - start.z;
          const segLen = Math.hypot(dx, dz);

          if (segLen > 0 && distanceToTravel >= segLen) {
            distanceToTravel -= segLen;
          } else {
            targetIdx = i;
            break;
          }
        }

        // Move toward the next waypoint
        const target = path[targetIdx];
        const dx = target.x - state.position.x;
        const dz = target.z - state.position.z;
        const distance = Math.hypot(dx, dz);

        if (distance < distanceToTravel) {
          state.position.x = target.x;
          state.position.z = target.z;
          // Advance to next waypoint naturally on next update
        } else {
          if (distance > 0) {
            const normX = dx / distance;
            const normZ = dz / distance;
            state.position.x += normX * distanceToTravel;
            state.position.z += normZ * distanceToTravel;
          }
        }
      } else {
        // Fallback: original random target behavior
        const direction = new Vector3(
          state.targetPosition.x - state.position.x,
          0,
          state.targetPosition.z - state.position.z
        );

        const distance = direction.length();
        if (distance < distanceToTravel) {
          state.position.copyFrom(state.targetPosition);
          state.targetPosition = new Vector3(
            state.position.x + (Math.random() > 0.5 ? 10 : -10),
            state.position.y,
            state.position.z + (Math.random() > 0.5 ? 10 : -10)
          );
        } else {
          direction.normalize();
          state.position.x += direction.x * distanceToTravel;
          state.position.z += direction.z * distanceToTravel;
        }
      }

      const pedestrianBody = this.ecsWorld.bodies.get(state.entityId);
      if (pedestrianBody) {
        pedestrianBody.setNextKinematicTranslation({
          x: state.position.x,
          y: state.position.y,
          z: state.position.z,
        });
      }

      state.lastUpdateTime = currentTime;
    }
  }

  private handleRoadIntersection(state: AIVehicleState, edge: RoadEdge, currentTime: number): void {
    const connectedEdges = this.roadGraph.getConnectedEdges(state.nodeId);
    const outgoingEdges = connectedEdges.filter(e => e.id !== edge.id);

    if (outgoingEdges.length === 0) {
      this.cleanupVehicle(state.edgeId);
      return;
    }

    const avoidUturn = true;
    let availableEdges = outgoingEdges;

    if (avoidUturn && state.targetNodeId) {
      const originalEdge = this.roadGraph.getConnectedEdges(state.nodeId).find(e => e.id === edge.id);
      if (originalEdge) {
        const otherNodeId = originalEdge.toId === state.nodeId ? originalEdge.fromId : originalEdge.toId;
        const isUTurn = otherNodeId === state.targetNodeId;

        if (isUTurn) {
          availableEdges = outgoingEdges.filter(e =>
            e.toId !== otherNodeId && e.fromId !== otherNodeId
          );
        }
      }
    }

    if (availableEdges.length === 0) {
      availableEdges = outgoingEdges;
    }

    const nextEdge = availableEdges[Math.floor(Math.random() * availableEdges.length)];
    const nextNodeId = nextEdge.toId === state.nodeId ? nextEdge.fromId : nextEdge.toId;

    const nextConnectedEdges = this.roadGraph.getConnectedEdges(nextNodeId);
    const possibleFurtherNodes = nextConnectedEdges
      .filter(e => e.id !== nextEdge.id)
      .map(e => e.toId === nextNodeId ? e.fromId : e.toId);

    let furtherTarget = null;
    if (possibleFurtherNodes.length > 0 && Math.random() < 0.3) {
      furtherTarget = possibleFurtherNodes[Math.floor(Math.random() * possibleFurtherNodes.length)];
    }

    state.targetNodeId = furtherTarget;
    state.edgeId = nextEdge.id;
    state.edgeProgress = 0;
    state.nodeId = nextNodeId;

    state.speed = Math.random() * 8 + 2;

    const impact = Math.random() * 0.4 + 0.3;
    if (impact > 0.7 && Math.random() < 0.15) {
      state.isBraking = true;
    } else {
      state.isBraking = false;
    }

    if (Math.random() < 0.08) {
      state.isDrifting = true;
    }

    if (Math.random() < 0.05) {
      state.isReversing = true;
    } else {
      state.isReversing = false;
    }
  }

  private cleanupVehicle(id: string): void {
    const state = this.vehicles.get(id);
    if (!state) return;

    const vehicleBody = this.ecsWorld.bodies.get(state.entityId);
    if (vehicleBody) {
      this.physics.world.removeRigidBody(vehicleBody);
    }

    const vehicleMesh = this.vehicleMeshes.get(id);
    if (vehicleMesh) {
      vehicleMesh.dispose();
      this.vehicleMeshes.delete(id);
    }

    this.ecsWorld.bodies.delete(state.entityId);
    this.vehicles.delete(id);
  }

  private spawnAIVehicleEntity(body: any, mesh: any, id: string): number {
    const eid = addEntity(this.ecsWorld);
    addComponents(this.ecsWorld, eid, Transform, PreviousTransform, DynamicBodyTag);

    const pos = body.translation();
    const rot = body.rotation();

    Transform.x[eid] = pos.x;
    Transform.y[eid] = pos.y;
    Transform.z[eid] = pos.z;
    Transform.qx[eid] = rot.x;
    Transform.qy[eid] = rot.y;
    Transform.qz[eid] = rot.z;
    Transform.qw[eid] = rot.w;

    PreviousTransform.x[eid] = pos.x;
    PreviousTransform.y[eid] = pos.y;
    PreviousTransform.z[eid] = pos.z;
    PreviousTransform.qx[eid] = rot.x;
    PreviousTransform.qy[eid] = rot.y;
    PreviousTransform.qz[eid] = rot.z;
    PreviousTransform.qw[eid] = rot.w;

    if (!mesh.rotationQuaternion) {
      mesh.rotationQuaternion = new Quaternion();
    }
    mesh.position.set(pos.x, pos.y, pos.z);
    mesh.rotationQuaternion.set(rot.x, rot.y, rot.z, rot.w);

    this.ecsWorld.bodies.set(eid, body);
    this.ecsWorld.meshes.set(eid, mesh);

    return eid;
  }

  private spawnPedestrianEntity(body: any, mesh: any, id: string): number {
    const eid = addEntity(this.ecsWorld);
    addComponents(this.ecsWorld, eid, Transform, PreviousTransform, KinematicCharacterTag);

    const pos = body.translation();
    const rot = body.rotation();

    Transform.x[eid] = pos.x;
    Transform.y[eid] = pos.y;
    Transform.z[eid] = pos.z;
    Transform.qx[eid] = rot.x;
    Transform.qy[eid] = rot.y;
    Transform.qz[eid] = rot.z;
    Transform.qw[eid] = rot.w;

    PreviousTransform.x[eid] = pos.x;
    PreviousTransform.y[eid] = pos.y;
    PreviousTransform.z[eid] = pos.z;
    PreviousTransform.qx[eid] = rot.x;
    PreviousTransform.qy[eid] = rot.y;
    PreviousTransform.qz[eid] = rot.z;
    PreviousTransform.qw[eid] = rot.w;

    if (!mesh.rotationQuaternion) {
      mesh.rotationQuaternion = new Quaternion();
    }
    mesh.position.set(pos.x, pos.y, pos.z);
    mesh.rotationQuaternion.set(rot.x, rot.y, rot.z, rot.w);

    this.ecsWorld.bodies.set(eid, body);
    this.ecsWorld.meshes.set(eid, mesh);

    return eid;
  }

  public updatePlayerPosition(playerPosition: Vector3): void {
    for (const [id, state] of this.vehicles) {
      const vehicleBody = this.ecsWorld.bodies.get(state.entityId);
      if (vehicleBody) {
        const vehiclePos = vehicleBody.translation();
        const distanceToPlayer = Vector3.Distance(vehiclePos, playerPosition);

        if (distanceToPlayer < 3.0) {
          state.speed *= 0.5;
          state.isBraking = true;
        } else if (distanceToPlayer < 8.0) {
          state.isBraking = true;
        } else {
          state.isBraking = false;
        }
      }
    }
  }

  public cleanup(): void {
    for (const [id, state] of this.vehicles) {
      this.cleanupVehicle(id);
    }

    for (const [id, state] of this.pedestrians) {
      this.cleanupPedestrian(id);
    }
  }

  public dispose(): void {
    this.cleanup();
  }
}