#!/usr/bin/env node
/**
 * Fetches verified OpenStreetMap data for Rabat, Morocco (Central Hassan,
 * Bab Rouah corridor, Agdal, and Hay Riad + Bouregreg river + Atlantic coastline)
 * via Overpass API, converts WGS84 coordinates into game local XZ meters (+X East,
 * -Z North relative to RABAT_ORIGIN 34.0225, -6.8260), validates graph connectivity
 * and water bounds, and writes `src/data/osm/rabatOsmData.ts`.
 *
 * Data license: OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_FILE = path.join(__dirname, '.cache', 'rabat-osm-raw.json');
const OUT_FILE = path.join(ROOT, 'src', 'data', 'osm', 'rabatOsmData.ts');

const ORIGIN_LAT = 34.0225;
const ORIGIN_LON = -6.826;
const EARTH_RADIUS_M = 6_378_137;
const DEG_TO_RAD = Math.PI / 180;
const ORIGIN_COS_LAT = Math.cos(ORIGIN_LAT * DEG_TO_RAD);

const CHUNK_SIZE = 100;

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

function geoToWorld(lat, lon) {
  const x = (lon - ORIGIN_LON) * DEG_TO_RAD * EARTH_RADIUS_M * ORIGIN_COS_LAT || 0;
  const z = -(lat - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M || 0;
  return { x: Number(x.toFixed(2)), z: Number(z.toFixed(2)) };
}

function getChunkCoord(worldX, worldZ) {
  return {
    x: Math.floor((worldX + CHUNK_SIZE * 0.5) / CHUNK_SIZE),
    z: Math.floor((worldZ + CHUNK_SIZE * 0.5) / CHUNK_SIZE),
  };
}

function distXZ(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function perpDistance(pt, lineStart, lineEnd) {
  const dx = lineEnd.x - lineStart.x;
  const dz = lineEnd.z - lineStart.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-8) return distXZ(pt, lineStart);
  const t = Math.max(0, Math.min(1, ((pt.x - lineStart.x) * dx + (pt.z - lineStart.z) * dz) / lenSq));
  const proj = { x: lineStart.x + dx * t, z: lineStart.z + dz * t };
  return distXZ(pt, proj);
}

function douglasPeucker(pts, epsilon) {
  if (pts.length <= 2) return pts;
  let maxDist = 0;
  let index = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDistance(pts[i], pts[0], pts[pts.length - 1]);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist > epsilon) {
    const left = douglasPeucker(pts.slice(0, index + 1), epsilon);
    const right = douglasPeucker(pts.slice(index), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0], pts[pts.length - 1]];
}

function simplifyClosedPolygon(pts, epsilon) {
  if (pts.length < 4) return pts;
  const open = distXZ(pts[0], pts[pts.length - 1]) < 0.5 ? pts.slice(0, -1) : [...pts];
  const half = Math.floor(open.length / 2);
  const part1 = douglasPeucker(open.slice(0, half + 1), epsilon);
  const part2 = douglasPeucker([...open.slice(half), open[0]], epsilon);
  return [...part1.slice(0, -1), ...part2.slice(0, -1)];
}

function pointInPolygon(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const intersects = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

async function fetchOsmRaw() {
  const refresh = process.argv.includes('--refresh');
  if (!refresh && fs.existsSync(CACHE_FILE)) {
    console.log('Reading cached OSM snapshot:', CACHE_FILE);
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  }

  const query = `[out:json][timeout:60];
(
  way["highway"~"^(trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street)$"](34.015,-6.840,34.032,-6.812);
  way["highway"~"^(trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential)$"](33.988,-6.862,34.016,-6.830);
  way["highway"~"^(trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential)$"](33.958,-6.882,33.988,-6.840);

  way["water"="river"](33.964,-6.898,34.082,-6.755);
  way["natural"="coastline"](33.964,-6.898,34.082,-6.755);

  way["building"](34.02,-6.827,34.026,-6.819);
  way["historic"](34.02,-6.827,34.026,-6.819);
  way["man_made"="tower"](34.02,-6.827,34.026,-6.819);

  way["railway"="station"](33.995,-6.862,34.006,-6.845);
  way["historic"~"city_gate|monument"](34.010,-6.848,34.018,-6.835);
  way["building"~"train_station|public|commercial"](33.995,-6.862,34.006,-6.845);
  way["building"]["name"~"Gare Rabat Agdal|Bab Rouah|Bibliothèque Nationale"](33.990,-6.862,34.018,-6.835);

  way["building"]["name"~"IRCAM|Maroc Telecom|Mosquée Lalla Soukaïna|Attijariwafa|ANRT"](33.960,-6.880,33.985,-6.845);
  way["amenity"="place_of_worship"](33.965,-6.875,33.978,-6.850);
);
out body;
>;
out skel qt;`;

  let lastErr = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`Fetching Overpass (${endpoint}, attempt ${attempt})...`);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'RabatOpenWorldImporter/1.0',
          },
          body: 'data=' + encodeURIComponent(query),
        });
        const text = await res.text();
        if (!text.trim().startsWith('{')) {
          throw new Error(`Non-JSON response (${res.status}): ${text.slice(0, 200)}`);
        }
        const json = JSON.parse(text);
        fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
        fs.writeFileSync(CACHE_FILE, JSON.stringify(json));
        return json;
      } catch (err) {
        lastErr = err;
        console.warn('Overpass attempt failed:', err.message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  throw lastErr;
}

function roadClassMeta(highway) {
  switch (highway) {
    case 'trunk':
    case 'trunk_link':
      return { roadClass: 'trunk', width: 14, speedLimit: 19.4 };
    case 'primary':
    case 'primary_link':
      return { roadClass: 'primary', width: 12, speedLimit: 13.9 };
    case 'secondary':
    case 'secondary_link':
      return { roadClass: 'secondary', width: 10, speedLimit: 13.9 };
    case 'tertiary':
    case 'tertiary_link':
      return { roadClass: 'tertiary', width: 9, speedLimit: 11.1 };
    default:
      return { roadClass: 'residential', width: 7.5, speedLimit: 8.3 };
  }
}

function buildVerifiedDistricts(raw) {
  const osmNodes = new Map();
  const osmWays = [];
  for (const el of raw.elements) {
    if (el.type === 'node') osmNodes.set(el.id, el);
    else if (el.type === 'way') osmWays.push(el);
  }

  // 1. Extract Bouregreg River & Atlantic Ocean polygons
  const riverWay = osmWays.find((w) => w.tags?.water === 'river' && w.nodes?.length > 100);
  if (!riverWay) throw new Error('Expected closed Bouregreg river polygon in OSM payload');

  const riverPtsRaw = riverWay.nodes.map((id) => osmNodes.get(id)).filter(Boolean).map((n) => geoToWorld(n.lat, n.lon));
  const riverSimple = simplifyClosedPolygon(riverPtsRaw, 6.0).map((p) => [p.x, p.z]);

  const coastWays = osmWays.filter((w) => w.tags?.natural === 'coastline' && w.nodes?.length >= 2);
  const usedCoast = new Set();
  const chains = [];
  for (const w of coastWays) {
    if (w.nodes[0] === w.nodes[w.nodes.length - 1]) continue;
    if (usedCoast.has(w.id)) continue;
    usedCoast.add(w.id);
    const chainNodes = [...w.nodes];
    let extended = true;
    while (extended) {
      extended = false;
      const head = chainNodes[0];
      const tail = chainNodes[chainNodes.length - 1];
      for (const candidate of coastWays) {
        if (usedCoast.has(candidate.id) || candidate.nodes[0] === candidate.nodes[candidate.nodes.length - 1]) continue;
        if (candidate.nodes[0] === tail) {
          chainNodes.push(...candidate.nodes.slice(1));
          usedCoast.add(candidate.id);
          extended = true;
        } else if (candidate.nodes[candidate.nodes.length - 1] === head) {
          chainNodes.unshift(...candidate.nodes.slice(0, -1));
          usedCoast.add(candidate.id);
          extended = true;
        }
      }
    }
    chains.push(chainNodes);
  }

  const chainCoords = chains
    .map((ids) => ids.map((id) => osmNodes.get(id)).filter(Boolean).map((n) => geoToWorld(n.lat, n.lon)))
    .filter((pts) => pts.length >= 10)
    .sort((a, b) => a[0].z - b[0].z);

  const oceanCoastRaw = chainCoords.flat();
  const oceanCoastSimple = douglasPeucker(oceanCoastRaw, 8.0);
  const oceanPolygon = [
    ...oceanCoastSimple.map((p) => [p.x, p.z]),
    [-8500, 7500],
    [-8500, -7500],
    [4000, -7500],
  ];

  // Validate water mask on known landmarks / river / ocean
  if (pointInPolygon(0, 0, riverSimple) || pointInPolygon(0, 0, oceanPolygon)) {
    throw new Error('Validation failed: origin (0,0) unexpectedly classified as water');
  }
  if (!pointInPolygon(1500, -265, riverSimple)) {
    throw new Error('Validation failed: Bouregreg channel at (1500, -265) missing from river polygon');
  }
  if (!pointInPolygon(-1500, -2000, oceanPolygon)) {
    throw new Error('Validation failed: Atlantic Ocean NW (-1500, -2000) missing from ocean polygon');
  }

  // 2. Build connected OSM road network across Hassan + Agdal + Hay Riad
  const roadWays = osmWays.filter((w) => w.tags?.highway && w.nodes?.length >= 2);
  const nodeUsage = new Map();
  for (const way of roadWays) {
    for (let i = 0; i < way.nodes.length; i++) {
      const nid = way.nodes[i];
      const count = nodeUsage.get(nid) || 0;
      nodeUsage.set(nid, count + (i === 0 || i === way.nodes.length - 1 ? 2 : 1));
    }
  }

  const graphNodes = new Map();
  const graphEdges = [];
  const edgePairKeys = new Set();

  const ensureNode = (osmId) => {
    const key = `osm_n_${osmId}`;
    if (graphNodes.has(key)) return graphNodes.get(key);
    const rawNode = osmNodes.get(osmId);
    if (!rawNode) return null;
    const xz = geoToWorld(rawNode.lat, rawNode.lon);
    const chunk = getChunkCoord(xz.x, xz.z);
    const node = {
      id: key,
      osmNodeId: osmId,
      x: xz.x,
      z: xz.z,
      chunkX: chunk.x,
      chunkZ: chunk.z,
    };
    graphNodes.set(key, node);
    return node;
  };

  for (const way of roadWays) {
    const meta = roadClassMeta(way.tags.highway);
    const name = way.tags['name:fr'] || way.tags['name:en'] || way.tags.name || meta.roadClass;
    const oneway = way.tags.oneway === 'yes' || way.tags.oneway === '1';

    let segStartIdx = 0;
    let accumDist = 0;
    for (let i = 1; i < way.nodes.length; i++) {
      const prevRaw = osmNodes.get(way.nodes[i - 1]);
      const currRaw = osmNodes.get(way.nodes[i]);
      if (prevRaw && currRaw) {
        accumDist += distXZ(geoToWorld(prevRaw.lat, prevRaw.lon), geoToWorld(currRaw.lat, currRaw.lon));
      }
      const currId = way.nodes[i];
      const isIntersectionOrEnd = i === way.nodes.length - 1 || (nodeUsage.get(currId) || 0) >= 2;
      const needsChunkSubdivision = accumDist >= 65;

      if (isIntersectionOrEnd || needsChunkSubdivision) {
        const fromNode = ensureNode(way.nodes[segStartIdx]);
        const toNode = ensureNode(currId);
        if (fromNode && toNode && fromNode.id !== toNode.id) {
          const length = Number(distXZ(fromNode, toNode).toFixed(2));
          const sortedPair = fromNode.id < toNode.id ? `${fromNode.id}__${toNode.id}` : `${toNode.id}__${fromNode.id}`;
          if (length >= 1.5 && !edgePairKeys.has(sortedPair)) {
            edgePairKeys.add(sortedPair);
            graphEdges.push({
              id: `osm_e_${fromNode.osmNodeId}_${toNode.osmNodeId}`,
              fromId: fromNode.id,
              toId: toNode.id,
              length,
              speedLimit: meta.speedLimit,
              width: meta.width,
              roadClass: meta.roadClass,
              oneway,
              name,
              osmWayId: way.id,
            });
          }
        }
        segStartIdx = i;
        accumDist = 0;
      }
    }
  }

  // Keep largest connected component spanning Hassan, Agdal, and Hay Riad
  const adj = new Map();
  for (const n of graphNodes.values()) adj.set(n.id, []);
  for (const e of graphEdges) {
    adj.get(e.fromId)?.push(e.toId);
    adj.get(e.toId)?.push(e.fromId);
  }
  let bestComponent = new Set();
  const visited = new Set();
  for (const nId of graphNodes.keys()) {
    if (visited.has(nId)) continue;
    const comp = new Set();
    const queue = [nId];
    visited.add(nId);
    while (queue.length > 0) {
      const cur = queue.shift();
      comp.add(cur);
      for (const next of adj.get(cur) || []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    if (comp.size > bestComponent.size) bestComponent = comp;
  }

  const keptNodes = [...graphNodes.values()].filter((n) => bestComponent.has(n.id));
  const keptEdges = graphEdges.filter((e) => bestComponent.has(e.fromId) && bestComponent.has(e.toId));

  const chunkXs = keptNodes.map((n) => n.chunkX);
  const chunkZs = keptNodes.map((n) => n.chunkZ);
  const minChunkX = Math.min(...chunkXs);
  const maxChunkX = Math.max(...chunkXs);
  const minChunkZ = Math.min(...chunkZs);
  const maxChunkZ = Math.max(...chunkZs);

  // 3. Verified landmarks & building footprints across Hassan, Agdal, and Hay Riad
  const landmarks = [];
  const buildings = [];
  for (const w of osmWays) {
    if (!w.tags || w.tags.highway || w.tags.water || w.tags.natural === 'coastline') continue;
    const isBuildingOrLandmark = Boolean(
      w.tags.building ||
        w.tags.railway === 'station' ||
        w.tags.historic ||
        w.tags.amenity === 'place_of_worship' ||
        w.id === 253426261,
    );
    if (!isBuildingOrLandmark) continue;
    const pts = (w.nodes || []).map((id) => osmNodes.get(id)).filter(Boolean).map((n) => geoToWorld(n.lat, n.lon));
    if (pts.length < 3) continue;
    const minX = Math.min(...pts.map((p) => p.x));
    const maxX = Math.max(...pts.map((p) => p.x));
    const minZ = Math.min(...pts.map((p) => p.z));
    const maxZ = Math.max(...pts.map((p) => p.z));
    const width = Number((maxX - minX).toFixed(2));
    const depth = Number((maxZ - minZ).toFixed(2));
    const rawName = w.tags['name:fr'] || w.tags['name:en'] || w.tags.name || '';
    const isHassanTower = w.id === 253426261;
    const isMausoleum = w.id === 278577671;
    const isBabRouah = w.id === 280437998 || rawName.includes('Bab Rouah');
    const isGareAgdal =
      w.id === 654504928 ||
      (w.tags.railway === 'station' && (rawName.includes('Agdal') || rawName.includes('Gare')));
    const isMosqueSoukaina = w.id === 284276179 || rawName.includes('Soukaïna');
    const isCommercialHq =
      w.id === 289025335 ||
      rawName.includes('Attijariwafa') ||
      rawName.includes('Telecom') ||
      rawName.includes('IRCAM');

    let kind = 'building';
    if (isHassanTower) kind = 'hassan-tower';
    else if (isMausoleum) kind = 'mausoleum';
    else if (isBabRouah) kind = 'bab-rouah';
    else if (isGareAgdal) kind = 'gare-agdal';
    else if (isMosqueSoukaina) kind = 'mosque-soukaina';
    else if (isCommercialHq) kind = 'commercial-hq';

    const maxDim = kind !== 'building' ? 220 : 130;
    if (width < 3 || depth < 3 || width > maxDim || depth > maxDim) continue;
    const cx = Number(((minX + maxX) * 0.5).toFixed(2));
    const cz = Number(((minZ + maxZ) * 0.5).toFixed(2));
    const chunk = getChunkCoord(cx, cz);

    // Keep central civic plaza chunks (0,0) and (0,1) free of imported buildings
    if (chunk.x === 0 && (chunk.z === 0 || chunk.z === 1)) continue;

    const levels = Number(w.tags['building:levels']);
    const parsedHeight = Number(w.tags.height);
    const height = isHassanTower
      ? 44
      : isMausoleum
        ? 20
        : isBabRouah
          ? 18
          : isGareAgdal
            ? 16
            : isMosqueSoukaina
              ? 28
              : isCommercialHq
                ? 36
                : Number.isFinite(parsedHeight) && parsedHeight > 2
                  ? parsedHeight
                  : Number.isFinite(levels) && levels > 0
                    ? levels * 3.5
                    : 12;

    const entry = {
      osmWayId: w.id,
      name: rawName || 'building',
      x: cx,
      z: cz,
      chunkX: chunk.x,
      chunkZ: chunk.z,
      width,
      depth,
      height: Number(height.toFixed(1)),
      kind,
    };

    if (kind !== 'building') {
      landmarks.push(entry);
    } else {
      buildings.push(entry);
    }
  }

  const dataset = {
    sourceTimestamp: raw.osm3s?.timestamp_osm_base ?? '2026-12-09T03:57:46Z',
    attribution: '© OpenStreetMap contributors (ODbL 1.0)',
    verifiedDistrict: {
      id: 'hassan-central-osm',
      name: 'Hassan & Bouregreg Mouth (Verified OSM Extract)',
      minChunkX: -7,
      maxChunkX: 9,
      minChunkZ: -8,
      maxChunkZ: 6,
    },
    verifiedDistricts: [
      {
        id: 'hassan-central-osm',
        name: 'Hassan & Bouregreg Mouth',
        minChunkX: -7,
        maxChunkX: 9,
        minChunkZ: -8,
        maxChunkZ: 6,
      },
      {
        id: 'agdal-corridor-osm',
        name: 'Bab Rouah & Agdal Corridor',
        minChunkX: -32,
        maxChunkX: 4,
        minChunkZ: 7,
        maxChunkZ: 38,
      },
      {
        id: 'hay-riad-osm',
        name: 'Hay Riad Boulevard District',
        minChunkX: -52,
        maxChunkX: -10,
        minChunkZ: 39,
        maxChunkZ: 68,
      },
    ],
    coverageBounds: {
      minChunkX,
      maxChunkX,
      minChunkZ,
      maxChunkZ,
    },
    roadNodes: keptNodes,
    roadEdges: keptEdges,
    riverPolygon: riverSimple,
    oceanPolygon,
    landmarks,
    buildings,
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const tsContent = `/* eslint-disable */
// AUTO-GENERATED by scripts/import-rabat-osm.mjs from OpenStreetMap Overpass API.
// Attribution: ${dataset.attribution}
// Snapshot timestamp: ${dataset.sourceTimestamp}

export type OsmRoadClass =
  | 'trunk'
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'residential';

export type OsmBuildingKind =
  | 'hassan-tower'
  | 'mausoleum'
  | 'bab-rouah'
  | 'gare-agdal'
  | 'mosque-soukaina'
  | 'commercial-hq'
  | 'building';

export interface OsmRoadNodeRecord {
  id: string;
  osmNodeId: number;
  x: number;
  z: number;
  chunkX: number;
  chunkZ: number;
}

export interface OsmRoadEdgeRecord {
  id: string;
  fromId: string;
  toId: string;
  length: number;
  speedLimit: number;
  width: number;
  roadClass: OsmRoadClass;
  oneway: boolean;
  name: string;
  osmWayId: number;
}

export interface OsmBuildingRecord {
  osmWayId: number;
  name: string;
  x: number;
  z: number;
  chunkX: number;
  chunkZ: number;
  width: number;
  depth: number;
  height: number;
  kind: OsmBuildingKind;
}

export interface OsmDistrictBox {
  id: string;
  name: string;
  minChunkX: number;
  maxChunkX: number;
  minChunkZ: number;
  maxChunkZ: number;
}

export const OSM_SOURCE_METADATA = {
  attribution: ${JSON.stringify(dataset.attribution)},
  license: 'ODbL-1.0',
  sourceTimestamp: ${JSON.stringify(dataset.sourceTimestamp)},
  originGeo: { lat: ${ORIGIN_LAT}, lon: ${ORIGIN_LON} },
  verifiedDistrict: ${JSON.stringify(dataset.verifiedDistrict)},
  verifiedDistricts: ${JSON.stringify(dataset.verifiedDistricts)},
  coverageBounds: ${JSON.stringify(dataset.coverageBounds)},
} as const;

export const OSM_BOUREGREG_RIVER_POLYGON: ReadonlyArray<readonly [number, number]> = ${JSON.stringify(dataset.riverPolygon)};

export const OSM_ATLANTIC_OCEAN_POLYGON: ReadonlyArray<readonly [number, number]> = ${JSON.stringify(dataset.oceanPolygon)};

export const OSM_RABAT_ROAD_NODES: ReadonlyArray<OsmRoadNodeRecord> = ${JSON.stringify(dataset.roadNodes)};

export const OSM_RABAT_ROAD_EDGES: ReadonlyArray<OsmRoadEdgeRecord> = ${JSON.stringify(dataset.roadEdges)};

export const OSM_RABAT_LANDMARKS: ReadonlyArray<OsmBuildingRecord> = ${JSON.stringify(dataset.landmarks)};

export const OSM_RABAT_BUILDINGS: ReadonlyArray<OsmBuildingRecord> = ${JSON.stringify(dataset.buildings)};

// Backwards-compatible aliases for Hassan-specific references
export const OSM_HASSAN_ROAD_NODES = OSM_RABAT_ROAD_NODES;
export const OSM_HASSAN_ROAD_EDGES = OSM_RABAT_ROAD_EDGES;
export const OSM_HASSAN_LANDMARKS = OSM_RABAT_LANDMARKS;
export const OSM_HASSAN_BUILDINGS = OSM_RABAT_BUILDINGS;
`;

  fs.writeFileSync(OUT_FILE, tsContent);
  console.log('Wrote verified OSM dataset:', OUT_FILE);
  console.log({
    sourceTimestamp: dataset.sourceTimestamp,
    verifiedDistricts: dataset.verifiedDistricts,
    coverageBounds: dataset.coverageBounds,
    roadNodes: dataset.roadNodes.length,
    roadEdges: dataset.roadEdges.length,
    riverVertices: dataset.riverPolygon.length,
    oceanVertices: dataset.oceanPolygon.length,
    landmarks: dataset.landmarks.map((l) => `${l.name} [${l.kind}] (${l.x}, ${l.z})`),
    buildings: dataset.buildings.length,
  });
}

const raw = await fetchOsmRaw();
buildVerifiedDistricts(raw);
