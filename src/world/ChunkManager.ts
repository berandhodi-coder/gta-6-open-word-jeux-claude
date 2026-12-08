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
import type { RoadGraph } from '../data/RoadGraph.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import {
  CHUNK_SIZE as CHUNK_SIZE_M,
  STREAM_RADIUS as STREAM_RADIUS_M,
  WORLD_HALF_SIZE as WORLD_HALF_SIZE_M,
  DistrictType,
  clampChunkCoord,
  getBuildingConfigsForChunk,
  getDistrictForChunk,
  getTreeOffsetsForChunk,
  hash2D,
  isCentralPlazaChunk,
  isChunkInWorld,
} from './worldGeneration.ts';

export { DistrictType } from './worldGeneration.ts';

export interface ChunkCoord {
  x: number;
  z: number;
}

interface LoadedChunk {
  coord: ChunkCoord;
  meshes: Mesh[];
  materials: StandardMaterial[];
  bodies: RAPIER.RigidBody[];
}

/**
 * Manages 100m x 100m chunks inside a 13x13 (1300m x 1300m) world with a 3x3
 * active grid, progressive queue loading, deterministic district generation,
 * and RoadGraph integration.
 */
export class ChunkManager {
  public static readonly CHUNK_SIZE = CHUNK_SIZE_M;
  public static readonly STREAM_RADIUS = STREAM_RADIUS_M; // 3x3 active grid
  public static readonly WORLD_HALF_SIZE = WORLD_HALF_SIZE_M;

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

    const chunkX = clampChunkCoord(
      Math.floor((position.x + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE),
    );
    const chunkZ = clampChunkCoord(
      Math.floor((position.z + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE),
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

    // Load the player's own chunk immediately so the road under the player is
    // registered before AI spawning probes the graph.
    const centerKey = `${centerChunkX},${centerChunkZ}`;
    if (!this.loadedChunks.has(centerKey) && !this.queuedKeys.has(centerKey)) {
      this.queuedKeys.add(centerKey);
      this.loadingQueue.unshift({ x: centerChunkX, z: centerChunkZ });
    }

    for (let x = centerChunkX - radius; x <= centerChunkX + radius; x++) {
      for (let z = centerChunkZ - radius; z <= centerChunkZ + radius; z++) {
        if (!isChunkInWorld(x, z)) {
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

    // Drop queued loads that fell outside the new active window. Without this,
    // a chunk queued under a previous center can load after the player stops,
    // leaving more than the 3x3 active set resident.
    for (let i = this.loadingQueue.length - 1; i >= 0; i--) {
      const coord = this.loadingQueue[i];
      const key = `${coord.x},${coord.z}`;
      if (!neededKeys.has(key)) {
        this.loadingQueue.splice(i, 1);
        this.queuedKeys.delete(key);
      }
    }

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

  private loadChunk(chunkX: number, chunkZ: number): void {
    const meshes: Mesh[] = [];
    const materials: StandardMaterial[] = [];
    const bodies: RAPIER.RigidBody[] = [];
    const worldX = chunkX * ChunkManager.CHUNK_SIZE;
    const worldZ = chunkZ * ChunkManager.CHUNK_SIZE;
    const district = getDistrictForChunk(chunkX, chunkZ);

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

    materials.push(roadMat, sidewalkMat, markingMat, buildingMat, treeMat, trunkMat);

    const tint = 0.9 + hash2D(chunkX, chunkZ, 99) * 0.2;
    switch (district) {
      case DistrictType.Downtown:
        buildingMat.diffuseColor = new Color3(0.25 * tint, 0.32 * tint, 0.45 * tint);
        buildingMat.specularColor = new Color3(0.5, 0.6, 0.7);
        break;
      case DistrictType.Residential:
        buildingMat.diffuseColor = new Color3(0.72 * tint, 0.58 * tint, 0.48 * tint);
        buildingMat.specularColor = new Color3(0.1, 0.1, 0.1);
        break;
      case DistrictType.Industrial:
        buildingMat.diffuseColor = new Color3(0.45 * tint, 0.45 * tint, 0.42 * tint);
        buildingMat.specularColor = new Color3(0.3, 0.3, 0.3);
        break;
      case DistrictType.Parks:
        buildingMat.diffuseColor = new Color3(0.3 * tint, 0.5 * tint, 0.35 * tint);
        buildingMat.specularColor = new Color3(0.1, 0.1, 0.1);
        break;
    }

    const halfSize = ChunkManager.CHUNK_SIZE * 0.5;
    const roadWidth = 14;
    const sidewalkWidth = 2.5;

    // Each chunk owns a full 100m cross of roads; adjacent chunks connect.
    const actualRoadWidth = 2 * halfSize;
    const actualRoadDepth = roadWidth;
    const roadCenterX = worldX;
    const roadCenterZ = worldZ;

    const roadXMesh = MeshBuilder.CreateBox(
      `roadX_${chunkX}_${chunkZ}`,
      { width: actualRoadWidth, height: 0.15, depth: roadWidth },
      this.scene,
    );
    roadXMesh.position.set(roadCenterX, 0.05, roadCenterZ);
    roadXMesh.receiveShadows = true;
    roadXMesh.material = roadMat;
    meshes.push(roadXMesh);

    const roadZMesh = MeshBuilder.CreateBox(
      `roadZ_${chunkX}_${chunkZ}`,
      { width: roadWidth, height: 0.16, depth: actualRoadWidth },
      this.scene,
    );
    roadZMesh.position.set(roadCenterX, 0.055, roadCenterZ);
    roadZMesh.receiveShadows = true;
    roadZMesh.material = roadMat;
    meshes.push(roadZMesh);

    const markingX = MeshBuilder.CreateBox(
      `markingX_${chunkX}_${chunkZ}`,
      { width: Math.min(actualRoadWidth, 20), height: 0.17, depth: 0.35 },
      this.scene,
    );
    markingX.position.set(roadCenterX, 0.06, roadCenterZ);
    markingX.material = markingMat;
    meshes.push(markingX);

    const markingZ = MeshBuilder.CreateBox(
      `markingZ_${chunkX}_${chunkZ}`,
      { width: 0.35, height: 0.17, depth: Math.min(actualRoadWidth, 20) },
      this.scene,
    );
    markingZ.position.set(roadCenterX, 0.06, roadCenterZ);
    markingZ.material = markingMat;
    meshes.push(markingZ);

    for (const side of [-1, 1]) {
      const sidewalkX = MeshBuilder.CreateBox(
        `sidewalkX_${chunkX}_${chunkZ}_${side}`,
        { width: actualRoadWidth, height: 0.22, depth: sidewalkWidth },
        this.scene,
      );
      sidewalkX.position.set(
        roadCenterX,
        0.08,
        roadCenterZ + side * (roadWidth * 0.5 + sidewalkWidth * 0.5),
      );
      sidewalkX.receiveShadows = true;
      sidewalkX.material = sidewalkMat;
      meshes.push(sidewalkX);

      const sidewalkZ = MeshBuilder.CreateBox(
        `sidewalkZ_${chunkX}_${chunkZ}_${side}`,
        { width: sidewalkWidth, height: 0.22, depth: actualRoadWidth },
        this.scene,
      );
      sidewalkZ.position.set(
        roadCenterX + side * (roadWidth * 0.5 + sidewalkWidth * 0.5),
        0.08,
        roadCenterZ,
      );
      sidewalkZ.receiveShadows = true;
      sidewalkZ.material = sidewalkMat;
      meshes.push(sidewalkZ);
    }

    bodies.push(
      this.physics.createStaticBox(
        { x: actualRoadWidth * 0.5, y: 0.075, z: actualRoadDepth * 0.5 },
        { x: roadCenterX, y: -0.075, z: roadCenterZ },
        { friction: 0.8, restitution: 0.1 },
      ),
      this.physics.createStaticBox(
        { x: actualRoadDepth * 0.5, y: 0.075, z: actualRoadWidth * 0.5 },
        { x: roadCenterX, y: -0.075, z: roadCenterZ },
        { friction: 0.8, restitution: 0.1 },
      ),
    );

    // Register with RoadGraph
    this.roadGraph.addChunkRoads(chunkX, chunkZ, roadCenterX, roadCenterZ);

    const isPlaza = isCentralPlazaChunk(chunkX, chunkZ);
    if (isPlaza || district === DistrictType.Parks) {
      const groundMesh = MeshBuilder.CreateBox(
        `${isPlaza ? 'plazaGround' : 'parkGround'}_${chunkX}_${chunkZ}`,
        {
          width: ChunkManager.CHUNK_SIZE - 18,
          height: 0.12,
          depth: ChunkManager.CHUNK_SIZE - 18,
        },
        this.scene,
      );
      groundMesh.position.set(worldX, 0.04, worldZ);
      groundMesh.receiveShadows = true;
      groundMesh.material = isPlaza ? sidewalkMat : buildingMat;
      meshes.push(groundMesh);
    }

    const buildingConfigs = getBuildingConfigsForChunk(district, chunkX, chunkZ);
    for (let i = 0; i < buildingConfigs.length; i++) {
      const cfg = buildingConfigs[i];
      const bX = worldX + cfg.xOffset;
      const bZ = worldZ + cfg.zOffset;
      const bY = cfg.height * 0.5;

      const bMesh = MeshBuilder.CreateBox(
        `building_${chunkX}_${chunkZ}_${i}`,
        { width: cfg.width, height: cfg.height, depth: cfg.depth },
        this.scene,
      );
      bMesh.position.set(bX, bY, bZ);
      bMesh.receiveShadows = true;
      bMesh.material = buildingMat;
      this.shadowGenerator.addShadowCaster(bMesh);
      meshes.push(bMesh);

      bodies.push(
        this.physics.createStaticBox(
          { x: cfg.width * 0.5, y: cfg.height * 0.5, z: cfg.depth * 0.5 },
          { x: bX, y: bY, z: bZ },
          { friction: 0.8, restitution: 0.05 },
        ),
      );

      if (cfg.landmark) {
        const roof = MeshBuilder.CreateBox(
          `landmark_${chunkX}_${chunkZ}_${i}`,
          { width: 2.5, height: 6, depth: 2.5 },
          this.scene,
        );
        roof.position.set(bX, cfg.height + 3, bZ);
        roof.material = buildingMat;
        meshes.push(roof);
      }
    }

    for (const t of getTreeOffsetsForChunk(district, chunkX, chunkZ)) {
      const trunk = MeshBuilder.CreateCylinder(
        `trunk_${chunkX}_${chunkZ}_${t.x}_${t.z}`,
        { diameter: 0.8, height: 4 },
        this.scene,
      );
      trunk.position.set(worldX + t.x, 2, worldZ + t.z);
      trunk.material = trunkMat;
      this.shadowGenerator.addShadowCaster(trunk);
      meshes.push(trunk);

      const foliage = MeshBuilder.CreateSphere(
        `foliage_${chunkX}_${chunkZ}_${t.x}_${t.z}`,
        { diameter: 4.5, segments: 8 },
        this.scene,
      );
      foliage.position.set(worldX + t.x, 4.5, worldZ + t.z);
      foliage.material = treeMat;
      this.shadowGenerator.addShadowCaster(foliage);
      meshes.push(foliage);
    }

    this.loadedChunks.set(`${chunkX},${chunkZ}`, {
      coord: { x: chunkX, z: chunkZ },
      meshes,
      materials,
      bodies,
    });
  }

  private unloadChunk(key: string, chunk: LoadedChunk): void {
    for (const mesh of chunk.meshes) {
      this.shadowGenerator.removeShadowCaster(mesh);
      mesh.dispose();
    }
    for (const material of chunk.materials) {
      material.dispose();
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
