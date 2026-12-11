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
