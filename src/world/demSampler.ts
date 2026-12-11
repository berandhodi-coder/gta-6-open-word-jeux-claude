/**
 * Browser-compatible Copernicus DEM GLO-30 sampler with Node.js offline TIFF
 * cross-verification support.
 *
 * Asset conventions:
 * - Horizontal CRS: EPSG:4326 (WGS84)
 * - Vertical units: meters (EGM2008 datum from Copernicus GLO-30)
 * - Grid orientation: row 0 = North (maxLat) -> row rows-1 = South (minLat);
 *   col 0 = West (minLon) -> col cols-1 = East (maxLon)
 * - Interpolation: bilinear across valid grid corners; any NoData / out-of-bounds
 *   / unloaded sample fails explicitly rather than silently fabricating success.
 */

import { CHUNK_SIZE, worldToGeo } from './rabatGeo.ts';

export type DemSourceType = 'preprocessed-grid' | 'raw-tiff' | 'fallback';
export type DemStatusType = 'uninitialized' | 'loading' | 'loaded' | 'error' | 'fallback';
export type DemSampleReason = 'ok' | 'nodata' | 'out-of-bounds' | 'asset-unavailable';

export interface DemSamplingStatus {
  status: DemStatusType;
  source: DemSourceType;
  samplesCount: number;
  bounds?: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  dimensions?: { cols: number; rows: number };
  error?: string;
}

export interface DemGridAsset {
  crs: string;
  units: string;
  verticalDatum?: string;
  rowOrder?: string;
  colOrder?: string;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
  dimensions: { cols: number; rows: number };
  nodata: number;
  grid: number[][];
}

export interface DemSampleResult {
  elevationY: number;
  valid: boolean;
  reason: DemSampleReason;
  source: DemSourceType;
}

export interface DemChunkHeightfieldResult {
  valid: boolean;
  heights: Float32Array;
  minHeight: number;
  maxHeight: number;
  reason: DemSampleReason;
  source: DemSourceType;
}

const DEFAULT_ASSET_URL = '/data/rabat-dem-grid.json';
const DEFAULT_NODE_ASSET_PATH = 'public/data/rabat-dem-grid.json';

let samplingStatus: DemSamplingStatus = {
  status: 'uninitialized',
  source: 'fallback',
  samplesCount: 0,
};

let preprocessedGrid: DemGridAsset | null = null;
let inFlightLoad: Promise<boolean> | null = null;

function isValidDemAsset(data: unknown): data is DemGridAsset {
  if (!data || typeof data !== 'object') return false;
  const d = data as Partial<DemGridAsset>;
  if (d.crs !== 'EPSG:4326' || d.units !== 'meters') return false;
  if (d.rowOrder && d.rowOrder !== 'north-to-south') return false;
  if (d.colOrder && d.colOrder !== 'west-to-east') return false;
  if (!d.bounds || !d.dimensions || !Array.isArray(d.grid)) return false;

  const { minLat, maxLat, minLon, maxLon } = d.bounds;
  const { cols, rows } = d.dimensions;
  if (
    !Number.isFinite(minLat) ||
    !Number.isFinite(maxLat) ||
    !Number.isFinite(minLon) ||
    !Number.isFinite(maxLon) ||
    minLat >= maxLat ||
    minLon >= maxLon
  ) {
    return false;
  }
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) {
    return false;
  }
  if (typeof d.nodata !== 'number' || !Number.isFinite(d.nodata)) {
    return false;
  }
  if (d.grid.length !== rows) {
    return false;
  }
  for (let r = 0; r < rows; r++) {
    if (!Array.isArray(d.grid[r]) || d.grid[r].length !== cols) {
      return false;
    }
  }
  return true;
}

function isNodeRuntime(): boolean {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}

/**
 * Resets internal DEM sampler state (for unit tests).
 */
export function resetDemSamplerForTests(): void {
  preprocessedGrid = null;
  inFlightLoad = null;
  samplingStatus = {
    status: 'uninitialized',
    source: 'fallback',
    samplesCount: 0,
  };
}

/**
 * Injects an in-memory validated DEM asset (for deterministic unit tests).
 */
export function setDemAssetForTests(asset: unknown): boolean {
  if (!isValidDemAsset(asset)) {
    preprocessedGrid = null;
    samplingStatus = {
      status: 'error',
      source: 'fallback',
      samplesCount: 0,
      error: 'Invalid DEM grid asset structure or metadata',
    };
    return false;
  }
  preprocessedGrid = asset;
  samplingStatus = {
    status: 'loaded',
    source: 'preprocessed-grid',
    samplesCount: asset.dimensions.cols * asset.dimensions.rows,
    bounds: { ...asset.bounds },
    dimensions: { ...asset.dimensions },
  };
  return true;
}

/**
 * Asynchronously loads and validates the browser-compatible preprocessed elevation asset.
 * Never masks missing/invalid assets as loaded.
 */
export async function loadDemAsset(assetUrlOrPath?: string): Promise<boolean> {
  if (preprocessedGrid && !assetUrlOrPath) {
    return true;
  }
  if (inFlightLoad && !assetUrlOrPath) {
    return inFlightLoad;
  }

  const runLoad = async (): Promise<boolean> => {
    samplingStatus = {
      status: 'loading',
      source: 'preprocessed-grid',
      samplesCount: 0,
    };

    try {
      let rawData: unknown = null;

      if (typeof fetch === 'function' && (!isNodeRuntime() || assetUrlOrPath?.startsWith('http'))) {
        const url = assetUrlOrPath ?? DEFAULT_ASSET_URL;
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} fetching DEM asset (${url})`);
        }
        rawData = await res.json();
      } else if (isNodeRuntime()) {
        const fsName = 'node:fs';
        const fs = (await import(/* @vite-ignore */ fsName)) as typeof import('node:fs');
        const targetPath = assetUrlOrPath ?? DEFAULT_NODE_ASSET_PATH;
        if (!fs.existsSync(targetPath)) {
          throw new Error(`DEM asset not found at ${targetPath}`);
        }
        const content = fs.readFileSync(targetPath, 'utf8');
        rawData = JSON.parse(content);
      } else {
        throw new Error('No fetch or filesystem API available to load DEM asset');
      }

      if (!isValidDemAsset(rawData)) {
        throw new Error('Loaded DEM asset failed schema/CRS/bounds validation');
      }

      preprocessedGrid = rawData;
      samplingStatus = {
        status: 'loaded',
        source: 'preprocessed-grid',
        samplesCount: rawData.dimensions.cols * rawData.dimensions.rows,
        bounds: { ...rawData.bounds },
        dimensions: { ...rawData.dimensions },
      };
      return true;
    } catch (err) {
      preprocessedGrid = null;
      samplingStatus = {
        status: 'error',
        source: 'fallback',
        samplesCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      return false;
    } finally {
      inFlightLoad = null;
    }
  };

  if (!assetUrlOrPath) {
    inFlightLoad = runLoad();
    return inFlightLoad;
  }
  return runLoad();
}

/**
 * Returns current DEM sampling status and explicit diagnostics.
 */
export function getDemSamplingStatus(): DemSamplingStatus {
  return { ...samplingStatus };
}

function isValidElevationValue(val: number, nodata: number): boolean {
  return Number.isFinite(val) && val !== nodata && val > -500 && val < 9000;
}

/**
 * Samples real elevation in meters at WGS84 (lat, lon) using bilinear interpolation
 * over the loaded DEM grid, returning explicit validity and failure diagnostics.
 */
export function sampleDemElevationDetailed(lat: number, lon: number): DemSampleResult {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return {
      elevationY: 0,
      valid: false,
      reason: 'out-of-bounds',
      source: 'fallback',
    };
  }

  if (!preprocessedGrid) {
    return {
      elevationY: 0,
      valid: false,
      reason: 'asset-unavailable',
      source: 'fallback',
    };
  }

  const { minLat, maxLat, minLon, maxLon } = preprocessedGrid.bounds;
  if (lat < minLat || lat > maxLat || lon < minLon || lon > maxLon) {
    return {
      elevationY: 0,
      valid: false,
      reason: 'out-of-bounds',
      source: 'fallback',
    };
  }

  const { cols, rows } = preprocessedGrid.dimensions;
  const nodata = preprocessedGrid.nodata;

  // Row 0 = maxLat (North), Row rows-1 = minLat (South)
  // Col 0 = minLon (West), Col cols-1 = maxLon (East)
  const fx = ((lon - minLon) / (maxLon - minLon)) * (cols - 1);
  const fy = ((maxLat - lat) / (maxLat - minLat)) * (rows - 1);

  const c0 = Math.max(0, Math.min(cols - 1, Math.floor(fx)));
  const r0 = Math.max(0, Math.min(rows - 1, Math.floor(fy)));
  const c1 = Math.min(cols - 1, c0 + 1);
  const r1 = Math.min(rows - 1, r0 + 1);

  const tx = Math.max(0, Math.min(1, fx - c0));
  const ty = Math.max(0, Math.min(1, fy - r0));

  const v00 = preprocessedGrid.grid[r0][c0];
  const v10 = preprocessedGrid.grid[r0][c1];
  const v01 = preprocessedGrid.grid[r1][c0];
  const v11 = preprocessedGrid.grid[r1][c1];

  if (
    !isValidElevationValue(v00, nodata) ||
    !isValidElevationValue(v10, nodata) ||
    !isValidElevationValue(v01, nodata) ||
    !isValidElevationValue(v11, nodata)
  ) {
    return {
      elevationY: 0,
      valid: false,
      reason: 'nodata',
      source: 'fallback',
    };
  }

  const top = v00 * (1 - tx) + v10 * tx;
  const bottom = v01 * (1 - tx) + v11 * tx;
  const elevationY = top * (1 - ty) + bottom * ty;

  return {
    elevationY,
    valid: true,
    reason: 'ok',
    source: 'preprocessed-grid',
  };
}

/**
 * Samples real elevation in meters for given WGS84 latitude and longitude.
 * Returns 0 if asset is missing, out-of-bounds, or NoData.
 */
export function sampleDemElevation(lat: number, lon: number): number {
  return sampleDemElevationDetailed(lat, lon).elevationY;
}

/**
 * Detailed world XZ elevation sample returning validity & reason.
 */
export function sampleDemElevationAtWorldDetailed(worldX: number, worldZ: number): DemSampleResult {
  const geo = worldToGeo(worldX, worldZ);
  return sampleDemElevationDetailed(geo.lat, geo.lon);
}

/**
 * Samples elevation in meters for local game world coordinates (worldX, worldZ).
 * Returns 0 on fallback.
 */
export function sampleDemElevationAtWorld(worldX: number, worldZ: number): number {
  return sampleDemElevationAtWorldDetailed(worldX, worldZ).elevationY;
}

/**
 * Samples a (cells + 1) x (cells + 1) chunk heightfield in Rapier's
 * heights[ix * (cells + 1) + iz] layout.
 * If ANY vertex is unavailable/NoData/out-of-bounds, returns `valid: false` and
 * a flat zeroed Float32Array so invalid terrain geometry is never created.
 */
export function sampleDemChunkHeightfield(
  chunkX: number,
  chunkZ: number,
  cells: number = 8,
): DemChunkHeightfieldResult {
  const chunkSize = CHUNK_SIZE;
  const half = chunkSize * 0.5;
  const worldX = chunkX * chunkSize;
  const worldZ = chunkZ * chunkSize;

  const vertsPerAxis = cells + 1;
  const heights = new Float32Array(vertsPerAxis * vertsPerAxis);
  let minHeight = Number.POSITIVE_INFINITY;
  let maxHeight = Number.NEGATIVE_INFINITY;

  for (let ix = 0; ix < vertsPerAxis; ix++) {
    const vx = worldX - half + (ix / cells) * chunkSize;
    for (let iz = 0; iz < vertsPerAxis; iz++) {
      const vz = worldZ - half + (iz / cells) * chunkSize;
      const sample = sampleDemElevationAtWorldDetailed(vx, vz);
      if (!sample.valid) {
        return {
          valid: false,
          heights: new Float32Array(vertsPerAxis * vertsPerAxis),
          minHeight: 0,
          maxHeight: 0,
          reason: sample.reason,
          source: 'fallback',
        };
      }
      heights[ix * vertsPerAxis + iz] = sample.elevationY;
      if (sample.elevationY < minHeight) minHeight = sample.elevationY;
      if (sample.elevationY > maxHeight) maxHeight = sample.elevationY;
    }
  }

  return {
    valid: true,
    heights,
    minHeight,
    maxHeight,
    reason: 'ok',
    source: 'preprocessed-grid',
  };
}

/**
 * Node-only helper to directly sample the raw Copernicus GeoTIFF (with Predictor=3
 * decoding) for offline cross-verification tests against the preprocessed asset.
 */
export async function sampleRawGeoTiffInNode(
  lat: number,
  lon: number,
  filepath?: string,
): Promise<number | null> {
  if (!isNodeRuntime()) return null;
  if (lat <= 33.0 || lat > 35.0 || lon < -7.0 || lon >= -6.0) return null;

  const resolvedPath =
    filepath ??
    (lat > 34.0
      ? 'data/dem/Copernicus_DSM_COG_10_N34_00_W007_00_DEM.tif'
      : 'data/dem/Copernicus_DSM_COG_10_N33_00_W007_00_DEM.tif');

  const fsName = 'node:fs';
  const zlibName = 'node:zlib';
  const fs = (await import(/* @vite-ignore */ fsName)) as typeof import('node:fs');
  const zlib = (await import(/* @vite-ignore */ zlibName)) as typeof import('node:zlib');

  if (!fs.existsSync(resolvedPath)) return null;
  const fd = fs.openSync(resolvedPath, 'r');
  try {
    const hdr = Buffer.alloc(8);
    fs.readSync(fd, hdr, 0, 8, 0);
    const ifdOff = hdr.readUInt32LE(4);
    const cntBuf = Buffer.alloc(2);
    fs.readSync(fd, cntBuf, 0, 2, ifdOff);
    const num = cntBuf.readUInt16LE(0);

    let offsetsOff = 0;
    let countsOff = 0;
    let tiepointOff = 0;
    let predictor = 1;
    const entry = Buffer.alloc(12);
    for (let i = 0; i < num; i++) {
      fs.readSync(fd, entry, 0, 12, ifdOff + 2 + i * 12);
      const tag = entry.readUInt16LE(0);
      if (tag === 317) predictor = entry.readUInt16LE(8);
      if (tag === 324) offsetsOff = entry.readUInt32LE(8);
      if (tag === 325) countsOff = entry.readUInt32LE(8);
      if (tag === 33922) tiepointOff = entry.readUInt32LE(8);
    }

    let tieLon = -7.0;
    let tieLat = lat >= 34.0 ? 35.0 : 34.0;
    if (tiepointOff > 0) {
      const tpBuf = Buffer.alloc(48);
      fs.readSync(fd, tpBuf, 0, 48, tiepointOff);
      tieLon = tpBuf.readDoubleLE(24);
      tieLat = tpBuf.readDoubleLE(32);
    }

    const xPixel = (lon - tieLon) * 3600;
    const yPixel = (tieLat - lat) * 3600;
    const col = Math.floor(xPixel);
    const row = Math.floor(yPixel);
    if (col < 0 || col >= 3600 || row < 0 || row >= 3600) return null;

    const tc = Math.floor(col / 1024);
    const tr = Math.floor(row / 1024);
    const lx = col % 1024;
    const ly = row % 1024;
    const tileIdx = tr * 4 + tc;

    const ob = Buffer.alloc(4);
    const cb = Buffer.alloc(4);
    fs.readSync(fd, ob, 0, 4, offsetsOff + tileIdx * 4);
    fs.readSync(fd, cb, 0, 4, countsOff + tileIdx * 4);

    const comp = Buffer.alloc(cb.readUInt32LE(0));
    fs.readSync(fd, comp, 0, comp.length, ob.readUInt32LE(0));
    const raw = zlib.inflateSync(comp);

    const W = 1024;
    const H = 1024;
    const B = 4;
    let floats: Float32Array;
    if (predictor === 3) {
      const out = Buffer.allocUnsafe(W * H * B);
      for (let r = 0; r <= ly; r++) {
        const rs = r * W * B;
        for (let i = 1; i < W * B; i++) {
          raw[rs + i] = (raw[rs + i] + raw[rs + i - 1]) & 0xff;
        }
        if (r === ly) {
          for (let c = 0; c < W; c++) {
            const dst = rs + c * B;
            out[dst + 3] = raw[rs + c];
            out[dst + 2] = raw[rs + W + c];
            out[dst + 1] = raw[rs + 2 * W + c];
            out[dst + 0] = raw[rs + 3 * W + c];
          }
        }
      }
      floats = new Float32Array(out.buffer, out.byteOffset, W * H);
    } else {
      floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    }
    const v = floats[ly * W + lx];
    return Number.isFinite(v) ? v : null;
  } finally {
    fs.closeSync(fd);
  }
}
