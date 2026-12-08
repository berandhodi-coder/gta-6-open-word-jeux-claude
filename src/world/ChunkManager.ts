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

export interface ChunkCoord {
  x: number;
  z: number;
}

interface LoadedChunk {
  coord: ChunkCoord;
  meshes: Mesh[];
  bodies: RAPIER.RigidBody[];
}

export enum DistrictType {
  Downtown = 'Downtown',
  Residential = 'Residential',
  Industrial = 'Industrial',
  Parks = 'Parks',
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

    // Load the player's own chunk immediately so the road under the player is
    // registered before AI spawning probes the graph.
    const centerKey = `${centerChunkX},${centerChunkZ}`;
    if (!this.loadedChunks.has(centerKey) && !this.queuedKeys.has(centerKey)) {
      this.queuedKeys.add(centerKey);
      this.loadingQueue.unshift({ x: centerChunkX, z: centerChunkZ });
    }

    for (let x = centerChunkX - radius; x <= centerChunkX + radius; x++) {
      for (let z = centerChunkZ - radius; z <= centerChunkZ + radius; z++) {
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

    // The arena spans exactly 1.6 chunks, so adjacent chunk roads stay connected
    // without clamping them into the arena bounds.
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

    // North-south road through the chunk so the visible road network matches the
    // road graph, which connects chunks in all four directions.
    const roadZMesh = MeshBuilder.CreateBox(
      `roadZ_${chunkX}_${chunkZ}`,
      { width: roadWidth, height: 0.16, depth: actualRoadWidth },
      this.scene,
    );
    roadZMesh.position.set(roadCenterX, 0.055, roadCenterZ);
    roadZMesh.receiveShadows = true;
    roadZMesh.material = roadMat;
    meshes.push(roadZMesh);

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

  private getBuildingConfigsForDistrict(
    district: DistrictType,
    chunkX: number,
    chunkZ: number,
  ): Array<{ xOffset: number; zOffset: number; w: number; h: number; d: number }> {
    // Use chunkZ to vary building layout across chunks
    const zVariation = chunkZ % 3;
    switch (district) {
      case DistrictType.Downtown:
        return [
          { xOffset: chunkX > 0 ? 30 : -30, zOffset: 26 + zVariation * 2, w: 18, h: 48, d: 18 },
          { xOffset: chunkX > 0 ? 30 : -30, zOffset: -26 + zVariation * 2, w: 20, h: 56, d: 20 },
        ];
      case DistrictType.Residential:
        return [
          { xOffset: chunkX > 0 ? 28 : -28, zOffset: 24 + zVariation * 2, w: 14, h: 8, d: 12 },
          { xOffset: chunkX > 0 ? 28 : -28, zOffset: -24 + zVariation * 2, w: 15, h: 10, d: 14 },
        ];
      case DistrictType.Industrial:
        return [
          { xOffset: chunkX > 0 ? 32 : -32, zOffset: 25 + zVariation * 2, w: 26, h: 14, d: 22 },
          { xOffset: chunkX > 0 ? 32 : -32, zOffset: -25 + zVariation * 2, w: 28, h: 16, d: 24 },
        ];
      case DistrictType.Parks:
        return [
          { xOffset: chunkX > 0 ? 30 : -30, zOffset: 25 + zVariation * 2, w: 16, h: 20, d: 16 },
        ];
      default:
        return [
          { xOffset: chunkX > 0 ? 30 : -30, zOffset: 25 + zVariation * 2, w: 16, h: 20, d: 16 },
        ];
    }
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
