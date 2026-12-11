/**
 * Canonical terrain elevation query API for the Rabat–Salé open world.
 *
 * All world-placement, road/building conformance, physics alignment, and AI
 * ground-tracking callers should query elevation through this module so
 * coordinate projection (`worldToGeo`), water fallback (`WATER_BED_Y`), and
 * explicit DEM validity reporting stay consistent in one place.
 */

import { sampleDemElevationDetailed, type DemSampleReason } from './demSampler.ts';
import { worldToGeo } from './rabatGeo.ts';
import { WATER_BED_Y, getWaterBodyAt, type WaterBodyType } from './rabatWater.ts';

export type TerrainHeightSource = 'dem' | 'flat-fallback';

export type TerrainHeightReason =
  | 'ok'
  | 'dem-disabled'
  | 'water'
  | Exclude<DemSampleReason, 'ok'>;

export interface TerrainHeightQueryOptions {
  /** When false (default), explicitly uses flat-world fallback without querying DEM. */
  useDem?: boolean;
}

export interface TerrainHeightQueryResult {
  elevationY: number;
  valid: boolean;
  source: TerrainHeightSource;
  reason: TerrainHeightReason;
  waterType: WaterBodyType;
  lat: number;
  lon: number;
}

export interface TerrainFootprintResult {
  valid: boolean;
  source: TerrainHeightSource;
  reason: TerrainHeightReason;
  minY: number;
  maxY: number;
  centerY: number;
  avgY: number;
}

export interface ChunkGridBounds {
  minChunkX: number;
  maxChunkX: number;
  minChunkZ: number;
  maxChunkZ: number;
}

/**
 * Checks whether chunk `(chunkX, chunkZ)` lies inside `bounds`.
 */
export function isChunkInBounds(
  chunkX: number,
  chunkZ: number,
  bounds: ChunkGridBounds,
): boolean {
  return (
    chunkX >= bounds.minChunkX &&
    chunkX <= bounds.maxChunkX &&
    chunkZ >= bounds.minChunkZ &&
    chunkZ <= bounds.maxChunkZ
  );
}

/**
 * Queries world-space terrain elevation at `(worldX, worldZ)` using the
 * canonical `worldToGeo` projection and Copernicus DEM sampler.
 *
 * Policy:
 * - Never hides missing/invalid DEM samples as `source: 'dem'` or `valid: true`.
 * - When `useDem` is false, returns flat datum (`0` on land, `WATER_BED_Y` on water)
 *   with `reason: 'dem-disabled'` or `'water'`.
 * - When `useDem` is true and `(worldX, worldZ)` is water, returns `WATER_BED_Y`
 *   with `valid: false, source: 'flat-fallback', reason: 'water'`.
 * - When `useDem` is true and DEM fails (`asset-unavailable`, `out-of-bounds`,
 *   `nodata`), returns `0` with `valid: false, source: 'flat-fallback'` and the
 *   specific failure reason.
 */
export function queryTerrainHeight(
  worldX: number,
  worldZ: number,
  options: TerrainHeightQueryOptions = {},
): TerrainHeightQueryResult {
  const { lat, lon } = worldToGeo(worldX, worldZ);
  const waterType = getWaterBodyAt(worldX, worldZ);
  const isWater = waterType !== 'land';
  const useDem = options.useDem ?? false;

  if (!useDem) {
    return {
      elevationY: isWater ? WATER_BED_Y : 0,
      valid: true,
      source: 'flat-fallback',
      reason: isWater ? 'water' : 'dem-disabled',
      waterType,
      lat,
      lon,
    };
  }

  if (isWater) {
    return {
      elevationY: WATER_BED_Y,
      valid: false,
      source: 'flat-fallback',
      reason: 'water',
      waterType,
      lat,
      lon,
    };
  }

  const demSample = sampleDemElevationDetailed(lat, lon);
  if (!demSample.valid) {
    return {
      elevationY: 0,
      valid: false,
      source: 'flat-fallback',
      reason: demSample.reason,
      waterType,
      lat,
      lon,
    };
  }

  return {
    elevationY: demSample.elevationY,
    valid: true,
    source: 'dem',
    reason: 'ok',
    waterType,
    lat,
    lon,
  };
}

/**
 * Samples center and all 4 corners of an axis-aligned rectangular footprint
 * (`width` along X, `depth` along Z) so buildings and structures conform to
 * slopes without floating or getting buried.
 */
export function queryTerrainFootprint(
  worldX: number,
  worldZ: number,
  width: number,
  depth: number,
  options: TerrainHeightQueryOptions = {},
): TerrainFootprintResult {
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const center = queryTerrainHeight(worldX, worldZ, options);
  const corners = [
    queryTerrainHeight(worldX - hw, worldZ - hd, options),
    queryTerrainHeight(worldX + hw, worldZ - hd, options),
    queryTerrainHeight(worldX - hw, worldZ + hd, options),
    queryTerrainHeight(worldX + hw, worldZ + hd, options),
  ];

  const all = [center, ...corners];
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let sumY = 0;

  for (const sample of all) {
    if (!sample.valid || (options.useDem && sample.source !== 'dem')) {
      return {
        valid: false,
        source: 'flat-fallback',
        reason: sample.reason,
        minY: 0,
        maxY: 0,
        centerY: 0,
        avgY: 0,
      };
    }
    if (sample.elevationY < minY) minY = sample.elevationY;
    if (sample.elevationY > maxY) maxY = sample.elevationY;
    sumY += sample.elevationY;
  }

  return {
    valid: true,
    source: center.source,
    reason: center.reason,
    minY,
    maxY,
    centerY: center.elevationY,
    avgY: sumY / all.length,
  };
}

/**
 * Evaluates exact surface Y on a Rapier / Babylon chunk heightfield grid at
 * `(worldX, worldZ)`, matching the `(ix+1, iz)-(ix, iz+1)` quad diagonal split.
 */
export function sampleChunkHeightfieldSurfaceY(
  heights: Float32Array,
  chunkWorldX: number,
  chunkWorldZ: number,
  chunkSize: number,
  cells: number,
  worldX: number,
  worldZ: number,
): number {
  const half = chunkSize * 0.5;
  const vertsPerAxis = cells + 1;
  const cellSize = chunkSize / cells;

  const localX = Math.max(0, Math.min(chunkSize, worldX - (chunkWorldX - half)));
  const localZ = Math.max(0, Math.min(chunkSize, worldZ - (chunkWorldZ - half)));

  const fx = localX / cellSize;
  const fz = localZ / cellSize;

  const ix = Math.min(cells - 1, Math.max(0, Math.floor(fx)));
  const iz = Math.min(cells - 1, Math.max(0, Math.floor(fz)));

  const u = Math.max(0, Math.min(1, fx - ix));
  const v = Math.max(0, Math.min(1, fz - iz));

  const h00 = heights[ix * vertsPerAxis + iz];
  const h01 = heights[ix * vertsPerAxis + (iz + 1)];
  const h10 = heights[(ix + 1) * vertsPerAxis + iz];
  const h11 = heights[(ix + 1) * vertsPerAxis + (iz + 1)];

  if (u + v <= 1) {
    return h00 + u * (h10 - h00) + v * (h01 - h00);
  }
  const du = 1 - u;
  const dv = 1 - v;
  return h11 + du * (h01 - h11) + dv * (h10 - h11);
}

export type ConformingRoadProfileFailureReason =
  | TerrainHeightReason
  | 'degenerate-segment'
  | 'inactive-dem-chunk';

export interface ConformingRoadStation {
  s: number;
  u: number;
  centerX: number;
  centerZ: number;
  centerY: number;
  leftX: number;
  leftZ: number;
  leftY: number;
  rightX: number;
  rightZ: number;
  rightY: number;
}

export interface ConformingRoadSurfaceProfile {
  valid: boolean;
  reason: ConformingRoadProfileFailureReason;
  fromX: number;
  fromZ: number;
  toX: number;
  toZ: number;
  dirX: number;
  dirZ: number;
  rightX: number;
  rightZ: number;
  length: number;
  segmentLength: number;
  width: number;
  stations: ReadonlyArray<ConformingRoadStation>;
}

export interface ConformingRoadSampleOptions {
  /** Maximum spacing in meters between longitudinal stations (defaults to 2.5 m). */
  stepMeters?: number;
  /** Optional longitudinal start/end cap extension beyond node endpoints (defaults to width * 0.25). */
  capExtensionMeters?: number;
  /**
   * Optional resolver matching the exact chunk heightfield surface in active
   * DEM chunks; returning `null` explicitly rejects terrain conformance.
   */
  resolveSurfaceY?: (worldX: number, worldZ: number) => number | null;
}

/**
 * Samples terrain elevations along an OSM road segment's centerline and both
 * left/right edges using canonical `queryTerrainHeight(..., { useDem: true })`
 * (and active chunk heightfield triangulation when `resolveSurfaceY` is supplied).
 *
 * Explicitly rejects segments with invalid, water, NoData, out-of-bounds, or
 * inactive-chunk samples instead of fabricating zero elevations.
 */
export function sampleConformingRoadProfile(
  fromX: number,
  fromZ: number,
  toX: number,
  toZ: number,
  width: number,
  options: ConformingRoadSampleOptions = {},
): ConformingRoadSurfaceProfile {
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  const length = Math.hypot(dx, dz);

  const invalidResult = (
    reason: ConformingRoadProfileFailureReason,
  ): ConformingRoadSurfaceProfile => ({
    valid: false,
    reason,
    fromX,
    fromZ,
    toX,
    toZ,
    dirX: 0,
    dirZ: 1,
    rightX: 1,
    rightZ: 0,
    length,
    segmentLength: 0,
    width,
    stations: [],
  });

  if (!Number.isFinite(length) || length < 0.25 || !Number.isFinite(width) || width <= 0) {
    return invalidResult('degenerate-segment');
  }

  const dirX = dx / length;
  const dirZ = dz / length;
  // Lateral vector rotated +90 deg in XZ so forward (dirX, dirZ) x lateral (-dirZ, dirX) yields upward +Y normals
  const rightX = -dirZ;
  const rightZ = dirX;
  const halfWidth = width * 0.5;
  const capExt = options.capExtensionMeters ?? width * 0.25;
  const segmentLength = length + capExt * 2;
  const stepMeters = Math.max(0.5, options.stepMeters ?? 2.5);
  const segments = Math.max(8, Math.ceil(segmentLength / stepMeters));

  const samplePointY = (
    wx: number,
    wz: number,
  ): { ok: true; y: number } | { ok: false; reason: ConformingRoadProfileFailureReason } => {
    const query = queryTerrainHeight(wx, wz, { useDem: true });
    if (!query.valid || query.source !== 'dem') {
      return { ok: false, reason: query.reason };
    }
    if (options.resolveSurfaceY) {
      const surfaceY = options.resolveSurfaceY(wx, wz);
      if (surfaceY === null || !Number.isFinite(surfaceY)) {
        return { ok: false, reason: 'inactive-dem-chunk' };
      }
      return { ok: true, y: surfaceY };
    }
    return { ok: true, y: query.elevationY };
  };

  const stations: ConformingRoadStation[] = [];
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const s = -capExt + u * segmentLength;
    const centerX = fromX + dirX * s;
    const centerZ = fromZ + dirZ * s;
    const leftX = centerX - rightX * halfWidth;
    const leftZ = centerZ - rightZ * halfWidth;
    const rightPtX = centerX + rightX * halfWidth;
    const rightPtZ = centerZ + rightZ * halfWidth;

    const cRes = samplePointY(centerX, centerZ);
    if (!cRes.ok) {
      return invalidResult(cRes.reason);
    }
    const lRes = samplePointY(leftX, leftZ);
    if (!lRes.ok) {
      return invalidResult(lRes.reason);
    }
    const rRes = samplePointY(rightPtX, rightPtZ);
    if (!rRes.ok) {
      return invalidResult(rRes.reason);
    }

    stations.push({
      s,
      u,
      centerX,
      centerZ,
      centerY: cRes.y,
      leftX,
      leftZ,
      leftY: lRes.y,
      rightX: rightPtX,
      rightZ: rightPtZ,
      rightY: rRes.y,
    });
  }

  return {
    valid: true,
    reason: 'ok',
    fromX,
    fromZ,
    toX,
    toZ,
    dirX,
    dirZ,
    rightX,
    rightZ,
    length,
    segmentLength,
    width,
    stations,
  };
}

