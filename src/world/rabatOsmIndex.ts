/**
 * Fast per-chunk spatial index over the verified Hassan / Central Rabat OSM
 * extract so streaming chunks perform O(1) lookups without scanning the full graph.
 */

import {
  OSM_HASSAN_BUILDINGS,
  OSM_HASSAN_LANDMARKS,
  OSM_HASSAN_ROAD_EDGES,
  OSM_HASSAN_ROAD_NODES,
  type OsmBuildingRecord,
  type OsmRoadEdgeRecord,
  type OsmRoadNodeRecord,
} from '../data/osm/rabatOsmData.ts';
import { isWaterAt } from './rabatWater.ts';

const nodesById = new Map<string, OsmRoadNodeRecord>();
const nodesByChunk = new Map<string, OsmRoadNodeRecord[]>();
const incidentEdgesByChunk = new Map<string, OsmRoadEdgeRecord[]>();
const ownedEdgesByChunk = new Map<string, OsmRoadEdgeRecord[]>();
const buildingsByChunk = new Map<string, OsmBuildingRecord[]>();
const landmarksByChunk = new Map<string, OsmBuildingRecord[]>();

function keyFor(chunkX: number, chunkZ: number): string {
  return `${chunkX},${chunkZ}`;
}

function pushMapArray<T>(map: Map<string, T[]>, key: string, item: T): void {
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(item);
}

for (const node of OSM_HASSAN_ROAD_NODES) {
  nodesById.set(node.id, node);
  pushMapArray(nodesByChunk, keyFor(node.chunkX, node.chunkZ), node);
}

for (const edge of OSM_HASSAN_ROAD_EDGES) {
  const from = nodesById.get(edge.fromId);
  const to = nodesById.get(edge.toId);
  if (!from || !to) {
    continue;
  }
  const fromKey = keyFor(from.chunkX, from.chunkZ);
  const toKey = keyFor(to.chunkX, to.chunkZ);
  pushMapArray(ownedEdgesByChunk, fromKey, edge);
  pushMapArray(incidentEdgesByChunk, fromKey, edge);
  if (toKey !== fromKey) {
    pushMapArray(incidentEdgesByChunk, toKey, edge);
  }
}

for (const landmark of OSM_HASSAN_LANDMARKS) {
  pushMapArray(landmarksByChunk, keyFor(landmark.chunkX, landmark.chunkZ), landmark);
}

for (const building of OSM_HASSAN_BUILDINGS) {
  pushMapArray(buildingsByChunk, keyFor(building.chunkX, building.chunkZ), building);
}

export function getOsmNodeById(id: string): OsmRoadNodeRecord | null {
  return nodesById.get(id) ?? null;
}

export function getOsmNodesForChunk(
  chunkX: number,
  chunkZ: number,
): ReadonlyArray<OsmRoadNodeRecord> {
  return nodesByChunk.get(keyFor(chunkX, chunkZ)) ?? [];
}

export function hasOsmRoadsForChunk(chunkX: number, chunkZ: number): boolean {
  return (nodesByChunk.get(keyFor(chunkX, chunkZ))?.length ?? 0) > 0;
}

export function getOsmIncidentEdgesForChunk(
  chunkX: number,
  chunkZ: number,
): ReadonlyArray<OsmRoadEdgeRecord> {
  return incidentEdgesByChunk.get(keyFor(chunkX, chunkZ)) ?? [];
}

/**
 * Returns OSM road edges deterministically owned by `chunkX, chunkZ` (where the
 * edge's `from` node resides in this chunk) so meshes and physics colliders are
 * created once across chunk boundaries.
 */
export function getOsmOwnedEdgesForChunk(
  chunkX: number,
  chunkZ: number,
): ReadonlyArray<OsmRoadEdgeRecord> {
  return ownedEdgesByChunk.get(keyFor(chunkX, chunkZ)) ?? [];
}

export function getOsmLandmarksForChunk(
  chunkX: number,
  chunkZ: number,
): ReadonlyArray<OsmBuildingRecord> {
  return landmarksByChunk.get(keyFor(chunkX, chunkZ)) ?? [];
}

export function getOsmBuildingsForChunk(
  chunkX: number,
  chunkZ: number,
): ReadonlyArray<OsmBuildingRecord> {
  return buildingsByChunk.get(keyFor(chunkX, chunkZ)) ?? [];
}

function pointToSegmentDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-8) {
    const ex = px - ax;
    const ez = pz - az;
    return ex * ex + ez * ez;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const projX = ax + dx * t;
  const projZ = az + dz * t;
  const ex = px - projX;
  const ez = pz - projZ;
  return ex * ex + ez * ez;
}

/**
 * Checks whether a building box centered at `(worldX, worldZ)` sits on dry land
 * and remains safely clear of all nearby OSM road centerlines (and water).
 */
export function isBoxClearOfOsmRoadsAndWater(
  chunkX: number,
  chunkZ: number,
  worldX: number,
  worldZ: number,
  width: number,
  depth: number,
): boolean {
  const halfW = width * 0.5;
  const halfD = depth * 0.5;
  if (
    isWaterAt(worldX, worldZ) ||
    isWaterAt(worldX - halfW, worldZ - halfD) ||
    isWaterAt(worldX + halfW, worldZ - halfD) ||
    isWaterAt(worldX - halfW, worldZ + halfD) ||
    isWaterAt(worldX + halfW, worldZ + halfD)
  ) {
    return false;
  }

  const boxRadius = Math.hypot(halfW, halfD) + 2.0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const edges = getOsmIncidentEdgesForChunk(chunkX + dx, chunkZ + dz);
      for (const edge of edges) {
        const from = nodesById.get(edge.fromId);
        const to = nodesById.get(edge.toId);
        if (!from || !to) {
          continue;
        }
        const minClear = edge.width * 0.5 + boxRadius;
        if (
          pointToSegmentDistSq(worldX, worldZ, from.x, from.z, to.x, to.z) <
          minClear * minClear
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Returns the closest verified OSM node inside `(chunkX, chunkZ)` to bridge the
 * preserved Central Plaza (`(0,0)` / `(0,1)`) perimeter into Hassan streets.
 */
export function getPlazaPerimeterBridgeTarget(
  chunkX: number,
  chunkZ: number,
): { plazaNodeId: string; osmNode: OsmRoadNodeRecord; length: number } | null {
  let plazaNodeId: string | null = null;
  let refX = 0;
  let refZ = 0;

  if (chunkX === 0 && chunkZ === -1) {
    plazaNodeId = 'node_0_0_center';
    refX = 0;
    refZ = 0;
  } else if (chunkX === -1 && chunkZ === 0) {
    plazaNodeId = 'node_0_0_center';
    refX = 0;
    refZ = 0;
  } else if (chunkX === 1 && chunkZ === 0) {
    plazaNodeId = 'node_0_0_center';
    refX = 0;
    refZ = 0;
  } else if (chunkX === -1 && chunkZ === 1) {
    plazaNodeId = 'node_0_1_center';
    refX = 0;
    refZ = 100;
  } else if (chunkX === 1 && chunkZ === 1) {
    plazaNodeId = 'node_0_1_center';
    refX = 0;
    refZ = 100;
  } else if (chunkX === 0 && chunkZ === 2) {
    plazaNodeId = 'node_0_1_center';
    refX = 0;
    refZ = 100;
  }

  if (!plazaNodeId) {
    return null;
  }

  const chunkNodes = getOsmNodesForChunk(chunkX, chunkZ);
  if (chunkNodes.length === 0) {
    return null;
  }

  let best: OsmRoadNodeRecord | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const node of chunkNodes) {
    const dx = node.x - refX;
    const dz = node.z - refZ;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      best = node;
    }
  }

  if (!best) {
    return null;
  }
  return {
    plazaNodeId,
    osmNode: best,
    length: Number(Math.hypot(best.x - refX, best.z - refZ).toFixed(2)),
  };
}

export interface FittedOsmBox {
  x: number;
  z: number;
  width: number;
  depth: number;
}

export interface PlazaGatewayBridgeInfo {
  gateNodeId: string;
  gateChunkX: number;
  gateChunkZ: number;
  gateX: number;
  gateZ: number;
  osmNode: OsmRoadNodeRecord;
  length: number;
}

interface SegmentCorridor {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  width: number;
}

let cachedPlazaBridgeCorridors: SegmentCorridor[] | null = null;

function getPlazaBridgeCorridors(): SegmentCorridor[] {
  if (cachedPlazaBridgeCorridors) {
    return cachedPlazaBridgeCorridors;
  }
  const targets: Array<[number, number]> = [
    [0, -1],
    [-1, 0],
    [1, 0],
    [-1, 1],
    [1, 1],
    [0, 2],
  ];
  const corridors: SegmentCorridor[] = [];
  for (const [cx, cz] of targets) {
    const info = getPlazaGatewayBridgeInfo(cx, cz);
    if (info) {
      corridors.push({
        ax: info.gateX,
        az: info.gateZ,
        bx: info.osmNode.x,
        bz: info.osmNode.z,
        width: 12,
      });
    }
  }
  cachedPlazaBridgeCorridors = corridors;
  return corridors;
}

/**
 * Safe perimeter gateway mapping so Central Plaza traffic enters/exits Hassan
 * OSM roads along obstacle-free perimeter gates rather than slicing through
 * Central Plaza walls, ramps, or `rabat_moroccan_house`.
 */
export function getPlazaGatewayBridgeInfo(
  chunkX: number,
  chunkZ: number,
): PlazaGatewayBridgeInfo | null {
  const bridge = getPlazaPerimeterBridgeTarget(chunkX, chunkZ);
  if (!bridge) {
    return null;
  }
  let gateNodeId = bridge.plazaNodeId;
  let gateChunkX = 0;
  let gateChunkZ = bridge.plazaNodeId === 'node_0_1_center' ? 1 : 0;
  let gateX = 0;
  let gateZ = gateChunkZ === 1 ? 100 : 0;

  if (chunkX === 0 && chunkZ === -1) {
    gateNodeId = 'plaza_gate_N';
    gateChunkX = 0;
    gateChunkZ = 0;
    gateX = 0;
    gateZ = -46;
  } else if (chunkX === -1 && chunkZ === 0) {
    gateNodeId = 'plaza_gate_W';
    gateChunkX = 0;
    gateChunkZ = 0;
    gateX = -46;
    gateZ = 0;
  } else if (chunkX === 1 && chunkZ === 0) {
    gateNodeId = 'plaza_gate_E';
    gateChunkX = 0;
    gateChunkZ = 0;
    gateX = 46;
    gateZ = 0;
  }

  return {
    gateNodeId,
    gateChunkX,
    gateChunkZ,
    gateX,
    gateZ,
    osmNode: bridge.osmNode,
    length: Number(Math.hypot(bridge.osmNode.x - gateX, bridge.osmNode.z - gateZ).toFixed(2)),
  };
}

function segmentToBoxDistSq(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): number {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dz = bz - az;
  const tests: ReadonlyArray<readonly [number, number]> = [
    [-dx, ax - minX],
    [dx, maxX - ax],
    [-dz, az - minZ],
    [dz, maxZ - az],
  ];
  for (const [p, q] of tests) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) {
        t0 = 2;
        break;
      }
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) {
          t0 = 2;
          break;
        }
        if (r > t0) t0 = r;
      } else {
        if (r < t0) {
          t0 = 2;
          break;
        }
        if (r < t1) t1 = r;
      }
    }
  }
  if (t0 <= t1) {
    return 0;
  }

  const ts = [0, 1];
  if (Math.abs(dx) > 1e-9) {
    const tx0 = (minX - ax) / dx;
    const tx1 = (maxX - ax) / dx;
    if (tx0 > 0 && tx0 < 1) ts.push(tx0);
    if (tx1 > 0 && tx1 < 1) ts.push(tx1);
  }
  if (Math.abs(dz) > 1e-9) {
    const tz0 = (minZ - az) / dz;
    const tz1 = (maxZ - az) / dz;
    if (tz0 > 0 && tz0 < 1) ts.push(tz0);
    if (tz1 > 0 && tz1 < 1) ts.push(tz1);
  }

  let best = Number.POSITIVE_INFINITY;
  for (const t of ts) {
    const px = ax + dx * t;
    const pz = az + dz * t;
    const cx = Math.max(minX, Math.min(maxX, px));
    const cz = Math.max(minZ, Math.min(maxZ, pz));
    const d2 = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
    if (d2 < best) best = d2;
  }

  const corners: ReadonlyArray<readonly [number, number]> = [
    [minX, minZ],
    [maxX, minZ],
    [minX, maxZ],
    [maxX, maxZ],
  ];
  for (const [cx, cz] of corners) {
    const d2 = pointToSegmentDistSq(cx, cz, ax, az, bx, bz);
    if (d2 < best) best = d2;
  }

  return best;
}

function clipParametricSlab(
  lo: number,
  hi: number,
  p0: number,
  p1: number,
): readonly [number, number] | null {
  const dp = p1 - p0;
  if (Math.abs(dp) < 1e-9) {
    return p0 >= lo && p0 <= hi ? [0, 1] : null;
  }
  let a = (lo - p0) / dp;
  let b = (hi - p0) / dp;
  if (a > b) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  const s0 = Math.max(0, a);
  const s1 = Math.min(1, b);
  return s0 <= s1 ? [s0, s1] : null;
}

/**
 * Fits an OSM building or landmark AABB cleanly outside nearby OSM streets
 * (plus sidewalk/vehicle clearance `roadMargin`) and Central Plaza bridge
 * corridors, trimming oversized AABBs so roads and sidewalks stay unobstructed
 * and visual meshes match physics colliders 1:1.
 */
export function fitOsmBoxClearOfRoads(
  chunkX: number,
  chunkZ: number,
  worldX: number,
  worldZ: number,
  width: number,
  depth: number,
  roadMargin = 1.5,
  minDim = 4.0,
  includePlazaBridges = true,
): FittedOsmBox | null {
  if (isWaterAt(worldX, worldZ)) {
    return null;
  }

  let minX = worldX - width * 0.5;
  let maxX = worldX + width * 0.5;
  let minZ = worldZ - depth * 0.5;
  let maxZ = worldZ + depth * 0.5;

  const corridors: SegmentCorridor[] = [];
  const seenEdgeIds = new Set<string>();
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      for (const edge of getOsmIncidentEdgesForChunk(chunkX + dx, chunkZ + dz)) {
        if (seenEdgeIds.has(edge.id)) continue;
        seenEdgeIds.add(edge.id);
        const from = nodesById.get(edge.fromId);
        const to = nodesById.get(edge.toId);
        if (!from || !to) continue;
        corridors.push({
          ax: from.x,
          az: from.z,
          bx: to.x,
          bz: to.z,
          width: edge.width ?? 8,
        });
      }
    }
  }

  if (includePlazaBridges && Math.abs(chunkX) <= 2 && chunkZ >= -2 && chunkZ <= 3) {
    corridors.push(...getPlazaBridgeCorridors());
  }

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const seg of corridors) {
      const clear = seg.width * 0.5 + roadMargin;
      if (
        segmentToBoxDistSq(seg.ax, seg.az, seg.bx, seg.bz, minX, maxX, minZ, maxZ) >=
        clear * clear - 1e-4
      ) {
        continue;
      }

      const dx = seg.bx - seg.ax;
      const dz = seg.bz - seg.az;
      const candidates: Array<readonly [number, number, number, number]> = [];

      const zSlab = clipParametricSlab(minZ - clear, maxZ + clear, seg.az, seg.bz);
      if (zSlab) {
        const xA = seg.ax + dx * zSlab[0];
        const xB = seg.ax + dx * zSlab[1];
        candidates.push([minX, Math.min(maxX, Math.min(xA, xB) - clear), minZ, maxZ]);
        candidates.push([Math.max(minX, Math.max(xA, xB) + clear), maxX, minZ, maxZ]);
      }

      const xSlab = clipParametricSlab(minX - clear, maxX + clear, seg.ax, seg.bx);
      if (xSlab) {
        const zA = seg.az + dz * xSlab[0];
        const zB = seg.az + dz * xSlab[1];
        candidates.push([minX, maxX, minZ, Math.min(maxZ, Math.min(zA, zB) - clear)]);
        candidates.push([minX, maxX, Math.max(minZ, Math.max(zA, zB) + clear), maxZ]);
      }

      let bestArea = -1;
      let bestBox: readonly [number, number, number, number] | null = null;
      for (const cand of candidates) {
        const bw = cand[1] - cand[0];
        const bd = cand[3] - cand[2];
        if (bw < minDim || bd < minDim) continue;
        if (
          segmentToBoxDistSq(seg.ax, seg.az, seg.bx, seg.bz, cand[0], cand[1], cand[2], cand[3]) <
          clear * clear - 1e-3
        ) {
          continue;
        }
        const area = bw * bd;
        if (area > bestArea) {
          bestArea = area;
          bestBox = cand;
        }
      }

      if (!bestBox) {
        return null;
      }
      minX = bestBox[0];
      maxX = bestBox[1];
      minZ = bestBox[2];
      maxZ = bestBox[3];
      changed = true;
    }
    if (!changed) break;
  }

  const fittedW = maxX - minX;
  const fittedD = maxZ - minZ;
  if (fittedW < minDim || fittedD < minDim) {
    return null;
  }

  const fittedX = (minX + maxX) * 0.5;
  const fittedZ = (minZ + maxZ) * 0.5;
  if (
    isWaterAt(fittedX, fittedZ) ||
    isWaterAt(minX, minZ) ||
    isWaterAt(maxX, minZ) ||
    isWaterAt(minX, maxZ) ||
    isWaterAt(maxX, maxZ)
  ) {
    return null;
  }

  return {
    x: Number(fittedX.toFixed(2)),
    z: Number(fittedZ.toFixed(2)),
    width: Number(fittedW.toFixed(2)),
    depth: Number(fittedD.toFixed(2)),
  };
}

