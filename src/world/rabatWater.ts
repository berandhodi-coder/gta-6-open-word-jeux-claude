/**
 * Verified Rabat hydrography helpers (Bouregreg river and Atlantic Ocean) built
 * from OpenStreetMap (ODbL) coastline and river polygons, plus elevation-ready
 * terrain sampling hooks.
 */

import {
  OSM_ATLANTIC_OCEAN_POLYGON,
  OSM_BOUREGREG_RIVER_POLYGON,
  OSM_SOURCE_METADATA,
} from '../data/osm/rabatOsmData.ts';
import { CHUNK_SIZE } from './rabatGeo.ts';

export type WaterBodyType = 'land' | 'river' | 'ocean';

export interface TerrainSample {
  /** Elevation in meters relative to local datum (0 on flat land until DEM milestone). */
  elevationY: number;
  waterType: WaterBodyType;
  isWater: boolean;
  elevationProvenance: 'flat-placeholder';
}

export const WATER_SURFACE_Y = -0.35;
export const WATER_BED_Y = -0.65;

interface BBox2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function computePolygonBounds(ring: ReadonlyArray<readonly [number, number]>): BBox2D {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const [x, z] of ring) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ };
}

const RIVER_BOUNDS = computePolygonBounds(OSM_BOUREGREG_RIVER_POLYGON);
const OCEAN_BOUNDS = computePolygonBounds(OSM_ATLANTIC_OCEAN_POLYGON);

function pointInRing(
  x: number,
  z: number,
  ring: ReadonlyArray<readonly [number, number]>,
  bounds: BBox2D,
): boolean {
  if (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ) {
    return false;
  }
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const intersects =
      zi > z !== zj > z &&
      x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

export function isPointInBouregregRiver(x: number, z: number): boolean {
  return pointInRing(x, z, OSM_BOUREGREG_RIVER_POLYGON, RIVER_BOUNDS);
}

export function isPointInAtlanticOcean(x: number, z: number): boolean {
  return pointInRing(x, z, OSM_ATLANTIC_OCEAN_POLYGON, OCEAN_BOUNDS);
}

export function getWaterBodyAt(x: number, z: number): WaterBodyType {
  if (isPointInBouregregRiver(x, z)) {
    return 'river';
  }
  if (isPointInAtlanticOcean(x, z)) {
    return 'ocean';
  }
  return 'land';
}

export function isWaterAt(x: number, z: number): boolean {
  return getWaterBodyAt(x, z) !== 'land';
}

/**
 * Samples surface classification and placeholder flat terrain elevation.
 * Keeps data structures ready for future DEM elevation integration without
 * fabricating measurements.
 */
export function sampleTerrainAt(x: number, z: number): TerrainSample {
  const waterType = getWaterBodyAt(x, z);
  const isWater = waterType !== 'land';
  return {
    elevationY: isWater ? WATER_BED_Y : 0,
    waterType,
    isWater,
    elevationProvenance: 'flat-placeholder',
  };
}

export type ChunkWaterCoverage = 'dry' | 'mixed' | 'all-water';

/**
 * Samples a 5x5 grid across one 100m chunk to classify whether it is purely dry,
 * mixed shoreline/riverbank, or completely submerged.
 */
export function getChunkWaterCoverage(chunkX: number, chunkZ: number): ChunkWaterCoverage {
  const worldX = chunkX * CHUNK_SIZE;
  const worldZ = chunkZ * CHUNK_SIZE;
  const half = CHUNK_SIZE * 0.5;
  const steps = [-0.46, -0.22, 0, 0.22, 0.46];

  let waterHits = 0;
  let total = 0;
  for (const sx of steps) {
    for (const sz of steps) {
      total++;
      if (isWaterAt(worldX + sx * (half * 2), worldZ + sz * (half * 2))) {
        waterHits++;
      }
    }
  }

  if (waterHits === 0) {
    return 'dry';
  }
  if (waterHits === total) {
    return 'all-water';
  }
  return 'mixed';
}

/**
 * Returns true if the given chunk lies inside the verified OpenStreetMap road
 * districts (Hassan, Bab Rouah / Agdal, Hay Riad), excluding the preserved Central
 * Civic Plaza.
 */
export function isVerifiedOsmRoadChunk(chunkX: number, chunkZ: number): boolean {
  if (chunkX === 0 && (chunkZ === 0 || chunkZ === 1)) {
    return false;
  }
  for (const b of OSM_SOURCE_METADATA.verifiedDistricts) {
    if (
      chunkX >= b.minChunkX &&
      chunkX <= b.maxChunkX &&
      chunkZ >= b.minChunkZ &&
      chunkZ <= b.maxChunkZ
    ) {
      return true;
    }
  }
  return false;
}
