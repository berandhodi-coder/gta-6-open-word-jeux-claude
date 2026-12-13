/**
 * Preprocessing script for Copernicus DEM GLO-30 COG GeoTIFF files.
 * Parses GeoTIFF tags including Compression=8 (Deflate) and Predictor=3
 * (TIFF Technical Note 3 Floating-Point Horizontal Differencing + Byte Shuffling),
 * extracts a compact browser-ready elevation grid covering the N34-covered Rabat
 * playspace, and writes `public/data/rabat-dem-grid.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const TILES_CONFIG = [
  {
    id: 'Copernicus_DSM_COG_10_N34_00_W007_00_DEM',
    filepath: 'data/dem/Copernicus_DSM_COG_10_N34_00_W007_00_DEM.tif',
    minLat: 34.0,
    maxLat: 35.0,
    minLon: -7.0,
    maxLon: -6.0,
  },
  {
    id: 'Copernicus_DSM_COG_10_N33_00_W007_00_DEM',
    filepath: 'data/dem/Copernicus_DSM_COG_10_N33_00_W007_00_DEM.tif',
    minLat: 33.0,
    maxLat: 34.0,
    minLon: -7.0,
    maxLon: -6.0,
  },
];

const NODATA_SENTINEL = -9999;

const TYPE_SIZES = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
};

function openGeoTiff(filepath) {
  if (!fs.existsSync(filepath)) {
    return null;
  }
  const fd = fs.openSync(filepath, 'r');
  const hdr = Buffer.alloc(8);
  fs.readSync(fd, hdr, 0, 8, 0);
  const endian = hdr.toString('ascii', 0, 2);
  if (endian !== 'II') {
    fs.closeSync(fd);
    throw new Error(`Unsupported TIFF byte order "${endian}" in ${filepath}`);
  }
  const magic = hdr.readUInt16LE(2);
  if (magic !== 42) {
    fs.closeSync(fd);
    throw new Error(`Unsupported TIFF magic ${magic} in ${filepath}`);
  }
  const ifdOffset = hdr.readUInt32LE(4);
  const countBuf = Buffer.alloc(2);
  fs.readSync(fd, countBuf, 0, 2, ifdOffset);
  const numEntries = countBuf.readUInt16LE(0);

  const tags = {};
  const entry = Buffer.alloc(12);
  for (let i = 0; i < numEntries; i++) {
    fs.readSync(fd, entry, 0, 12, ifdOffset + 2 + i * 12);
    const tag = entry.readUInt16LE(0);
    const type = entry.readUInt16LE(2);
    const count = entry.readUInt32LE(4);
    const valOrOffset = entry.readUInt32LE(8);
    const totalBytes = count * (TYPE_SIZES[type] || 1);

    if (totalBytes <= 4) {
      if (type === 3 && count === 1) tags[tag] = entry.readUInt16LE(8);
      else if (type === 4 && count === 1) tags[tag] = valOrOffset;
      else tags[tag] = valOrOffset;
    } else {
      const buf = Buffer.alloc(totalBytes);
      fs.readSync(fd, buf, 0, totalBytes, valOrOffset);
      if (type === 2) {
        tags[tag] = buf.toString('ascii').replace(/\0+$/, '');
      } else if (type === 3) {
        const arr = [];
        for (let k = 0; k < count; k++) arr.push(buf.readUInt16LE(k * 2));
        tags[tag] = arr;
      } else if (type === 4) {
        const arr = [];
        for (let k = 0; k < count; k++) arr.push(buf.readUInt32LE(k * 4));
        tags[tag] = arr;
      } else if (type === 12) {
        const arr = [];
        for (let k = 0; k < count; k++) arr.push(buf.readDoubleLE(k * 8));
        tags[tag] = arr;
      }
    }
  }

  const width = tags[256];
  const height = tags[257];
  const bitsPerSample = tags[258];
  const compression = tags[259];
  const predictor = tags[317] || 1;
  const tileWidth = tags[322];
  const tileHeight = tags[323];
  const tileOffsets = tags[324];
  const tileByteCounts = tags[325];
  const sampleFormat = tags[339];
  const pixelScale = tags[33550];
  const tiepoint = tags[33922];
  const gdalNoData = tags[42113] !== undefined ? Number(tags[42113]) : null;

  if (bitsPerSample !== 32 || sampleFormat !== 3) {
    fs.closeSync(fd);
    throw new Error(`Expected 32-bit IEEE float raster, got bits=${bitsPerSample}, fmt=${sampleFormat}`);
  }
  if (compression !== 8) {
    fs.closeSync(fd);
    throw new Error(`Expected Deflate compression (8), got ${compression}`);
  }

  return {
    fd,
    filepath,
    width,
    height,
    predictor,
    tileWidth,
    tileHeight,
    tilesPerRow: Math.ceil(width / tileWidth),
    tileOffsets,
    tileByteCounts,
    xScale: pixelScale[0],
    yScale: -pixelScale[1],
    tieX: tiepoint[0],
    tieY: tiepoint[1],
    tieLon: tiepoint[3],
    tieLat: tiepoint[4],
    gdalNoData,
    geoAscii: tags[34737] || 'WGS 84',
    tileCache: new Map(),
  };
}

function readTiffTile(tiff, tileCol, tileRow) {
  const key = `${tileCol}_${tileRow}`;
  if (tiff.tileCache.has(key)) return tiff.tileCache.get(key);

  const tileIndex = tileRow * tiff.tilesPerRow + tileCol;
  const offset = tiff.tileOffsets[tileIndex];
  const byteCount = tiff.tileByteCounts[tileIndex];
  const compressed = Buffer.alloc(byteCount);
  fs.readSync(tiff.fd, compressed, 0, byteCount, offset);

  const raw = zlib.inflateSync(compressed);
  const W = tiff.tileWidth;
  const H = tiff.tileHeight;
  const B = 4;

  let floats;
  if (tiff.predictor === 3) {
    // TIFF Technical Note 3: Floating-point predictor
    // 1. Horizontal byte differencing per scanline
    // 2. De-interleave 4 MSB-first byte planes into IEEE-754 little-endian Float32
    const out = Buffer.allocUnsafe(W * H * B);
    for (let r = 0; r < H; r++) {
      const rowStart = r * W * B;
      for (let i = 1; i < W * B; i++) {
        raw[rowStart + i] = (raw[rowStart + i] + raw[rowStart + i - 1]) & 0xff;
      }
      for (let c = 0; c < W; c++) {
        const dst = rowStart + c * B;
        out[dst + 3] = raw[rowStart + c];
        out[dst + 2] = raw[rowStart + W + c];
        out[dst + 1] = raw[rowStart + 2 * W + c];
        out[dst + 0] = raw[rowStart + 3 * W + c];
      }
    }
    floats = new Float32Array(out.buffer, out.byteOffset, W * H);
  } else if (tiff.predictor === 1) {
    floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  } else {
    throw new Error(`Unsupported TIFF predictor: ${tiff.predictor}`);
  }

  tiff.tileCache.set(key, floats);
  return floats;
}

function sampleRawTiffPixel(tiff, col, row) {
  if (col < 0 || col >= tiff.width || row < 0 || row >= tiff.height) {
    return null;
  }
  const tileCol = Math.floor(col / tiff.tileWidth);
  const tileRow = Math.floor(row / tiff.tileHeight);
  const localX = col % tiff.tileWidth;
  const localY = row % tiff.tileHeight;
  const tile = readTiffTile(tiff, tileCol, tileRow);
  const val = tile[localY * tiff.tileWidth + localX];
  if (!Number.isFinite(val)) return null;
  if (tiff.gdalNoData !== null && val === tiff.gdalNoData) return null;
  if (val <= -9000 || val >= 9000) return null;
  return val;
}

function findTileByLatLon(openedTiffs, lat, lon) {
  return openedTiffs.find(
    (item) =>
      lat > item.cfg.minLat &&
      lat <= item.cfg.maxLat &&
      lon >= item.cfg.minLon &&
      lon < item.cfg.maxLon,
  );
}

function sampleMosaicPixel(openedTiffs, gLatIdx, gLonIdx) {
  // Unified mosaic origin: top-left = (35.0N, -7.0W), 3600 px/deg
  const lat = 35.0 - gLatIdx / 3600;
  const lon = -7.0 + gLonIdx / 3600;

  let entry;
  let localRow;
  if (gLatIdx < 3600) {
    entry = openedTiffs.find((t) => t.cfg.minLat === 34.0);
    localRow = gLatIdx;
  } else {
    entry = openedTiffs.find((t) => t.cfg.minLat === 33.0);
    localRow = gLatIdx - 3600;
  }

  if (!entry || !entry.tiff) {
    return null;
  }

  const { tiff } = entry;
  if (gLonIdx < 0 || gLonIdx >= tiff.width || localRow < 0 || localRow >= tiff.height) {
    // Fallback check against actual coordinate if outside nominal tile stack
    const alt = findTileByLatLon(openedTiffs, lat, lon);
    if (!alt) return null;
    const altCol = Math.round((lon - alt.tiff.tieLon) / alt.tiff.xScale + alt.tiff.tieX);
    const altRow = Math.round((lat - alt.tiff.tieLat) / alt.tiff.yScale + alt.tiff.tieY);
    return sampleRawTiffPixel(alt.tiff, altCol, altRow);
  }

  return sampleRawTiffPixel(tiff, gLonIdx, localRow);
}

function sampleTiffBilinear(openedTiffs, lat, lon) {
  // Both Copernicus GLO-30 tiles use EPSG:4326, RasterPixelIsPoint (1025=2),
  // PixelScale = [1/3600, 1/3600] deg, Tiepoints (-7, 35) for N34 and (-7, 34) for N33.
  // Global pixel grid seamlessly connects N34 row 3599 (34.00027778N) to N33 row 0 (34.0N).
  const xGlobal = (lon - -7.0) * 3600;
  const yGlobal = (35.0 - lat) * 3600;

  const c0 = Math.floor(xGlobal);
  const r0 = Math.floor(yGlobal);
  const c1 = c0 + 1;
  const r1 = r0 + 1;

  const tx = Math.max(0, Math.min(1, xGlobal - c0));
  const ty = Math.max(0, Math.min(1, yGlobal - r0));

  const v00 = sampleMosaicPixel(openedTiffs, r0, c0);
  const v10 = sampleMosaicPixel(openedTiffs, r0, c1);
  const v01 = sampleMosaicPixel(openedTiffs, r1, c0);
  const v11 = sampleMosaicPixel(openedTiffs, r1, c1);

  if (v00 === null || v10 === null || v01 === null || v11 === null) {
    return null;
  }

  const top = v00 * (1 - tx) + v10 * tx;
  const bottom = v01 * (1 - tx) + v11 * tx;
  return top * (1 - ty) + bottom * ty;
}

function preprocess() {
  console.log('Starting verified Copernicus DEM preprocessing (Predictor=3 decoded)...');

  const openedTiffs = [];
  const availableSources = [];
  const missingSources = [];

  for (const cfg of TILES_CONFIG) {
    const tiff = openGeoTiff(cfg.filepath);
    if (tiff) {
      openedTiffs.push({ cfg, tiff });
      availableSources.push({
        id: cfg.id,
        filepath: cfg.filepath,
        byteSize: fs.statSync(cfg.filepath).size,
        bounds: { minLat: cfg.minLat, maxLat: cfg.maxLat, minLon: cfg.minLon, maxLon: cfg.maxLon },
        width: tiff.width,
        height: tiff.height,
        predictor: tiff.predictor,
        compression: 8,
        pixelScaleDeg: { lon: tiff.xScale, lat: Math.abs(tiff.yScale) },
        tiepoint: { lon: tiff.tieLon, lat: tiff.tieLat },
      });
    } else {
      missingSources.push(cfg.filepath);
    }
  }

  if (openedTiffs.length === 0) {
    throw new Error('No Copernicus DEM GeoTIFF files found under data/dem/');
  }
  if (missingSources.length > 0) {
    console.warn('Warning: Missing DEM tiles (covered area restricted to available tiles):', missingSources);
  }

  // Cover full 13 km x 13 km Rabat-Sale game footprint:
  // NW (-6550,-6550) = (34.08134N, -6.89699E)
  // SE (+6450,+6450) = (33.96456N, -6.75609E)
  const hasN33 = openedTiffs.some((t) => t.cfg.minLat === 33.0);
  const minLat = hasN33 ? 33.96 : 34.0;
  const maxLat = 34.082;
  const minLon = -6.9;
  const maxLon = -6.75;
  const cols = 181;
  const rows = hasN33 ? 181 : 121;

  const grid = [];
  let totalSamples = 0;
  let validSamples = 0;
  let nodataSamples = 0;
  let minElev = Number.POSITIVE_INFINITY;
  let maxElev = Number.NEGATIVE_INFINITY;
  let sumElev = 0;

  for (let r = 0; r < rows; r++) {
    // Row 0 = maxLat (North), Row rows-1 = minLat (South)
    const lat = maxLat - (r / (rows - 1)) * (maxLat - minLat);
    const rowVals = [];
    for (let c = 0; c < cols; c++) {
      // Col 0 = minLon (West), Col cols-1 = maxLon (East)
      const lon = minLon + (c / (cols - 1)) * (maxLon - minLon);
      totalSamples++;
      const elev = sampleTiffBilinear(openedTiffs, lat, lon);
      if (elev === null) {
        nodataSamples++;
        rowVals.push(NODATA_SENTINEL);
      } else {
        const rounded = Math.round(elev * 100) / 100;
        validSamples++;
        if (rounded < minElev) minElev = rounded;
        if (rounded > maxElev) maxElev = rounded;
        sumElev += rounded;
        rowVals.push(rounded);
      }
    }
    grid.push(rowVals);
  }

  for (const item of openedTiffs) {
    fs.closeSync(item.tiff.fd);
  }

  const meanElev = validSamples > 0 ? Math.round((sumElev / validSamples) * 100) / 100 : 0;
  if (minElev === Number.POSITIVE_INFINITY) minElev = 0;
  if (maxElev === Number.NEGATIVE_INFINITY) maxElev = 0;

  const asset = {
    crs: 'EPSG:4326',
    verticalDatum: 'EGM2008',
    units: 'meters',
    rowOrder: 'north-to-south',
    colOrder: 'west-to-east',
    description: 'Preprocessed Copernicus DEM GLO-30 (Predictor=3 decoded) elevation grid for Rabat-Sale 13km x 13km game world',
    bounds: { minLat, maxLat, minLon, maxLon },
    dimensions: { cols, rows },
    sampleSpacingDeg: {
      lat: Number(((maxLat - minLat) / (rows - 1)).toFixed(8)),
      lon: Number(((maxLon - minLon) / (cols - 1)).toFixed(8)),
    },
    nodata: NODATA_SENTINEL,
    elevationRange: { min: minElev, max: maxElev, mean: meanElev },
    stats: {
      totalSamples,
      validSamples,
      nodataSamples,
    },
    sourceTiles: availableSources,
    missingTiles: missingSources,
    generatedAt: new Date().toISOString(),
    grid,
  };

  const outDir = path.resolve('public/data');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'rabat-dem-grid.json');
  fs.writeFileSync(outFile, JSON.stringify(asset));
  const stats = fs.statSync(outFile);
  console.log(`Generated ${outFile} (${stats.size} bytes)`);
  console.log('Measured grid stats:', asset.stats, asset.elevationRange, 'spacing:', asset.sampleSpacingDeg);
}

preprocess();
