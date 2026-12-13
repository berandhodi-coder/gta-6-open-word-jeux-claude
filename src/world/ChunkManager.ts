import {
  AbstractMesh,
  AssetContainer,
  Color3,
  LoadAssetContainerAsync,
  Mesh,
  MeshBuilder,
  Quaternion,
  Scene,
  ShadowGenerator,
  StandardMaterial,
  TransformNode,
  Vector3,
  VertexData,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF/index.js';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { RoadEdge, RoadGraph } from '../data/RoadGraph.ts';
import type { OsmBuildingRecord, OsmRoadEdgeRecord } from '../data/osm/rabatOsmData.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import {
  fitOsmBoxClearOfRoads,
  getOsmBuildingsForChunk,
  getOsmIncidentEdgesForChunk,
  getOsmLandmarksForChunk,
  getOsmNodeById,
  getOsmNodesForChunk,
  getOsmOwnedEdgesForChunk,
  getPlazaGatewayBridgeInfo,
  isBoxClearOfOsmRoadsAndWater,
} from './rabatOsmIndex.ts';
import { getRabatZoneForChunk } from './rabatGeo.ts';
import {
  WATER_BED_Y,
  WATER_SURFACE_Y,
  getChunkWaterCoverage,
  isVerifiedOsmRoadChunk,
  isWaterAt,
  type ChunkWaterCoverage,
} from './rabatWater.ts';
import {
  CHUNK_SIZE as CHUNK_SIZE_M,
  STREAM_RADIUS as STREAM_RADIUS_M,
  TOTAL_LOGICAL_CHUNKS as TOTAL_LOGICAL_CHUNKS_M,
  WORLD_CHUNKS as WORLD_CHUNKS_M,
  WORLD_HALF_SIZE as WORLD_HALF_SIZE_M,
  WORLD_SIZE as WORLD_SIZE_M,
  DistrictType,
  clampChunkCoord,
  getBuildingConfigsForChunk,
  getDistrictForChunk,
  getTreeOffsetsForChunk,
  hash2D,
  isCentralPlazaChunk,
  isChunkInWorld,
} from './worldGeneration.ts';
import {
  getDemSamplingStatus,
  sampleDemChunkHeightfield,
  type DemSamplingStatus,
} from './demSampler.ts';
import {
  isChunkInBounds,
  queryTerrainHeight,
  sampleChunkHeightfieldSurfaceY,
  sampleConformingRoadProfile,
  type ConformingRoadSurfaceProfile,
} from './terrainHeight.ts';

export { DistrictType } from './worldGeneration.ts';

export interface ChunkCoord {
  x: number;
  z: number;
}

export interface ChunkBounds {
  minChunkX: number;
  maxChunkX: number;
  minChunkZ: number;
  maxChunkZ: number;
}

export const DEM_HEIGHTFIELD_CELLS = 8;

/**
 * Small controlled 2x2 dry urban-slope pilot patch in Salé (x: 1750..1950,
 * z: -2250..-2050, Copernicus elevation 30.18..43.88 m), clear of Central
 * Plaza, verified OSM roads, bridges, landmarks, and water, containing
 * procedural cross roads, sidewalks, 22 buildings, and 9 trees.
 */
export const DEFAULT_DEM_TEST_BOUNDS: ChunkBounds = {
  minChunkX: 18,
  maxChunkX: 19,
  minChunkZ: -22,
  maxChunkZ: -21,
};

export const DEFAULT_DEM_PILOT_BOUNDS = DEFAULT_DEM_TEST_BOUNDS;

/**
 * Small controlled 2x2 dry verified-OSM slope pilot patch in Agdal
 * (x: -2950..-2750, z: 950..1150, Copernicus elevation 26.57..39.78 m),
 * clear of Central Plaza, water, bridges, and landmarks, containing
 * multi-segment verified secondary avenues and residential hillside junctions.
 */
export const DEFAULT_OSM_DEM_TEST_BOUNDS: ChunkBounds = {
  minChunkX: -29,
  maxChunkX: -28,
  minChunkZ: 10,
  maxChunkZ: 11,
};

export interface ChunkManagerOptions {
  /** Override URL for the Rabat test building GLB (useful in tests or custom builds). */
  buildingModelUrl?: string;
}

export const DEFAULT_RABAT_TEST_HOUSE_URL = '/assets/buildings/rabat_moroccan_house.glb';

/**
 * Safe placement for the single Blender-authored Moroccan house test building inside
 * Central Plaza chunk (0, 0), on the NW plaza deck quadrant clear of roads, sidewalks,
 * spawn, mission objectives, and existing obstacles.
 * Inspected main structure bounds: 8.0m (X) x 5.86m (Y parapet, 6.51m roof turret) x 6.0m (Z),
 * with front entrance facade facing +Z toward the central X-road and player spawn.
 */
export const RABAT_TEST_HOUSE_PLACEMENT = {
  chunkX: 0,
  chunkZ: 0,
  position: { x: -20, y: 0.1, z: -15 },
  colliderHalfExtents: { x: 4.05, y: 2.93, z: 3.15 },
} as const;

interface LoadedChunk {
  coord: ChunkCoord;
  meshes: Mesh[];
  materials: StandardMaterial[];
  bodies: RAPIER.RigidBody[];
  demHeights: Float32Array | null;
  extraDisposables: Array<() => void>;
  disposed?: boolean;
}

const PLAZA_PERIMETER_NEIGHBORS: ReadonlyArray<ChunkCoord> = [
  { x: 0, z: -1 },
  { x: -1, z: 0 },
  { x: 1, z: 0 },
  { x: -1, z: 1 },
  { x: 1, z: 1 },
  { x: 0, z: 2 },
];

/**
 * Manages 100m x 100m chunks inside a 130x130 (13,000m x 13,000m, 16,900 logical
 * chunks) Rabat open-world grid with a bounded 3x3 active streaming window,
 * per-chunk ground/water physics colliders, verified Hassan OSM roads and
 * landmarks, and deterministic outer district fallback.
 */
export class ChunkManager {
  public static readonly CHUNK_SIZE = CHUNK_SIZE_M;
  public static readonly STREAM_RADIUS = STREAM_RADIUS_M; // 3x3 active grid
  public static readonly WORLD_CHUNKS = WORLD_CHUNKS_M;
  public static readonly TOTAL_LOGICAL_CHUNKS = TOTAL_LOGICAL_CHUNKS_M;
  public static readonly WORLD_SIZE = WORLD_SIZE_M;
  public static readonly WORLD_HALF_SIZE = WORLD_HALF_SIZE_M;

  private readonly loadedChunks = new Map<string, LoadedChunk>();
  private readonly loadingQueue: ChunkCoord[] = [];
  private readonly unloadingQueue: ChunkCoord[] = [];
  private readonly queuedKeys = new Set<string>();

  private readonly scene: Scene;
  private readonly physics: PhysicsWorld;
  private readonly shadowGenerator: ShadowGenerator;
  private readonly roadGraph: RoadGraph;

  private lastChunkX: number | null = null;
  private lastChunkZ: number | null = null;

  public enableDemTerrain = false;
  public demTestBounds: ChunkBounds = { ...DEFAULT_DEM_TEST_BOUNDS };
  public enableOsmDemTerrain = false;
  public osmDemTestBounds: ChunkBounds = { ...DEFAULT_OSM_DEM_TEST_BOUNDS };
  private readonly demActiveChunks = new Set<string>();
  private readonly demChunkHeightsCache = new Map<string, Float32Array>();
  private lastDemFallbackReason: string | null = null;
  private lastOsmRoadFallbackReason: string | null = null;

  private readonly buildingModelUrl: string;
  private buildingContainer: AssetContainer | null = null;
  private buildingContainerPromise: Promise<AssetContainer | null> | null = null;
  private disposed = false;

  constructor(
    scene: Scene,
    physics: PhysicsWorld,
    shadowGenerator: ShadowGenerator,
    roadGraph: RoadGraph,
    options: ChunkManagerOptions = {},
  ) {
    this.scene = scene;
    this.physics = physics;
    this.shadowGenerator = shadowGenerator;
    this.roadGraph = roadGraph;
    this.buildingModelUrl = options.buildingModelUrl ?? DEFAULT_RABAT_TEST_HOUSE_URL;
  }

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

    // Immediately load the chunk directly under the player/vehicle so ground
    // heightfield physics and RoadGraph nodes are always available on arrival,
    // even across long-distance teleports or fast driving.
    const centerKey = `${centerChunkX},${centerChunkZ}`;
    if (isChunkInWorld(centerChunkX, centerChunkZ) && !this.loadedChunks.has(centerKey)) {
      const qIdx = this.loadingQueue.findIndex((c) => `${c.x},${c.z}` === centerKey);
      if (qIdx !== -1) {
        this.loadingQueue.splice(qIdx, 1);
      }
      this.queuedKeys.delete(centerKey);
      this.loadChunk(centerChunkX, centerChunkZ);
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

    for (let i = this.loadingQueue.length - 1; i >= 0; i--) {
      const coord = this.loadingQueue[i];
      const key = `${coord.x},${coord.z}`;
      if (!neededKeys.has(key)) {
        this.loadingQueue.splice(i, 1);
        this.queuedKeys.delete(key);
      }
    }

    for (let i = this.unloadingQueue.length - 1; i >= 0; i--) {
      const coord = this.unloadingQueue[i];
      if (neededKeys.has(`${coord.x},${coord.z}`)) {
        this.unloadingQueue.splice(i, 1);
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

    // Keep the loaded chunk count strictly bounded (<= 9) even after an
    // instant long-distance jump across chunks.
    while (this.loadedChunks.size > 9 && this.unloadingQueue.length > 0) {
      const coord = this.unloadingQueue.shift()!;
      const key = `${coord.x},${coord.z}`;
      const chunk = this.loadedChunks.get(key);
      if (chunk) {
        this.unloadChunk(key, chunk);
      }
    }
  }

  private processQueues(): void {
    let unloaded = 0;
    while (this.unloadingQueue.length > 0 && unloaded < 3) {
      const coord = this.unloadingQueue.shift()!;
      const key = `${coord.x},${coord.z}`;
      const chunk = this.loadedChunks.get(key);
      if (chunk) {
        this.unloadChunk(key, chunk);
      }
      unloaded++;
    }

    if (this.unloadingQueue.length > 0) {
      return;
    }

    let loaded = 0;
    while (this.loadingQueue.length > 0 && loaded < 3 && this.loadedChunks.size < 9) {
      const coord = this.loadingQueue.shift()!;
      const key = `${coord.x},${coord.z}`;
      this.queuedKeys.delete(key);
      if (!this.loadedChunks.has(key)) {
        this.loadChunk(coord.x, coord.z);
        loaded++;
      }
    }
  }

  private isInsideDemTestBounds(chunkX: number, chunkZ: number): boolean {
    return isChunkInBounds(chunkX, chunkZ, this.demTestBounds);
  }

  private isInsideOsmDemTestBounds(chunkX: number, chunkZ: number): boolean {
    return isChunkInBounds(chunkX, chunkZ, this.osmDemTestBounds);
  }

  private isChunkEligibleForDem(chunkX: number, chunkZ: number): boolean {
    if (!this.enableDemTerrain) {
      return false;
    }
    if (isCentralPlazaChunk(chunkX, chunkZ)) {
      return false;
    }
    if (getChunkWaterCoverage(chunkX, chunkZ) !== 'dry') {
      return false;
    }
    if (isVerifiedOsmRoadChunk(chunkX, chunkZ)) {
      return (
        this.enableOsmDemTerrain &&
        this.isInsideOsmDemTestBounds(chunkX, chunkZ) &&
        getOsmLandmarksForChunk(chunkX, chunkZ).length === 0 &&
        getOsmBuildingsForChunk(chunkX, chunkZ).length === 0
      );
    }
    return this.isInsideDemTestBounds(chunkX, chunkZ);
  }

  private getDeterministicDemChunkHeights(
    chunkX: number,
    chunkZ: number,
    activeChunkX?: number,
    activeChunkZ?: number,
    activeHeights?: Float32Array | null,
  ): Float32Array | null {
    if (
      activeChunkX !== undefined &&
      activeChunkZ !== undefined &&
      chunkX === activeChunkX &&
      chunkZ === activeChunkZ
    ) {
      return activeHeights ?? null;
    }
    if (!this.isChunkEligibleForDem(chunkX, chunkZ)) {
      return null;
    }
    const key = `${chunkX},${chunkZ}`;
    const loaded = this.loadedChunks.get(key);
    if (loaded) {
      return loaded.demHeights;
    }
    const cached = this.demChunkHeightsCache.get(key);
    if (cached) {
      return cached;
    }
    const sampled = sampleDemChunkHeightfield(chunkX, chunkZ, DEM_HEIGHTFIELD_CELLS);
    if (!sampled.valid) {
      return null;
    }
    this.demChunkHeightsCache.set(key, sampled.heights);
    return sampled.heights;
  }

  public isDemChunkActive(chunkX: number, chunkZ: number): boolean {
    return this.demActiveChunks.has(`${chunkX},${chunkZ}`);
  }

  /**
   * Samples exact ground surface Y at `(worldX, worldZ)` for any currently loaded
   * chunk (using the active Rapier heightfield triangulation in DEM chunks, and
   * the canonical terrain-height fallback elsewhere).
   */
  public sampleLoadedGroundY(worldX: number, worldZ: number): number {
    const chunkX = clampChunkCoord(
      Math.floor((worldX + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE),
    );
    const chunkZ = clampChunkCoord(
      Math.floor((worldZ + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE),
    );
    const loaded = this.loadedChunks.get(`${chunkX},${chunkZ}`);
    if (loaded?.demHeights) {
      return sampleChunkHeightfieldSurfaceY(
        loaded.demHeights,
        chunkX * ChunkManager.CHUNK_SIZE,
        chunkZ * ChunkManager.CHUNK_SIZE,
        ChunkManager.CHUNK_SIZE,
        DEM_HEIGHTFIELD_CELLS,
        worldX,
        worldZ,
      );
    }
    const useDem = this.isChunkEligibleForDem(chunkX, chunkZ);
    return queryTerrainHeight(worldX, worldZ, { useDem }).elevationY;
  }

  public getDemDiagnostics(): {
    enabled: boolean;
    testBounds: ChunkBounds;
    osmEnabled: boolean;
    osmTestBounds: ChunkBounds;
    activeChunks: string[];
    lastFallbackReason: string | null;
    lastOsmRoadFallbackReason: string | null;
    samplerStatus: DemSamplingStatus;
  } {
    return {
      enabled: this.enableDemTerrain,
      testBounds: { ...this.demTestBounds },
      osmEnabled: this.enableOsmDemTerrain,
      osmTestBounds: { ...this.osmDemTestBounds },
      activeChunks: Array.from(this.demActiveChunks),
      lastFallbackReason: this.lastDemFallbackReason,
      lastOsmRoadFallbackReason: this.lastOsmRoadFallbackReason,
      samplerStatus: getDemSamplingStatus(),
    };
  }

  private createDemTerrainMesh(
    chunkX: number,
    chunkZ: number,
    worldX: number,
    worldZ: number,
    chunkSize: number,
    cells: number,
    heights: Float32Array,
  ): Mesh {
    const vertsPerAxis = cells + 1;
    const half = chunkSize * 0.5;
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    for (let ix = 0; ix < vertsPerAxis; ix++) {
      const u = ix / cells;
      const vx = worldX - half + u * chunkSize;
      for (let iz = 0; iz < vertsPerAxis; iz++) {
        const v = iz / cells;
        const vz = worldZ - half + v * chunkSize;
        const vy = heights[ix * vertsPerAxis + iz];
        positions.push(vx, vy, vz);
        uvs.push(u, v);
      }
    }

    // Triangulate along (ix+1, iz)-(ix, iz+1) matching Rapier's heightfield diagonal,
    // wound so Babylon VertexData.ComputeNormals yields upward (+Y) front-face normals.
    for (let ix = 0; ix < cells; ix++) {
      for (let iz = 0; iz < cells; iz++) {
        const v00 = ix * vertsPerAxis + iz;
        const v01 = ix * vertsPerAxis + (iz + 1);
        const v10 = (ix + 1) * vertsPerAxis + iz;
        const v11 = (ix + 1) * vertsPerAxis + (iz + 1);
        indices.push(v00, v10, v01);
        indices.push(v10, v11, v01);
      }
    }

    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);

    const vertexData = new VertexData();
    vertexData.positions = positions;
    vertexData.indices = indices;
    vertexData.normals = normals;
    vertexData.uvs = uvs;

    const mesh = new Mesh(`demTerrain_${chunkX}_${chunkZ}`, this.scene);
    vertexData.applyToMesh(mesh);
    mesh.receiveShadows = true;
    return mesh;
  }

  private buildChunkTerrainAndWater(
    chunkX: number,
    chunkZ: number,
    worldX: number,
    worldZ: number,
    waterCoverage: ChunkWaterCoverage,
    meshes: Mesh[],
    materials: StandardMaterial[],
    bodies: RAPIER.RigidBody[],
  ): Float32Array | null {
    const chunkSize = ChunkManager.CHUNK_SIZE;
    const half = chunkSize * 0.5;

    let landMat: StandardMaterial | null = null;
    let waterMat: StandardMaterial | null = null;

    if (waterCoverage !== 'all-water') {
      landMat = new StandardMaterial(`landDeckMat_${chunkX}_${chunkZ}`, this.scene);
      landMat.diffuseColor = new Color3(0.2, 0.23, 0.27);
      landMat.specularColor = new Color3(0.06, 0.06, 0.06);
      materials.push(landMat);
    }

    if (waterCoverage !== 'dry') {
      waterMat = new StandardMaterial(`waterSurfaceMat_${chunkX}_${chunkZ}`, this.scene);
      waterMat.diffuseColor = new Color3(0.08, 0.29, 0.42);
      waterMat.specularColor = new Color3(0.35, 0.45, 0.55);
      waterMat.alpha = 0.92;
      materials.push(waterMat);
    }

    if (waterCoverage === 'dry') {
      const shouldTryDem = this.isChunkEligibleForDem(chunkX, chunkZ);

      if (shouldTryDem) {
        const demResult = sampleDemChunkHeightfield(chunkX, chunkZ, DEM_HEIGHTFIELD_CELLS);
        if (demResult.valid) {
          landMat!.diffuseColor = new Color3(0.34, 0.39, 0.29);

          const demMesh = this.createDemTerrainMesh(
            chunkX,
            chunkZ,
            worldX,
            worldZ,
            chunkSize,
            DEM_HEIGHTFIELD_CELLS,
            demResult.heights,
          );
          demMesh.material = landMat!;
          meshes.push(demMesh);

          bodies.push(
            this.physics.createStaticHeightfield(
              DEM_HEIGHTFIELD_CELLS,
              DEM_HEIGHTFIELD_CELLS,
              demResult.heights,
              { x: chunkSize, y: 1, z: chunkSize },
              { x: worldX, y: 0, z: worldZ },
              { friction: 0.85, restitution: 0.15 },
            ),
          );
          this.demActiveChunks.add(`${chunkX},${chunkZ}`);
          this.demChunkHeightsCache.set(`${chunkX},${chunkZ}`, demResult.heights);
          this.lastDemFallbackReason = null;
          return demResult.heights;
        }

        this.lastDemFallbackReason = demResult.reason;
      }

      const landDeck = MeshBuilder.CreateBox(
        `landDeck_${chunkX}_${chunkZ}`,
        { width: chunkSize, height: 0.4, depth: chunkSize },
        this.scene,
      );
      landDeck.position.set(worldX, -0.2, worldZ);
      landDeck.receiveShadows = true;
      landDeck.material = landMat!;
      meshes.push(landDeck);

      const flatHeights = new Float32Array(9);
      bodies.push(
        this.physics.createStaticHeightfield(
          2,
          2,
          flatHeights,
          { x: chunkSize, y: 1, z: chunkSize },
          { x: worldX, y: 0, z: worldZ },
          { friction: 0.85, restitution: 0.15 },
        ),
      );
      return null;
    }

    if (waterCoverage === 'all-water') {
      const waterMesh = MeshBuilder.CreateBox(
        `water_${chunkX}_${chunkZ}`,
        { width: chunkSize, height: 0.1, depth: chunkSize },
        this.scene,
      );
      waterMesh.position.set(worldX, WATER_SURFACE_Y, worldZ);
      waterMesh.material = waterMat!;
      meshes.push(waterMesh);

      const bedHeights = new Float32Array(9).fill(WATER_BED_Y);
      bodies.push(
        this.physics.createStaticHeightfield(
          2,
          2,
          bedHeights,
          { x: chunkSize, y: 1, z: chunkSize },
          { x: worldX, y: 0, z: worldZ },
          { friction: 0.9, restitution: 0.05 },
        ),
      );
      return null;
    }

    // Mixed shoreline / Bouregreg bank: subdivide visuals into 5x5 (20m) cells
    // and match a 5x5 Rapier heightfield (heights[ix * 6 + iz]).
    const cells = 5;
    const cellSize = chunkSize / cells;
    for (let cx = 0; cx < cells; cx++) {
      for (let cz = 0; cz < cells; cz++) {
        const cellX = worldX - half + (cx + 0.5) * cellSize;
        const cellZ = worldZ - half + (cz + 0.5) * cellSize;
        const submerged = isWaterAt(cellX, cellZ);
        if (submerged) {
          const wCell = MeshBuilder.CreateBox(
            `waterCell_${chunkX}_${chunkZ}_${cx}_${cz}`,
            { width: cellSize, height: 0.1, depth: cellSize },
            this.scene,
          );
          wCell.position.set(cellX, WATER_SURFACE_Y, cellZ);
          wCell.material = waterMat!;
          meshes.push(wCell);
        } else {
          const lCell = MeshBuilder.CreateBox(
            `landCell_${chunkX}_${chunkZ}_${cx}_${cz}`,
            { width: cellSize, height: 0.4, depth: cellSize },
            this.scene,
          );
          lCell.position.set(cellX, -0.2, cellZ);
          lCell.receiveShadows = true;
          lCell.material = landMat!;
          meshes.push(lCell);
        }
      }
    }

    const vertsPerAxis = cells + 1;
    const heights = new Float32Array(vertsPerAxis * vertsPerAxis);
    for (let ix = 0; ix < vertsPerAxis; ix++) {
      const vx = worldX - half + (ix / cells) * chunkSize;
      for (let iz = 0; iz < vertsPerAxis; iz++) {
        const vz = worldZ - half + (iz / cells) * chunkSize;
        heights[ix * vertsPerAxis + iz] = isWaterAt(vx, vz) ? WATER_BED_Y : 0;
      }
    }
    bodies.push(
      this.physics.createStaticHeightfield(
        cells,
        cells,
        heights,
        { x: chunkSize, y: 1, z: chunkSize },
        { x: worldX, y: 0, z: worldZ },
        { friction: 0.85, restitution: 0.12 },
      ),
    );
    return null;
  }

  private renderFlatVerifiedOsmSegment(
    edge: OsmRoadEdgeRecord,
    roadMat: StandardMaterial,
    markingMat: StandardMaterial,
    meshes: Mesh[],
    bodies: RAPIER.RigidBody[],
  ): void {
    const from = getOsmNodeById(edge.fromId);
    const to = getOsmNodeById(edge.toId);
    if (!from || !to) {
      return;
    }

    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) {
      return;
    }

    const midX = (from.x + to.x) * 0.5;
    const midZ = (from.z + to.z) * 0.5;
    const yaw = Math.atan2(dx, dz);
    const rot = Quaternion.RotationAxis(Vector3.Up(), yaw);
    const segLen = len + edge.width * 0.5;

    const roadMesh = MeshBuilder.CreateBox(
      `osmRoad_${edge.id}`,
      { width: edge.width, height: 0.14, depth: segLen },
      this.scene,
    );
    roadMesh.position.set(midX, 0.05, midZ);
    roadMesh.rotationQuaternion = rot;
    roadMesh.receiveShadows = true;
    roadMesh.material = roadMat;
    meshes.push(roadMesh);

    bodies.push(
      this.physics.createStaticBox(
        { x: edge.width * 0.5, y: 0.075, z: segLen * 0.5 },
        { x: midX, y: -0.075, z: midZ },
        {
          friction: 0.8,
          restitution: 0.1,
          rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
        },
      ),
    );

    if (
      edge.roadClass === 'trunk' ||
      edge.roadClass === 'primary' ||
      edge.roadClass === 'secondary'
    ) {
      const markMesh = MeshBuilder.CreateBox(
        `osmMark_${edge.id}`,
        { width: 0.28, height: 0.16, depth: Math.max(0.8, len * 0.82) },
        this.scene,
      );
      markMesh.position.set(midX, 0.06, midZ);
      markMesh.rotationQuaternion = rot.clone();
      markMesh.material = markingMat;
      meshes.push(markMesh);
    }
  }

  private createConformingOsmRoadMeshAndCollider(
    edge: OsmRoadEdgeRecord,
    profile: ConformingRoadSurfaceProfile,
    surfaceOffsetY: number,
    roadMat: StandardMaterial,
    meshes: Mesh[],
    bodies: RAPIER.RigidBody[],
  ): void {
    const stations = profile.stations;
    const skirtDepth = 0.24;
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const physicsVerts: number[] = [];
    const physicsIndices: number[] = [];

    for (let i = 0; i < stations.length; i++) {
      const st = stations[i];
      const ly = st.leftY + surfaceOffsetY;
      const cy = st.centerY + surfaceOffsetY;
      const ry = st.rightY + surfaceOffsetY;

      positions.push(st.leftX, ly, st.leftZ);
      uvs.push(0, st.u);
      positions.push(st.centerX, cy, st.centerZ);
      uvs.push(0.5, st.u);
      positions.push(st.rightX, ry, st.rightZ);
      uvs.push(1, st.u);

      physicsVerts.push(st.leftX, ly, st.leftZ);
      physicsVerts.push(st.centerX, cy, st.centerZ);
      physicsVerts.push(st.rightX, ry, st.rightZ);
    }

    for (let i = 0; i < stations.length - 1; i++) {
      const row0 = i * 3;
      const row1 = (i + 1) * 3;
      // Left lane (L -> C) and right lane (C -> R) wound upward (+Y)
      const tris: ReadonlyArray<readonly [number, number, number]> = [
        [row0, row1, row0 + 1],
        [row1, row1 + 1, row0 + 1],
        [row0 + 1, row1 + 1, row0 + 2],
        [row1 + 1, row1 + 2, row0 + 2],
      ];
      for (const [a, b, c] of tris) {
        indices.push(a, b, c);
        physicsIndices.push(a, b, c);
      }
    }

    // Side skirts along left edge (col 0) and right edge (col 2) using duplicate vertices
    // so top road normals stay cleanly upward.
    for (const edgeCol of [0, 2] as const) {
      const skirtBase = positions.length / 3;
      for (let i = 0; i < stations.length; i++) {
        const topIdx = (i * 3 + edgeCol) * 3;
        const ex = positions[topIdx];
        const ey = positions[topIdx + 1];
        const ez = positions[topIdx + 2];
        positions.push(ex, ey, ez);
        uvs.push(0, 0);
        positions.push(ex, ey - skirtDepth, ez);
        uvs.push(0, 1);
      }
      for (let i = 0; i < stations.length - 1; i++) {
        const a = skirtBase + i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        if (edgeCol === 0) {
          indices.push(a, b, c, b, d, c);
        } else {
          indices.push(a, c, b, b, c, d);
        }
      }
    }

    // Front & back end-cap skirts so road start/end edges never appear paper-thin
    for (const endStationIdx of [0, stations.length - 1]) {
      const capBase = positions.length / 3;
      for (const col of [0, 1, 2]) {
        const topIdx = (endStationIdx * 3 + col) * 3;
        const ex = positions[topIdx];
        const ey = positions[topIdx + 1];
        const ez = positions[topIdx + 2];
        positions.push(ex, ey, ez);
        uvs.push(col * 0.5, 0);
        positions.push(ex, ey - skirtDepth, ez);
        uvs.push(col * 0.5, 1);
      }
      for (let col = 0; col < 2; col++) {
        const a = capBase + col * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        if (endStationIdx === 0) {
          indices.push(a, c, b, b, c, d);
        } else {
          indices.push(a, b, c, b, d, c);
        }
      }
    }

    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);

    const vertexData = new VertexData();
    vertexData.positions = positions;
    vertexData.indices = indices;
    vertexData.normals = normals;
    vertexData.uvs = uvs;

    const roadMesh = new Mesh(`osmRoad_${edge.id}`, this.scene);
    vertexData.applyToMesh(roadMesh);
    roadMesh.receiveShadows = true;
    roadMesh.material = roadMat;
    meshes.push(roadMesh);

    bodies.push(
      this.physics.createStaticTrimesh(
        new Float32Array(physicsVerts),
        new Uint32Array(physicsIndices),
        { x: 0, y: 0, z: 0 },
        { friction: 0.85, restitution: 0.1 },
      ),
    );
  }

  private createConformingOsmMarkingMesh(
    edge: OsmRoadEdgeRecord,
    fromX: number,
    fromZ: number,
    toX: number,
    toZ: number,
    markOffsetY: number,
    resolveSurfaceY: (wx: number, wz: number) => number | null,
    markingMat: StandardMaterial,
    meshes: Mesh[],
  ): void {
    const dx = toX - fromX;
    const dz = toZ - fromZ;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) {
      return;
    }
    const dirX = dx / len;
    const dirZ = dz / len;
    const markLen = Math.max(0.8, len * 0.82);
    const startS = Math.max(0, (len - markLen) * 0.5);
    const endS = Math.min(len, startS + markLen);
    const mFromX = fromX + dirX * startS;
    const mFromZ = fromZ + dirZ * startS;
    const mToX = fromX + dirX * endS;
    const mToZ = fromZ + dirZ * endS;

    const markProfile = sampleConformingRoadProfile(mFromX, mFromZ, mToX, mToZ, 0.28, {
      stepMeters: 2.0,
      capExtensionMeters: 0,
      resolveSurfaceY,
    });
    if (!markProfile.valid) {
      return;
    }

    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    for (let i = 0; i < markProfile.stations.length; i++) {
      const st = markProfile.stations[i];
      positions.push(st.leftX, st.leftY + markOffsetY, st.leftZ);
      uvs.push(0, st.u);
      positions.push(st.rightX, st.rightY + markOffsetY, st.rightZ);
      uvs.push(1, st.u);
    }

    for (let i = 0; i < markProfile.stations.length - 1; i++) {
      const row0 = i * 2;
      const row1 = row0 + 2;
      indices.push(row0, row1, row0 + 1);
      indices.push(row1, row1 + 1, row0 + 1);
    }

    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);

    const vertexData = new VertexData();
    vertexData.positions = positions;
    vertexData.indices = indices;
    vertexData.normals = normals;
    vertexData.uvs = uvs;

    const markMesh = new Mesh(`osmMark_${edge.id}`, this.scene);
    vertexData.applyToMesh(markMesh);
    markMesh.material = markingMat;
    meshes.push(markMesh);
  }

  private renderVerifiedOsmSegment(
    edge: OsmRoadEdgeRecord,
    chunkX: number,
    chunkZ: number,
    demHeights: Float32Array | null,
    roadMat: StandardMaterial,
    markingMat: StandardMaterial,
    meshes: Mesh[],
    bodies: RAPIER.RigidBody[],
  ): void {
    const from = getOsmNodeById(edge.fromId);
    const to = getOsmNodeById(edge.toId);
    if (!from || !to) {
      return;
    }

    if (!demHeights) {
      this.renderFlatVerifiedOsmSegment(edge, roadMat, markingMat, meshes, bodies);
      return;
    }

    const resolveSurfaceY = (wx: number, wz: number): number | null => {
      const cx = clampChunkCoord(
        Math.floor((wx + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE),
      );
      const cz = clampChunkCoord(
        Math.floor((wz + ChunkManager.CHUNK_SIZE * 0.5) / ChunkManager.CHUNK_SIZE),
      );
      const heights = this.getDeterministicDemChunkHeights(cx, cz, chunkX, chunkZ, demHeights);
      if (!heights) {
        return null;
      }
      return sampleChunkHeightfieldSurfaceY(
        heights,
        cx * ChunkManager.CHUNK_SIZE,
        cz * ChunkManager.CHUNK_SIZE,
        ChunkManager.CHUNK_SIZE,
        DEM_HEIGHTFIELD_CELLS,
        wx,
        wz,
      );
    };

    const profile = sampleConformingRoadProfile(
      from.x,
      from.z,
      to.x,
      to.z,
      edge.width,
      {
        stepMeters: 2.0,
        capExtensionMeters: edge.width * 0.25,
        resolveSurfaceY,
      },
    );

    if (!profile.valid) {
      this.lastOsmRoadFallbackReason = profile.reason;
      this.renderFlatVerifiedOsmSegment(edge, roadMat, markingMat, meshes, bodies);
      return;
    }

    const isMajorRoad =
      edge.roadClass === 'trunk' ||
      edge.roadClass === 'primary' ||
      edge.roadClass === 'secondary';
    const roadSurfaceOffsetY = isMajorRoad ? 0.095 : 0.082;

    this.createConformingOsmRoadMeshAndCollider(
      edge,
      profile,
      roadSurfaceOffsetY,
      roadMat,
      meshes,
      bodies,
    );

    if (isMajorRoad) {
      this.createConformingOsmMarkingMesh(
        edge,
        from.x,
        from.z,
        to.x,
        to.z,
        roadSurfaceOffsetY + 0.016,
        resolveSurfaceY,
        markingMat,
        meshes,
      );
    }
  }

  private renderVerifiedLandmark(
    lm: OsmBuildingRecord,
    sandstoneMat: StandardMaterial,
    marbleMat: StandardMaterial,
    roofMat: StandardMaterial,
    glassMat: StandardMaterial,
    stationMat: StandardMaterial,
    meshes: Mesh[],
    bodies: RAPIER.RigidBody[],
  ): void {
    const fitted =
      fitOsmBoxClearOfRoads(lm.chunkX, lm.chunkZ, lm.x, lm.z, lm.width, lm.depth, 0.8, 8.0, false) ??
      lm;
    const lmX = fitted.x;
    const lmZ = fitted.z;
    const lmWidth = fitted.width;
    const lmDepth = fitted.depth;

    let baseMat: StandardMaterial = sandstoneMat;
    if (lm.kind === 'mausoleum' || lm.kind === 'mosque-soukaina') {
      baseMat = marbleMat;
    } else if (lm.kind === 'commercial-hq') {
      baseMat = glassMat;
    } else if (lm.kind === 'gare-agdal') {
      baseMat = stationMat;
    }

    const baseMesh = MeshBuilder.CreateBox(
      `osmLandmark_${lm.osmWayId}`,
      { width: lmWidth, height: lm.height, depth: lmDepth },
      this.scene,
    );
    baseMesh.position.set(lmX, lm.height * 0.5, lmZ);
    baseMesh.receiveShadows = true;
    baseMesh.material = baseMat;
    this.shadowGenerator.addShadowCaster(baseMesh);
    meshes.push(baseMesh);

    bodies.push(
      this.physics.createStaticBox(
        { x: lmWidth * 0.5, y: lm.height * 0.5, z: lmDepth * 0.5 },
        { x: lmX, y: lm.height * 0.5, z: lmZ },
        { friction: 0.8, restitution: 0.05 },
      ),
    );

    if (lm.kind === 'hassan-tower') {
      const lantern = MeshBuilder.CreateBox(
        `osmLandmarkLantern_${lm.osmWayId}`,
        { width: lmWidth * 0.55, height: 7.5, depth: lmDepth * 0.55 },
        this.scene,
      );
      lantern.position.set(lmX, lm.height + 3.75, lmZ);
      lantern.material = sandstoneMat;
      this.shadowGenerator.addShadowCaster(lantern);
      meshes.push(lantern);
    } else if (lm.kind === 'mausoleum') {
      const cap = MeshBuilder.CreateCylinder(
        `osmLandmarkCap_${lm.osmWayId}`,
        {
          diameterTop: 0,
          diameterBottom: Math.min(lmWidth, lmDepth) * 0.9,
          height: 6.5,
          tessellation: 4,
        },
        this.scene,
      );
      cap.position.set(lmX, lm.height + 3.25, lmZ);
      cap.rotation.y = Math.PI * 0.25;
      cap.material = roofMat;
      this.shadowGenerator.addShadowCaster(cap);
      meshes.push(cap);
    } else if (lm.kind === 'bab-rouah') {
      // Monumental Almohad gate: flanking bastions and upper parapet
      const bastionW = Math.max(3.5, lmWidth * 0.28);
      const bastionH = lm.height + 3.0;
      const bastionD = lmDepth;
      for (const side of [-1, 1]) {
        const bastionX = lmX + side * (lmWidth * 0.5 - bastionW * 0.5);
        const bastion = MeshBuilder.CreateBox(
          `osmLandmarkBastion_${lm.osmWayId}_${side}`,
          { width: bastionW, height: bastionH, depth: bastionD },
          this.scene,
        );
        bastion.position.set(bastionX, bastionH * 0.5, lmZ);
        bastion.material = sandstoneMat;
        this.shadowGenerator.addShadowCaster(bastion);
        meshes.push(bastion);

        bodies.push(
          this.physics.createStaticBox(
            { x: bastionW * 0.5, y: bastionH * 0.5, z: bastionD * 0.5 },
            { x: bastionX, y: bastionH * 0.5, z: lmZ },
            { friction: 0.8, restitution: 0.05 },
          ),
        );
      }
      const parapet = MeshBuilder.CreateBox(
        `osmLandmarkParapet_${lm.osmWayId}`,
        { width: lmWidth * 0.7, height: 1.8, depth: lmDepth * 0.9 },
        this.scene,
      );
      parapet.position.set(lmX, lm.height + 0.9, lmZ);
      parapet.material = sandstoneMat;
      this.shadowGenerator.addShadowCaster(parapet);
      meshes.push(parapet);
    } else if (lm.kind === 'gare-agdal') {
      // Modern high-speed rail terminal: expansive canopy roof and glass facade
      const canopy = MeshBuilder.CreateBox(
        `osmLandmarkCanopy_${lm.osmWayId}`,
        { width: lmWidth * 1.04, height: 1.6, depth: lmDepth * 1.02 },
        this.scene,
      );
      canopy.position.set(lmX, lm.height + 0.8, lmZ);
      canopy.material = stationMat;
      this.shadowGenerator.addShadowCaster(canopy);
      meshes.push(canopy);

      const glassW = lmWidth * 0.85;
      const glassH = lm.height * 0.65;
      const glassD = 0.6;
      const glassZ = lmZ + lmDepth * 0.5 + 0.2;
      const glassFacade = MeshBuilder.CreateBox(
        `osmLandmarkGlass_${lm.osmWayId}`,
        { width: glassW, height: glassH, depth: glassD },
        this.scene,
      );
      glassFacade.position.set(lmX, lm.height * 0.45, glassZ);
      glassFacade.material = glassMat;
      this.shadowGenerator.addShadowCaster(glassFacade);
      meshes.push(glassFacade);

      bodies.push(
        this.physics.createStaticBox(
          { x: glassW * 0.5, y: glassH * 0.5, z: glassD * 0.5 },
          { x: lmX, y: lm.height * 0.45, z: glassZ },
          { friction: 0.8, restitution: 0.05 },
        ),
      );
    } else if (lm.kind === 'mosque-soukaina') {
      // Grand Hay Riad Mosque: green roof cap on prayer hall plus square minaret tower
      const roof = MeshBuilder.CreateCylinder(
        `osmLandmarkRoof_${lm.osmWayId}`,
        {
          diameterTop: 0,
          diameterBottom: Math.min(lmWidth, lmDepth) * 0.7,
          height: 6.0,
          tessellation: 4,
        },
        this.scene,
      );
      roof.position.set(lmX, lm.height + 3.0, lmZ);
      roof.rotation.y = Math.PI * 0.25;
      roof.material = roofMat;
      this.shadowGenerator.addShadowCaster(roof);
      meshes.push(roof);

      const minaretW = 5.2;
      const minaretH = 32.0;
      const minaretX = lmX + lmWidth * 0.4;
      const minaretZ = lmZ + lmDepth * 0.4;
      const minaret = MeshBuilder.CreateBox(
        `osmLandmarkMinaret_${lm.osmWayId}`,
        { width: minaretW, height: minaretH, depth: minaretW },
        this.scene,
      );
      minaret.position.set(minaretX, minaretH * 0.5, minaretZ);
      minaret.material = marbleMat;
      this.shadowGenerator.addShadowCaster(minaret);
      meshes.push(minaret);

      bodies.push(
        this.physics.createStaticBox(
          { x: minaretW * 0.5, y: minaretH * 0.5, z: minaretW * 0.5 },
          { x: minaretX, y: minaretH * 0.5, z: minaretZ },
          { friction: 0.8, restitution: 0.05 },
        ),
      );

      const minaretCap = MeshBuilder.CreateCylinder(
        `osmLandmarkMinaretCap_${lm.osmWayId}`,
        { diameterTop: 0, diameterBottom: minaretW * 1.1, height: 4.5, tessellation: 4 },
        this.scene,
      );
      minaretCap.position.set(minaretX, minaretH + 2.25, minaretZ);
      minaretCap.rotation.y = Math.PI * 0.25;
      minaretCap.material = roofMat;
      this.shadowGenerator.addShadowCaster(minaretCap);
      meshes.push(minaretCap);
    } else if (lm.kind === 'commercial-hq') {
      // Modern corporate tower setback
      const setbackW = lmWidth * 0.65;
      const setbackD = lmDepth * 0.65;
      const setbackH = 12.0;
      const setback = MeshBuilder.CreateBox(
        `osmLandmarkTower_${lm.osmWayId}`,
        { width: setbackW, height: setbackH, depth: setbackD },
        this.scene,
      );
      setback.position.set(lmX, lm.height + setbackH * 0.5, lmZ);
      setback.material = glassMat;
      this.shadowGenerator.addShadowCaster(setback);
      meshes.push(setback);

      bodies.push(
        this.physics.createStaticBox(
          { x: setbackW * 0.5, y: setbackH * 0.5, z: setbackD * 0.5 },
          { x: lmX, y: lm.height + setbackH * 0.5, z: lmZ },
          { friction: 0.8, restitution: 0.05 },
        ),
      );
    }
  }

  private ensurePlazaPerimeterRing(): void {
    const plazaNodes: Array<{ id: string; x: number; z: number; chunkX: number; chunkZ: number }> = [
      { id: 'plaza_gate_W', x: -46, z: 0, chunkX: 0, chunkZ: 0 },
      { id: 'plaza_gate_NW', x: -46, z: -46, chunkX: 0, chunkZ: 0 },
      { id: 'plaza_gate_N', x: 0, z: -46, chunkX: 0, chunkZ: 0 },
      { id: 'plaza_gate_NE', x: 46, z: -46, chunkX: 0, chunkZ: 0 },
      { id: 'plaza_gate_E', x: 46, z: 0, chunkX: 0, chunkZ: 0 },
      { id: 'plaza_gate_SW', x: -46, z: 100, chunkX: 0, chunkZ: 1 },
      { id: 'plaza_gate_SE', x: 46, z: 100, chunkX: 0, chunkZ: 1 },
    ];
    for (const n of plazaNodes) {
      if (this.loadedChunks.has(`${n.chunkX},${n.chunkZ}`) || this.roadGraph.getNode(`node_${n.chunkX}_${n.chunkZ}_center`)) {
        this.roadGraph.addAuxiliaryNode({
          id: n.id,
          x: n.x,
          z: n.z,
          chunkX: n.chunkX,
          chunkZ: n.chunkZ,
          provenance: 'procedural',
        });
      }
    }

    const ringLinks: Array<[string, string, number, number]> = [
      ['plaza_gate_W', 'plaza_gate_NW', 0, 0],
      ['plaza_gate_NW', 'plaza_gate_N', 0, 0],
      ['plaza_gate_N', 'plaza_gate_NE', 0, 0],
      ['plaza_gate_NE', 'plaza_gate_E', 0, 0],
      ['plaza_gate_W', 'plaza_gate_SW', 0, 1],
      ['plaza_gate_SW', 'node_0_1_center', 0, 1],
      ['node_0_1_center', 'plaza_gate_SE', 0, 1],
      ['plaza_gate_SE', 'plaza_gate_E', 0, 1],
    ];
    for (const [aId, bId, cx, cz] of ringLinks) {
      const a = this.roadGraph.getNode(aId);
      const b = this.roadGraph.getNode(bId);
      if (!a || !b) continue;
      this.roadGraph.addEdgeIfConnected(cx, cz, {
        id: [aId, bId].sort().join('_'),
        fromId: aId,
        toId: bId,
        length: Number(Math.hypot(b.x - a.x, b.z - a.z).toFixed(2)),
        speedLimit: 13.9,
        width: 12,
        roadClass: 'secondary',
        oneway: false,
        name: 'Central Plaza Perimeter',
        provenance: 'procedural',
      });
    }
  }

  private connectPlazaBridgeEdge(targetChunkX: number, targetChunkZ: number): void {
    const bridge = getPlazaGatewayBridgeInfo(targetChunkX, targetChunkZ);
    if (!bridge) {
      return;
    }
    this.ensurePlazaPerimeterRing();
    const edge: RoadEdge = {
      id: [bridge.gateNodeId, bridge.osmNode.id].sort().join('_'),
      fromId: bridge.gateNodeId,
      toId: bridge.osmNode.id,
      length: bridge.length,
      speedLimit: 13.9,
      width: 12,
      roadClass: 'secondary',
      oneway: false,
      name: 'Central Plaza Connector',
      provenance: 'osm-verified',
    };
    this.roadGraph.addEdgeIfConnected(targetChunkX, targetChunkZ, edge);
  }

  private createProceduralCross(
    chunkX: number,
    chunkZ: number,
    worldX: number,
    worldZ: number,
    waterCoverage: ChunkWaterCoverage,
    roadMat: StandardMaterial,
    sidewalkMat: StandardMaterial,
    markingMat: StandardMaterial,
    meshes: Mesh[],
    bodies: RAPIER.RigidBody[],
  ): boolean {
    if (waterCoverage === 'mixed' && isWaterAt(worldX, worldZ)) {
      return false;
    }

    const halfSize = ChunkManager.CHUNK_SIZE * 0.5;
    const roadWidth = 14;
    const sidewalkWidth = 2.5;
    const actualRoadWidth = 2 * halfSize;
    const actualRoadDepth = roadWidth;

    const addRoadStrip = (
      suffix: string,
      w: number,
      h: number,
      d: number,
      posX: number,
      posY: number,
      posZ: number,
      withBody = true,
    ) => {
      const m = MeshBuilder.CreateBox(
        `${suffix}_${chunkX}_${chunkZ}`,
        { width: w, height: h, depth: d },
        this.scene,
      );
      m.position.set(posX, posY, posZ);
      m.receiveShadows = true;
      m.material = roadMat;
      meshes.push(m);
      if (withBody) {
        bodies.push(
          this.physics.createStaticBox(
            { x: w * 0.5, y: 0.075, z: d * 0.5 },
            { x: posX, y: -0.075, z: posZ },
            { friction: 0.8, restitution: 0.1 },
          ),
        );
      }
    };

    if (waterCoverage === 'dry') {
      addRoadStrip('roadX', actualRoadWidth, 0.15, roadWidth, worldX, 0.05, worldZ);
      addRoadStrip('roadZ', roadWidth, 0.16, actualRoadWidth, worldX, 0.055, worldZ);

      const markingX = MeshBuilder.CreateBox(
        `markingX_${chunkX}_${chunkZ}`,
        { width: Math.min(actualRoadWidth, 20), height: 0.17, depth: 0.35 },
        this.scene,
      );
      markingX.position.set(worldX, 0.06, worldZ);
      markingX.material = markingMat;
      meshes.push(markingX);

      const markingZ = MeshBuilder.CreateBox(
        `markingZ_${chunkX}_${chunkZ}`,
        { width: 0.35, height: 0.17, depth: Math.min(actualRoadWidth, 20) },
        this.scene,
      );
      markingZ.position.set(worldX, 0.06, worldZ);
      markingZ.material = markingMat;
      meshes.push(markingZ);

      for (const side of [-1, 1]) {
        const sidewalkX = MeshBuilder.CreateBox(
          `sidewalkX_${chunkX}_${chunkZ}_${side}`,
          { width: actualRoadWidth, height: 0.22, depth: sidewalkWidth },
          this.scene,
        );
        sidewalkX.position.set(
          worldX,
          0.08,
          worldZ + side * (roadWidth * 0.5 + sidewalkWidth * 0.5),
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
          worldX + side * (roadWidth * 0.5 + sidewalkWidth * 0.5),
          0.08,
          worldZ,
        );
        sidewalkZ.receiveShadows = true;
        sidewalkZ.material = sidewalkMat;
        meshes.push(sidewalkZ);
      }
    } else {
      // Mixed shoreline/riverbank procedural chunk: render only dry half-arms.
      for (const dir of [-1, 1]) {
        const midX = worldX + dir * 25;
        if (!isWaterAt(midX, worldZ) && !isWaterAt(worldX + dir * 45, worldZ)) {
          addRoadStrip(
            `roadX_${dir > 0 ? 'E' : 'W'}`,
            halfSize,
            0.15,
            actualRoadDepth,
            midX,
            0.05,
            worldZ,
          );
        }
        const midZ = worldZ + dir * 25;
        if (!isWaterAt(worldX, midZ) && !isWaterAt(worldX, worldZ + dir * 45)) {
          addRoadStrip(
            `roadZ_${dir > 0 ? 'S' : 'N'}`,
            actualRoadDepth,
            0.16,
            halfSize,
            worldX,
            0.055,
            midZ,
          );
        }
      }
    }

    this.roadGraph.addChunkRoads(chunkX, chunkZ, worldX, worldZ);
    return true;
  }

  /**
   * Builds a terrain-conforming road, marking, or sidewalk ribbon whose top surface
   * follows the chunk's `DEM_HEIGHTFIELD_CELLS x DEM_HEIGHTFIELD_CELLS` heightfield
   * triangulation and adds downward edge skirts so slopes never reveal gaps.
   */
  private createConformingStripMesh(
    name: string,
    axis: 'x' | 'z',
    worldX: number,
    worldZ: number,
    transverseCenter: number,
    widthAcross: number,
    ranges: ReadonlyArray<readonly [number, number]>,
    surfaceOffsetY: number,
    skirtDepth: number,
    heights: Float32Array,
    material: StandardMaterial,
    receiveShadows: boolean,
  ): Mesh {
    const chunkSize = ChunkManager.CHUNK_SIZE;
    const cells = DEM_HEIGHTFIELD_CELLS;
    const step = chunkSize / cells;
    const halfWidth = widthAcross * 0.5;

    const positions: number[] = [];
    const indices: number[] = [];
    const uvs: number[] = [];

    const sampleY = (wx: number, wz: number): number =>
      sampleChunkHeightfieldSurfaceY(
        heights,
        worldX,
        worldZ,
        chunkSize,
        cells,
        wx,
        wz,
      ) + surfaceOffsetY;

    for (const [rangeMin, rangeMax] of ranges) {
      // Split at every heightfield grid station inside [rangeMin, rangeMax] so the
      // strip matches terrain creases cleanly with zero dip or float.
      const stations: number[] = [rangeMin];
      for (let i = 0; i <= cells; i++) {
        const gridCoord = -chunkSize * 0.5 + i * step;
        if (gridCoord > rangeMin + 1e-4 && gridCoord < rangeMax - 1e-4) {
          stations.push(gridCoord);
        }
      }
      stations.push(rangeMax);

      const topStartVert = positions.length / 3;
      for (let si = 0; si < stations.length; si++) {
        const s = stations[si];
        const u = (s - rangeMin) / Math.max(1e-4, rangeMax - rangeMin);
        if (axis === 'x') {
          const x = worldX + s;
          const z0 = transverseCenter - halfWidth;
          const z1 = transverseCenter + halfWidth;
          positions.push(x, sampleY(x, z0), z0);
          uvs.push(u, 0);
          positions.push(x, sampleY(x, z1), z1);
          uvs.push(u, 1);
        } else {
          const z = worldZ + s;
          const x0 = transverseCenter - halfWidth;
          const x1 = transverseCenter + halfWidth;
          positions.push(x0, sampleY(x0, z), z);
          uvs.push(0, u);
          positions.push(x1, sampleY(x1, z), z);
          uvs.push(1, u);
        }
      }

      for (let si = 0; si < stations.length - 1; si++) {
        const v00 = topStartVert + si * 2;
        const v01 = v00 + 1;
        const v10 = v00 + 2;
        const v11 = v00 + 3;
        if (axis === 'x') {
          indices.push(v00, v10, v01);
          indices.push(v10, v11, v01);
        } else {
          // Along Z, vertex pair (x0, x1) already runs West -> East (+X) per row
          indices.push(v00, v01, v10);
          indices.push(v01, v11, v10);
        }
      }

      if (skirtDepth > 0) {
        // Side skirts along both outer longitudinal edges (separate vertices keep top normals +Y)
        for (const edgeIdx of [0, 1] as const) {
          const skirtBase = positions.length / 3;
          for (let si = 0; si < stations.length; si++) {
            const topVertIdx = (topStartVert + si * 2 + edgeIdx) * 3;
            const ex = positions[topVertIdx];
            const ey = positions[topVertIdx + 1];
            const ez = positions[topVertIdx + 2];
            positions.push(ex, ey, ez);
            uvs.push(0, 0);
            positions.push(ex, ey - skirtDepth, ez);
            uvs.push(0, 1);
          }
          for (let si = 0; si < stations.length - 1; si++) {
            const a = skirtBase + si * 2;
            const b = a + 1;
            const c = a + 2;
            const d = a + 3;
            const outwardFlip = (axis === 'x') === (edgeIdx === 0);
            if (outwardFlip) {
              indices.push(a, b, c, b, d, c);
            } else {
              indices.push(a, c, b, b, c, d);
            }
          }
        }
      }
    }

    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);

    const vertexData = new VertexData();
    vertexData.positions = positions;
    vertexData.indices = indices;
    vertexData.normals = normals;
    vertexData.uvs = uvs;

    const mesh = new Mesh(name, this.scene);
    vertexData.applyToMesh(mesh);
    mesh.receiveShadows = receiveShadows;
    mesh.material = material;
    return mesh;
  }

  private createDemProceduralCross(
    chunkX: number,
    chunkZ: number,
    worldX: number,
    worldZ: number,
    heights: Float32Array,
    roadMat: StandardMaterial,
    sidewalkMat: StandardMaterial,
    markingMat: StandardMaterial,
    meshes: Mesh[],
  ): void {
    const halfSize = ChunkManager.CHUNK_SIZE * 0.5;
    const roadWidth = 14;
    const sidewalkWidth = 2.5;
    const halfRoad = roadWidth * 0.5;

    // Road asphalt conforms cleanly across the 8x8 Rapier heightfield surface;
    // the Rapier terrain heightfield itself provides continuous slope collision.
    meshes.push(
      this.createConformingStripMesh(
        `roadX_${chunkX}_${chunkZ}`,
        'x',
        worldX,
        worldZ,
        worldZ,
        roadWidth,
        [[-halfSize, halfSize]],
        0.045,
        0.18,
        heights,
        roadMat,
        true,
      ),
      this.createConformingStripMesh(
        `roadZ_${chunkX}_${chunkZ}`,
        'z',
        worldX,
        worldZ,
        worldX,
        roadWidth,
        [[-halfSize, halfSize]],
        0.052,
        0.18,
        heights,
        roadMat,
        true,
      ),
      this.createConformingStripMesh(
        `markingX_${chunkX}_${chunkZ}`,
        'x',
        worldX,
        worldZ,
        worldZ,
        0.35,
        [[-10, 10]],
        0.068,
        0,
        heights,
        markingMat,
        false,
      ),
      this.createConformingStripMesh(
        `markingZ_${chunkX}_${chunkZ}`,
        'z',
        worldX,
        worldZ,
        worldX,
        0.35,
        [[-10, 10]],
        0.068,
        0,
        heights,
        markingMat,
        false,
      ),
    );

    const sidewalkOffset = halfRoad + sidewalkWidth * 0.5;
    for (const side of [-1, 1] as const) {
      meshes.push(
        this.createConformingStripMesh(
          `sidewalkX_${chunkX}_${chunkZ}_${side}`,
          'x',
          worldX,
          worldZ,
          worldZ + side * sidewalkOffset,
          sidewalkWidth,
          [
            [-halfSize, -halfRoad],
            [halfRoad, halfSize],
          ],
          0.11,
          0.2,
          heights,
          sidewalkMat,
          true,
        ),
        this.createConformingStripMesh(
          `sidewalkZ_${chunkX}_${chunkZ}_${side}`,
          'z',
          worldX,
          worldZ,
          worldX + side * sidewalkOffset,
          sidewalkWidth,
          [
            [-halfSize, -halfRoad],
            [halfRoad, halfSize],
          ],
          0.11,
          0.2,
          heights,
          sidewalkMat,
          true,
        ),
      );
    }

    this.roadGraph.addChunkRoads(chunkX, chunkZ, worldX, worldZ);
  }

  private loadChunk(chunkX: number, chunkZ: number): void {
    const meshes: Mesh[] = [];
    const materials: StandardMaterial[] = [];
    const bodies: RAPIER.RigidBody[] = [];
    const worldX = chunkX * ChunkManager.CHUNK_SIZE;
    const worldZ = chunkZ * ChunkManager.CHUNK_SIZE;
    const district = getDistrictForChunk(chunkX, chunkZ);
    const waterCoverage = getChunkWaterCoverage(chunkX, chunkZ);

    // 1. Always build per-chunk ground/water surface meshes & heightfield collider
    const demHeights = this.buildChunkTerrainAndWater(
      chunkX,
      chunkZ,
      worldX,
      worldZ,
      waterCoverage,
      meshes,
      materials,
      bodies,
    );

    if (waterCoverage === 'all-water') {
      this.loadedChunks.set(`${chunkX},${chunkZ}`, {
        coord: { x: chunkX, z: chunkZ },
        meshes,
        materials,
        bodies,
        demHeights,
        extraDisposables: [],
      });
      return;
    }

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

    const zone = getRabatZoneForChunk(chunkX, chunkZ);
    const tint = 0.9 + hash2D(chunkX, chunkZ, 99) * 0.2;

    if (zone.id === 'agdal') {
      // Agdal: dense commercial / residential avenue style.
      // Warm terracotta, brick-tinted facade tones and warm limestone storefronts.
      const isCommercialBlock = hash2D(chunkX, chunkZ, 42) > 0.45;
      if (isCommercialBlock) {
        buildingMat.diffuseColor = new Color3(0.82 * tint, 0.74 * tint, 0.65 * tint);
        buildingMat.specularColor = new Color3(0.2, 0.2, 0.22);
      } else {
        buildingMat.diffuseColor = new Color3(0.72 * tint, 0.45 * tint, 0.33 * tint);
        buildingMat.specularColor = new Color3(0.12, 0.1, 0.08);
      }
    } else if (zone.id === 'hay-riad') {
      // Hay Riad: modern administrative and financial boulevard style.
      // Modern corporate glass/steel blue and clean white-aluminum finishes.
      const isGlassTower = hash2D(chunkX, chunkZ, 17) > 0.4;
      if (isGlassTower) {
        buildingMat.diffuseColor = new Color3(0.22 * tint, 0.38 * tint, 0.55 * tint);
        buildingMat.specularColor = new Color3(0.65, 0.75, 0.9);
      } else {
        buildingMat.diffuseColor = new Color3(0.9 * tint, 0.92 * tint, 0.95 * tint);
        buildingMat.specularColor = new Color3(0.4, 0.45, 0.5);
      }
    } else if (zone.id === 'hassan-historic') {
      // Hassan: historic ochre/sandstone and colonial slate tones.
      buildingMat.diffuseColor = new Color3(0.78 * tint, 0.68 * tint, 0.54 * tint);
      buildingMat.specularColor = new Color3(0.2, 0.2, 0.18);
    } else {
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
    }

    const isPlaza = isCentralPlazaChunk(chunkX, chunkZ);
    const isVerifiedOsm = isVerifiedOsmRoadChunk(chunkX, chunkZ);

    if (isVerifiedOsm) {
      // 2A. Verified OpenStreetMap street network
      const ownedNodes = getOsmNodesForChunk(chunkX, chunkZ);
      const incidentEdges = getOsmIncidentEdgesForChunk(chunkX, chunkZ);
      this.roadGraph.addVerifiedChunkRoads(chunkX, chunkZ, ownedNodes, incidentEdges);
      this.connectPlazaBridgeEdge(chunkX, chunkZ);

      const ownedEdges = getOsmOwnedEdgesForChunk(chunkX, chunkZ);
      for (const edge of ownedEdges) {
        this.renderVerifiedOsmSegment(
          edge,
          chunkX,
          chunkZ,
          demHeights,
          roadMat,
          markingMat,
          meshes,
          bodies,
        );
      }

      // Landmarks (Tour Hassan, Mausolée Mohammed V, Bab Rouah, Gare Agdal, Mosquee Lalla Soukaina, Commercial HQs)
      const landmarks = getOsmLandmarksForChunk(chunkX, chunkZ);
      if (landmarks.length > 0) {
        const sandstoneMat = new StandardMaterial(`landmarkSand_${chunkX}_${chunkZ}`, this.scene);
        sandstoneMat.diffuseColor = new Color3(0.82, 0.67, 0.48);
        sandstoneMat.specularColor = new Color3(0.15, 0.14, 0.12);

        const marbleMat = new StandardMaterial(`landmarkMarble_${chunkX}_${chunkZ}`, this.scene);
        marbleMat.diffuseColor = new Color3(0.92, 0.91, 0.88);
        marbleMat.specularColor = new Color3(0.3, 0.3, 0.3);

        const roofMat = new StandardMaterial(`landmarkRoof_${chunkX}_${chunkZ}`, this.scene);
        roofMat.diffuseColor = new Color3(0.09, 0.42, 0.21);
        roofMat.specularColor = new Color3(0.25, 0.3, 0.25);

        const glassMat = new StandardMaterial(`landmarkGlass_${chunkX}_${chunkZ}`, this.scene);
        glassMat.diffuseColor = new Color3(0.2, 0.45, 0.65);
        glassMat.specularColor = new Color3(0.75, 0.85, 0.95);

        const stationMat = new StandardMaterial(`landmarkStation_${chunkX}_${chunkZ}`, this.scene);
        stationMat.diffuseColor = new Color3(0.86, 0.88, 0.92);
        stationMat.specularColor = new Color3(0.5, 0.5, 0.55);

        materials.push(sandstoneMat, marbleMat, roofMat, glassMat, stationMat);

        for (const lm of landmarks) {
          this.renderVerifiedLandmark(
            lm,
            sandstoneMat,
            marbleMat,
            roofMat,
            glassMat,
            stationMat,
            meshes,
            bodies,
          );
        }
      }

      // Verified OSM Hassan building footprints fitted clear of OSM streets, plaza bridges, and water
      const osmBuildings = getOsmBuildingsForChunk(chunkX, chunkZ);
      for (let i = 0; i < osmBuildings.length; i++) {
        const b = osmBuildings[i];
        const fitted = fitOsmBoxClearOfRoads(
          chunkX,
          chunkZ,
          b.x,
          b.z,
          b.width,
          b.depth,
          1.5,
          4.0,
          true,
        );
        if (!fitted) {
          continue;
        }
        const halfW = fitted.width * 0.5;
        const halfD = fitted.depth * 0.5;
        const intrudesPlaza =
          fitted.x + halfW > -50 &&
          fitted.x - halfW < 50 &&
          fitted.z + halfD > -50 &&
          fitted.z - halfD < 150;
        if (intrudesPlaza) {
          continue;
        }
        const bMesh = MeshBuilder.CreateBox(
          `osmBuilding_${chunkX}_${chunkZ}_${i}`,
          { width: fitted.width, height: b.height, depth: fitted.depth },
          this.scene,
        );
        bMesh.position.set(fitted.x, b.height * 0.5, fitted.z);
        bMesh.receiveShadows = true;
        bMesh.material = buildingMat;
        this.shadowGenerator.addShadowCaster(bMesh);
        meshes.push(bMesh);

        bodies.push(
          this.physics.createStaticBox(
            { x: fitted.width * 0.5, y: b.height * 0.5, z: fitted.depth * 0.5 },
            { x: fitted.x, y: b.height * 0.5, z: fitted.z },
            { friction: 0.8, restitution: 0.05 },
          ),
        );
      }

      // Procedural infill ONLY on verified chunks outside the explicit building extract,
      // and strictly filtered clear of OSM streets & water.
      if (osmBuildings.length === 0) {
        const infillConfigs = getBuildingConfigsForChunk(district, chunkX, chunkZ);
        for (let i = 0; i < infillConfigs.length; i++) {
          const cfg = infillConfigs[i];
          const bX = worldX + cfg.xOffset;
          const bZ = worldZ + cfg.zOffset;
          if (!isBoxClearOfOsmRoadsAndWater(chunkX, chunkZ, bX, bZ, cfg.width, cfg.depth)) {
            continue;
          }

          let bHeight = cfg.height;
          let bY = cfg.height * 0.5;
          if (demHeights) {
            const hw = cfg.width * 0.5;
            const hd = cfg.depth * 0.5;
            const cornerSamples = [
              sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX, bZ),
              sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX - hw, bZ - hd),
              sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX + hw, bZ - hd),
              sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX - hw, bZ + hd),
              sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX + hw, bZ + hd),
            ];
            const minY = Math.min(...cornerSamples);
            const maxY = Math.max(...cornerSamples);
            const bottomY = minY - 1.5;
            const topY = maxY + cfg.height;
            bHeight = topY - bottomY;
            bY = (bottomY + topY) * 0.5;
          }

          const bMesh = MeshBuilder.CreateBox(
            `building_${chunkX}_${chunkZ}_${i}`,
            { width: cfg.width, height: bHeight, depth: cfg.depth },
            this.scene,
          );
          bMesh.position.set(bX, bY, bZ);
          bMesh.receiveShadows = true;
          bMesh.material = buildingMat;
          this.shadowGenerator.addShadowCaster(bMesh);
          meshes.push(bMesh);

          bodies.push(
            this.physics.createStaticBox(
              { x: cfg.width * 0.5, y: bHeight * 0.5, z: cfg.depth * 0.5 },
              { x: bX, y: bY, z: bZ },
              { friction: 0.8, restitution: 0.05 },
            ),
          );
        }
      }
    } else {
      // 2B. Central Plaza (0,0)/(0,1) or outer procedural districts (with water exclusion)
      if (demHeights) {
        this.createDemProceduralCross(
          chunkX,
          chunkZ,
          worldX,
          worldZ,
          demHeights,
          roadMat,
          sidewalkMat,
          markingMat,
          meshes,
        );
      } else {
        this.createProceduralCross(
          chunkX,
          chunkZ,
          worldX,
          worldZ,
          waterCoverage,
          roadMat,
          sidewalkMat,
          markingMat,
          meshes,
          bodies,
        );
      }

      if (isPlaza) {
        for (const nb of PLAZA_PERIMETER_NEIGHBORS) {
          this.connectPlazaBridgeEdge(nb.x, nb.z);
        }
      }

      if (isPlaza || (district === DistrictType.Parks && !isWaterAt(worldX, worldZ) && !demHeights)) {
        const deckWidth = ChunkManager.CHUNK_SIZE - 18;
        const groundMesh = MeshBuilder.CreateBox(
          `${isPlaza ? 'plazaGround' : 'parkGround'}_${chunkX}_${chunkZ}`,
          {
            width: deckWidth,
            height: 0.12,
            depth: deckWidth,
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
        if (!isBoxClearOfOsmRoadsAndWater(chunkX, chunkZ, bX, bZ, cfg.width, cfg.depth)) {
          continue;
        }

        let bHeight = cfg.height;
        let bY = cfg.height * 0.5;
        let topY = cfg.height;

        if (demHeights) {
          const hw = cfg.width * 0.5;
          const hd = cfg.depth * 0.5;
          const cornerSamples = [
            sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX, bZ),
            sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX - hw, bZ - hd),
            sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX + hw, bZ - hd),
            sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX - hw, bZ + hd),
            sampleChunkHeightfieldSurfaceY(demHeights, worldX, worldZ, ChunkManager.CHUNK_SIZE, DEM_HEIGHTFIELD_CELLS, bX + hw, bZ + hd),
          ];
          const minY = Math.min(...cornerSamples);
          const maxY = Math.max(...cornerSamples);
          // Embed foundation skirt below lowest slope corner; keep full building height above highest corner
          const bottomY = minY - 1.5;
          topY = maxY + cfg.height;
          bHeight = topY - bottomY;
          bY = (bottomY + topY) * 0.5;
        }

        const bMesh = MeshBuilder.CreateBox(
          `building_${chunkX}_${chunkZ}_${i}`,
          { width: cfg.width, height: bHeight, depth: cfg.depth },
          this.scene,
        );
        bMesh.position.set(bX, bY, bZ);
        bMesh.receiveShadows = true;
        bMesh.material = buildingMat;
        this.shadowGenerator.addShadowCaster(bMesh);
        meshes.push(bMesh);

        bodies.push(
          this.physics.createStaticBox(
            { x: cfg.width * 0.5, y: bHeight * 0.5, z: cfg.depth * 0.5 },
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
          roof.position.set(bX, topY + 3, bZ);
          roof.material = buildingMat;
          meshes.push(roof);
        }
      }
    }

    for (const t of getTreeOffsetsForChunk(district, chunkX, chunkZ)) {
      const tX = worldX + t.x;
      const tZ = worldZ + t.z;
      if (!isBoxClearOfOsmRoadsAndWater(chunkX, chunkZ, tX, tZ, 3.0, 3.0)) {
        continue;
      }

      const groundY = demHeights
        ? sampleChunkHeightfieldSurfaceY(
            demHeights,
            worldX,
            worldZ,
            ChunkManager.CHUNK_SIZE,
            DEM_HEIGHTFIELD_CELLS,
            tX,
            tZ,
          )
        : 0;

      const trunk = MeshBuilder.CreateCylinder(
        `trunk_${chunkX}_${chunkZ}_${t.x}_${t.z}`,
        { diameter: 0.8, height: 4 },
        this.scene,
      );
      trunk.position.set(tX, groundY + (demHeights ? 1.85 : 2), tZ);
      trunk.material = trunkMat;
      this.shadowGenerator.addShadowCaster(trunk);
      meshes.push(trunk);

      const foliage = MeshBuilder.CreateSphere(
        `foliage_${chunkX}_${chunkZ}_${t.x}_${t.z}`,
        { diameter: 4.5, segments: 8 },
        this.scene,
      );
      foliage.position.set(tX, groundY + (demHeights ? 4.35 : 4.5), tZ);
      foliage.material = treeMat;
      this.shadowGenerator.addShadowCaster(foliage);
      meshes.push(foliage);
    }

    const loadedChunk: LoadedChunk = {
      coord: { x: chunkX, z: chunkZ },
      meshes,
      materials,
      bodies,
      demHeights,
      extraDisposables: [],
    };
    this.loadedChunks.set(`${chunkX},${chunkZ}`, loadedChunk);

    if (
      chunkX === RABAT_TEST_HOUSE_PLACEMENT.chunkX &&
      chunkZ === RABAT_TEST_HOUSE_PLACEMENT.chunkZ
    ) {
      this.attachRabatTestHouse(loadedChunk, bodies);
    }
  }

  private getOrLoadBuildingContainer(): Promise<AssetContainer | null> {
    if (this.disposed || !this.buildingModelUrl) {
      return Promise.resolve(null);
    }
    if (this.buildingContainer) {
      return Promise.resolve(this.buildingContainer);
    }
    if (typeof XMLHttpRequest !== 'function' && typeof window === 'undefined') {
      return Promise.resolve(null);
    }
    if (!this.buildingContainerPromise) {
      this.buildingContainerPromise = LoadAssetContainerAsync(
        this.buildingModelUrl,
        this.scene,
        { pluginExtension: '.glb' },
      )
        .then((container) => {
          if (this.disposed) {
            container.dispose();
            return null;
          }
          this.buildingContainer = container;
          return container;
        })
        .catch((err) => {
          if (!this.disposed) {
            console.warn(
              `[ChunkManager] Failed to load Rabat building GLB from ${this.buildingModelUrl}:`,
              err,
            );
          }
          this.buildingContainerPromise = null;
          return null;
        });
    }
    return this.buildingContainerPromise;
  }

  private attachRabatTestHouse(
    chunk: LoadedChunk,
    bodies: RAPIER.RigidBody[],
  ): void {
    const { position, colliderHalfExtents } = RABAT_TEST_HOUSE_PLACEMENT;

    if (this.physics.isInitialized) {
      bodies.push(
        this.physics.createStaticBox(
          {
            x: colliderHalfExtents.x,
            y: colliderHalfExtents.y,
            z: colliderHalfExtents.z,
          },
          {
            x: position.x,
            y: position.y + colliderHalfExtents.y,
            z: position.z,
          },
          { friction: 0.85, restitution: 0.05 },
        ),
      );
    }

    const key = `${chunk.coord.x},${chunk.coord.z}`;
    void this.getOrLoadBuildingContainer().then((container) => {
      if (
        !container ||
        this.disposed ||
        chunk.disposed ||
        this.loadedChunks.get(key) !== chunk
      ) {
        return;
      }

      const rootNode = new TransformNode('rabatTestHouseRoot_0_0', this.scene);
      rootNode.position.set(position.x, position.y, position.z);

      const entries = container.instantiateModelsToScene(
        (name) => `rabatTestHouse_${name}`,
        false,
        { doNotInstantiate: true },
      );

      const addedMeshes: AbstractMesh[] = [];
      for (const entryRoot of entries.rootNodes) {
        entryRoot.parent = rootNode;
        if (entryRoot instanceof AbstractMesh) {
          addedMeshes.push(entryRoot);
        }
        for (const childMesh of entryRoot.getChildMeshes(false)) {
          addedMeshes.push(childMesh);
        }
      }

      for (const mesh of addedMeshes) {
        if (mesh.name.includes('Display ground')) {
          mesh.isVisible = false;
          mesh.setEnabled(false);
          continue;
        }
        mesh.receiveShadows = true;
        this.shadowGenerator.addShadowCaster(mesh, true);
      }

      chunk.extraDisposables.push(() => {
        for (const mesh of addedMeshes) {
          this.shadowGenerator.removeShadowCaster(mesh);
        }
        entries.dispose();
        if (!rootNode.isDisposed()) {
          rootNode.dispose();
        }
      });
    });
  }

  private unloadChunk(key: string, chunk: LoadedChunk): void {
    chunk.disposed = true;
    for (const disposeExtra of chunk.extraDisposables) {
      disposeExtra();
    }
    chunk.extraDisposables.length = 0;

    for (const mesh of chunk.meshes) {
      this.shadowGenerator.removeShadowCaster(mesh);
      if (!mesh.isDisposed()) {
        mesh.dispose();
      }
    }
    for (const material of chunk.materials) {
      material.dispose();
    }
    if (this.physics.isInitialized) {
      for (const body of chunk.bodies) {
        if (this.physics.world.getRigidBody(body.handle)) {
          this.physics.world.removeRigidBody(body);
        }
      }
    }
    this.roadGraph.removeChunkRoads(chunk.coord.x, chunk.coord.z);
    this.demActiveChunks.delete(key);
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
    this.disposed = true;
    this.loadingQueue.length = 0;
    this.unloadingQueue.length = 0;
    this.queuedKeys.clear();
    this.demChunkHeightsCache.clear();

    for (const [key, chunk] of this.loadedChunks.entries()) {
      this.unloadChunk(key, chunk);
    }
    this.loadedChunks.clear();

    if (this.buildingContainer) {
      this.buildingContainer.dispose();
      this.buildingContainer = null;
    }
    this.buildingContainerPromise = null;
  }
}
