import type { RoadEdge, RoadGraph, RoadNode } from '../data/RoadGraph.ts';

export const ROAD_WIDTH = 14;
export const SIDEWALK_WIDTH = 2.5;
export const SIDEWALK_OFFSET = ROAD_WIDTH * 0.5 + SIDEWALK_WIDTH * 0.5; // 8.25m for 14m roads
export const SIDEWALK_CORNER_INSET = SIDEWALK_OFFSET; // 8.25m
export const SIDEWALK_TOP_Y = 0.19;
export const PEDESTRIAN_HALF_HEIGHT = 0.75;
export const PEDESTRIAN_CENTER_Y = SIDEWALK_TOP_Y + PEDESTRIAN_HALF_HEIGHT; // 0.94m
export const PEDESTRIAN_MIN_SPEED = 1.0;
export const PEDESTRIAN_MAX_SPEED = 1.7;

export const AI_VEHICLE_LANE_OFFSET = 3.2;
export const AI_VEHICLE_INTERSECTION_INSET = 7.0;
export const AI_VEHICLE_CENTER_Y = 0.63;
export const AI_VEHICLE_MIN_SPEED = 4.0;

const REPLAN_MAX_NODE_DIST = 55;
const CORNER_SNAP_EPSILON = 0.05;
const MAX_ROUTE_PLAN_HOPS = 8;

export interface NavVec3 {
  x: number;
  y: number;
  z: number;
}

export interface SegmentEndpoints {
  start: NavVec3;
  end: NavVec3;
  length: number;
}

export type ActorPathKind = 'vehicle' | 'pedestrian';

export type PathClearPredicate = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
  actorKind: ActorPathKind,
) => boolean;

export interface PedestrianNavState {
  mode: 'sidewalk' | 'connector';
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  side: -1 | 1;
  targetEdgeId: string;
  targetFromNodeId: string;
  targetToNodeId: string;
  targetSide: -1 | 1;
  fromPos: NavVec3;
  toPos: NavVec3;
  segmentLength: number;
  segmentProgress: number;
  speed: number;
  position: NavVec3;
  yaw: number;
  routeQueue?: string[];
  goalNodeId?: string;
  blocked?: boolean;
}

export interface VehicleNavState {
  mode: 'lane' | 'connector';
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  targetEdgeId: string;
  targetFromNodeId: string;
  targetToNodeId: string;
  fromPos: NavVec3;
  toPos: NavVec3;
  segmentLength: number;
  segmentProgress: number;
  speed: number;
  position: NavVec3;
  yaw: number;
  routeQueue?: string[];
  goalNodeId?: string;
  blocked?: boolean;
}

export type NavStepResult = 'active' | 'stopped' | 'invalid';

export function distanceXZ(a: NavVec3, b: NavVec3): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export function computeYaw(from: NavVec3, to: NavVec3, fallbackYaw = 0): number {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  if (dx * dx + dz * dz < 1e-8) {
    return fallbackYaw;
  }
  return Math.atan2(dx, dz);
}

function getEdgeByIdBetween(
  roadGraph: RoadGraph,
  edgeId: string,
  nodeAId: string,
  nodeBId: string,
): RoadEdge | null {
  const nodeA = roadGraph.getNode(nodeAId);
  const nodeB = roadGraph.getNode(nodeBId);
  if (!nodeA || !nodeB) {
    return null;
  }
  return roadGraph.getConnectedEdges(nodeA.id).find((e) => e.id === edgeId) ?? null;
}

function edgeExistsBetween(
  roadGraph: RoadGraph,
  edgeId: string,
  nodeAId: string,
  nodeBId: string,
): boolean {
  return getEdgeByIdBetween(roadGraph, edgeId, nodeAId, nodeBId) !== null;
}

function otherEndpointId(edge: RoadEdge, nodeId: string): string {
  return edge.fromId === nodeId ? edge.toId : edge.fromId;
}

/**
 * Strictly filters outgoing vehicle edges to obey one-way constraints.
 * Never falls back to wrong-way traversal.
 */
export function filterLegalVehicleEdges(nodeId: string, edges: RoadEdge[]): RoadEdge[] {
  return edges.filter((e) => !e.oneway || e.fromId === nodeId);
}

/**
 * Computes lateral sidewalk centerline offset from road centerline based on actual road width.
 * Matches `SIDEWALK_OFFSET = 8.25m` on 14m procedural roads while keeping pedestrians off
 * roadside buildings on narrower 6.5m-12m Rabat OSM streets.
 */
export function computeSidewalkOffset(roadWidth = ROAD_WIDTH): number {
  if (roadWidth >= 13.5) {
    return roadWidth * 0.5 + SIDEWALK_WIDTH * 0.5;
  }
  return Math.max(2.6, roadWidth * 0.5 + 0.85);
}

/**
 * Computes lateral vehicle driving lane offset from road centerline based on actual road width
 * and one-way directionality so vehicles remain inside the paved carriageway.
 */
export function computeVehicleLaneOffset(roadWidth = ROAD_WIDTH, oneway = false): number {
  if (oneway && roadWidth <= 9.5) {
    return 0;
  }
  if (roadWidth >= 13.5) {
    return AI_VEHICLE_LANE_OFFSET;
  }
  return Math.max(1.05, Math.min(AI_VEHICLE_LANE_OFFSET, roadWidth * 0.5 - 1.15));
}

/**
 * Computes the world-space start and end points of a sidewalk segment running
 * parallel to `from -> to` on the specified side (`-1` left, `+1` right).
 */
export function computeSidewalkEndpoints(
  from: RoadNode,
  to: RoadNode,
  side: -1 | 1,
  roadWidth = ROAD_WIDTH,
): SegmentEndpoints {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) {
    const pt = { x: from.x, y: PEDESTRIAN_CENTER_Y, z: from.z };
    return { start: pt, end: { ...pt }, length: 0 };
  }

  const ux = dx / len;
  const uz = dz / len;
  const px = -uz * side;
  const pz = ux * side;
  const offset = computeSidewalkOffset(roadWidth);
  const inset = Math.min(offset, len * 0.25);

  const start: NavVec3 = {
    x: from.x + ux * inset + px * offset,
    y: PEDESTRIAN_CENTER_Y,
    z: from.z + uz * inset + pz * offset,
  };
  const end: NavVec3 = {
    x: to.x - ux * inset + px * offset,
    y: PEDESTRIAN_CENTER_Y,
    z: to.z - uz * inset + pz * offset,
  };

  return {
    start,
    end,
    length: distanceXZ(start, end),
  };
}

/**
 * Computes the driving lane endpoints along `from -> to`, sized to the real road width
 * and centered on narrow single-lane one-way streets.
 */
export function computeVehicleLaneEndpoints(
  from: RoadNode,
  to: RoadNode,
  roadWidth = ROAD_WIDTH,
  oneway = false,
): SegmentEndpoints {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) {
    const pt = { x: from.x, y: AI_VEHICLE_CENTER_Y, z: from.z };
    return { start: pt, end: { ...pt }, length: 0 };
  }

  const ux = dx / len;
  const uz = dz / len;
  const rx = -uz;
  const rz = ux;
  const laneOffset = computeVehicleLaneOffset(roadWidth, oneway);
  const nominalInset = roadWidth >= 13.5 ? AI_VEHICLE_INTERSECTION_INSET : Math.max(2.5, roadWidth * 0.45);
  const inset = Math.min(nominalInset, len * 0.25);

  const start: NavVec3 = {
    x: from.x + ux * inset + rx * laneOffset,
    y: AI_VEHICLE_CENTER_Y,
    z: from.z + uz * inset + rz * laneOffset,
  };
  const end: NavVec3 = {
    x: to.x - ux * inset + rx * laneOffset,
    y: AI_VEHICLE_CENTER_Y,
    z: to.z - uz * inset + rz * laneOffset,
  };

  return {
    start,
    end,
    length: distanceXZ(start, end),
  };
}

function getVehicleEndpointsForEdge(
  edge: RoadEdge,
  from: RoadNode,
  to: RoadNode,
): SegmentEndpoints {
  return computeVehicleLaneEndpoints(
    from,
    to,
    edge.width ?? ROAD_WIDTH,
    Boolean(edge.oneway),
  );
}

function getPedestrianEndpointsForEdge(
  edge: RoadEdge,
  from: RoadNode,
  to: RoadNode,
  side: -1 | 1,
): SegmentEndpoints {
  return computeSidewalkEndpoints(from, to, side, edge.width ?? ROAD_WIDTH);
}

function isVehicleEdgeClear(
  edge: RoadEdge,
  from: RoadNode,
  to: RoadNode,
  isSegmentClear?: PathClearPredicate,
): boolean {
  if (!isSegmentClear) {
    return true;
  }
  const ep = getVehicleEndpointsForEdge(edge, from, to);
  return isSegmentClear(ep.start.x, ep.start.z, ep.end.x, ep.end.z, 'vehicle');
}

function isPedestrianSideClear(
  edge: RoadEdge,
  from: RoadNode,
  to: RoadNode,
  side: -1 | 1,
  isSegmentClear?: PathClearPredicate,
): boolean {
  if (!isSegmentClear) {
    return true;
  }
  const ep = getPedestrianEndpointsForEdge(edge, from, to, side);
  return isSegmentClear(ep.start.x, ep.start.z, ep.end.x, ep.end.z, 'pedestrian');
}

export interface PlannedRoute {
  goalNodeId: string;
  routeQueue: string[];
}

/**
 * Computes a goal-directed multi-hop route via BFS over connected, legal,
 * obstacle-free road edges so actors pursue meaningful destinations rather than
 * spinning on single edges or reversing into one-way streets.
 */
export function planRouteFromNode(
  roadGraph: RoadGraph,
  startNodeId: string,
  actorKind: ActorPathKind,
  rng: () => number = Math.random,
  options: {
    excludeEdgeId?: string;
    isSegmentClear?: PathClearPredicate;
    maxHops?: number;
  } = {},
): PlannedRoute | null {
  const startNode = roadGraph.getNode(startNodeId);
  if (!startNode) {
    return null;
  }

  const maxHops = options.maxHops ?? MAX_ROUTE_PLAN_HOPS;
  const parentOf = new Map<string, string>();
  const depthOf = new Map<string, number>();
  depthOf.set(startNodeId, 0);

  const bfsQueue: string[] = [startNodeId];
  const reachableMultiHop: string[] = [];
  const reachableOneHop: string[] = [];

  for (let head = 0; head < bfsQueue.length; head++) {
    const currId = bfsQueue[head];
    const currNode = roadGraph.getNode(currId);
    const currDepth = depthOf.get(currId) ?? 0;
    if (!currNode || currDepth >= maxHops) {
      continue;
    }

    const rawEdges = roadGraph.getConnectedEdges(currId);
    let edges =
      actorKind === 'vehicle' ? filterLegalVehicleEdges(currId, rawEdges) : rawEdges;

    if (currDepth === 0 && options.excludeEdgeId) {
      const nonReverse = edges.filter((e) => e.id !== options.excludeEdgeId);
      if (nonReverse.length > 0) {
        edges = nonReverse;
      }
    }

    for (const edge of edges) {
      const nextId = otherEndpointId(edge, currId);
      if (depthOf.has(nextId)) {
        continue;
      }
      const nextNode = roadGraph.getNode(nextId);
      if (!nextNode) {
        continue;
      }

      if (actorKind === 'vehicle') {
        if (!isVehicleEdgeClear(edge, currNode, nextNode, options.isSegmentClear)) {
          continue;
        }
      } else {
        const leftOk = isPedestrianSideClear(edge, currNode, nextNode, -1, options.isSegmentClear);
        const rightOk = isPedestrianSideClear(edge, currNode, nextNode, 1, options.isSegmentClear);
        if (!leftOk && !rightOk) {
          continue;
        }
      }

      const nextDepth = currDepth + 1;
      depthOf.set(nextId, nextDepth);
      parentOf.set(nextId, currId);
      bfsQueue.push(nextId);

      if (nextDepth >= 2) {
        reachableMultiHop.push(nextId);
      } else {
        reachableOneHop.push(nextId);
      }
    }
  }

  // If excluding the reverse edge yielded zero clear paths on a two-way dead end,
  // allow reversing cleanly along the incoming edge as a last resort.
  if (
    reachableMultiHop.length === 0 &&
    reachableOneHop.length === 0 &&
    options.excludeEdgeId
  ) {
    return planRouteFromNode(roadGraph, startNodeId, actorKind, rng, {
      isSegmentClear: options.isSegmentClear,
      maxHops,
    });
  }

  const candidates =
    reachableMultiHop.length > 0 ? reachableMultiHop : reachableOneHop;
  if (candidates.length === 0) {
    return null;
  }

  const chosenGoal = candidates[Math.floor(rng() * candidates.length)];
  const reversedPath: string[] = [];
  let trace: string | undefined = chosenGoal;
  while (trace && trace !== startNodeId) {
    reversedPath.push(trace);
    trace = parentOf.get(trace);
  }
  reversedPath.reverse();
  if (reversedPath.length === 0) {
    return null;
  }

  return {
    goalNodeId: chosenGoal,
    routeQueue: reversedPath,
  };
}

function getNearbyNodesSorted(
  roadGraph: RoadGraph,
  probePos: { x: number; z: number },
  maxDist: number,
): RoadNode[] {
  const seen = new Set<string>();
  const nodes: Array<{ node: RoadNode; distSq: number }> = [];
  const maxDistSq = maxDist * maxDist;

  for (const seg of roadGraph.getRenderSegments()) {
    for (const n of [seg.from, seg.to]) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      const dx = n.x - probePos.x;
      const dz = n.z - probePos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 <= maxDistSq) {
        nodes.push({ node: n, distSq: d2 });
      }
    }
  }

  if (nodes.length === 0) {
    const nearest = roadGraph.getNearestIntersection(probePos, maxDist);
    if (nearest) {
      return [nearest];
    }
  }

  nodes.sort((a, b) => a.distSq - b.distSq);
  return nodes.map((entry) => entry.node);
}

/**
 * Creates a deterministic or randomized pedestrian state anchored to an existing road edge.
 */
export function createPedestrianNavState(
  edge: RoadEdge,
  fromNode: RoadNode,
  toNode: RoadNode,
  side: -1 | 1,
  speed: number,
  initialProgress = 0,
): PedestrianNavState {
  const clampedSpeed = Math.max(
    PEDESTRIAN_MIN_SPEED,
    Math.min(PEDESTRIAN_MAX_SPEED, speed),
  );
  const endpoints = getPedestrianEndpointsForEdge(edge, fromNode, toNode, side);
  const t = Math.max(0, Math.min(1, initialProgress));
  const position: NavVec3 = {
    x: endpoints.start.x + (endpoints.end.x - endpoints.start.x) * t,
    y: PEDESTRIAN_CENTER_Y,
    z: endpoints.start.z + (endpoints.end.z - endpoints.start.z) * t,
  };

  return {
    mode: 'sidewalk',
    edgeId: edge.id,
    fromNodeId: fromNode.id,
    toNodeId: toNode.id,
    side,
    targetEdgeId: edge.id,
    targetFromNodeId: fromNode.id,
    targetToNodeId: toNode.id,
    targetSide: side,
    fromPos: endpoints.start,
    toPos: endpoints.end,
    segmentLength: endpoints.length,
    segmentProgress: t,
    speed: clampedSpeed,
    position,
    yaw: computeYaw(endpoints.start, endpoints.end),
    blocked: false,
  };
}

export function spawnPedestrianNavNear(
  roadGraph: RoadGraph,
  probePos: { x: number; z: number },
  maxDist: number,
  rng: () => number = Math.random,
  isSegmentClear?: PathClearPredicate,
): PedestrianNavState | null {
  const candidateNodes = getNearbyNodesSorted(roadGraph, probePos, maxDist);
  for (const node of candidateNodes) {
    const edges = roadGraph.getConnectedEdges(node.id);
    if (edges.length === 0) {
      continue;
    }

    const startIdx = Math.floor(rng() * edges.length);
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[(startIdx + i) % edges.length];
      const toId = otherEndpointId(edge, node.id);
      const toNode = roadGraph.getNode(toId);
      if (!toNode) {
        continue;
      }

      const preferredSide: -1 | 1 = rng() < 0.5 ? -1 : 1;
      const otherSide: -1 | 1 = preferredSide === 1 ? -1 : 1;
      const chosenSide = isPedestrianSideClear(edge, node, toNode, preferredSide, isSegmentClear)
        ? preferredSide
        : isPedestrianSideClear(edge, node, toNode, otherSide, isSegmentClear)
          ? otherSide
          : null;

      if (chosenSide === null) {
        continue;
      }

      const speed =
        PEDESTRIAN_MIN_SPEED +
        rng() * (PEDESTRIAN_MAX_SPEED - PEDESTRIAN_MIN_SPEED);
      const state = createPedestrianNavState(edge, node, toNode, chosenSide, speed, 0);
      const planned = planRouteFromNode(roadGraph, toNode.id, 'pedestrian', rng, {
        excludeEdgeId: edge.id,
        isSegmentClear,
      });
      if (planned) {
        state.goalNodeId = planned.goalNodeId;
        state.routeQueue = planned.routeQueue;
      }
      return state;
    }
  }

  return null;
}

function transitionPedestrianToTarget(
  state: PedestrianNavState,
  nextEdge: RoadEdge,
  nextFrom: RoadNode,
  nextTo: RoadNode,
  nextSide: -1 | 1,
): void {
  const endpoints = getPedestrianEndpointsForEdge(nextEdge, nextFrom, nextTo, nextSide);
  const connectorDist = distanceXZ(state.position, endpoints.start);

  state.blocked = false;

  if (connectorDist <= CORNER_SNAP_EPSILON) {
    state.mode = 'sidewalk';
    state.edgeId = nextEdge.id;
    state.fromNodeId = nextFrom.id;
    state.toNodeId = nextTo.id;
    state.side = nextSide;
    state.targetEdgeId = nextEdge.id;
    state.targetFromNodeId = nextFrom.id;
    state.targetToNodeId = nextTo.id;
    state.targetSide = nextSide;
    state.fromPos = endpoints.start;
    state.toPos = endpoints.end;
    state.segmentLength = endpoints.length;
    state.segmentProgress = 0;
    state.position = { ...endpoints.start };
    state.yaw = computeYaw(endpoints.start, endpoints.end, state.yaw);
    return;
  }

  state.mode = 'connector';
  state.targetEdgeId = nextEdge.id;
  state.targetFromNodeId = nextFrom.id;
  state.targetToNodeId = nextTo.id;
  state.targetSide = nextSide;
  state.fromPos = { ...state.position };
  state.toPos = { ...endpoints.start };
  state.segmentLength = connectorDist;
  state.segmentProgress = 0;
  state.yaw = computeYaw(state.fromPos, state.toPos, state.yaw);
}

function chooseSideAtJunction(
  currentPos: NavVec3,
  nextEdge: RoadEdge,
  nextFrom: RoadNode,
  nextTo: RoadNode,
  rng: () => number,
  isSegmentClear?: PathClearPredicate,
): -1 | 1 | null {
  const leftOk = isPedestrianSideClear(nextEdge, nextFrom, nextTo, -1, isSegmentClear);
  const rightOk = isPedestrianSideClear(nextEdge, nextFrom, nextTo, 1, isSegmentClear);
  if (!leftOk && !rightOk) {
    return null;
  }
  if (leftOk && !rightOk) return -1;
  if (!leftOk && rightOk) return 1;

  const leftStart = getPedestrianEndpointsForEdge(nextEdge, nextFrom, nextTo, -1).start;
  const rightStart = getPedestrianEndpointsForEdge(nextEdge, nextFrom, nextTo, 1).start;
  const distLeft = distanceXZ(currentPos, leftStart);
  const distRight = distanceXZ(currentPos, rightStart);

  const closerSide: -1 | 1 = distLeft <= distRight ? -1 : 1;
  const fartherSide: -1 | 1 = closerSide === 1 ? -1 : 1;

  return rng() < 0.75 ? closerSide : fartherSide;
}

function advancePedestrianAtArrival(
  state: PedestrianNavState,
  roadGraph: RoadGraph,
  rng: () => number,
  isSegmentClear?: PathClearPredicate,
): NavStepResult {
  if (state.mode === 'connector') {
    const nextFrom = roadGraph.getNode(state.targetFromNodeId);
    const nextTo = roadGraph.getNode(state.targetToNodeId);
    const edge =
      nextFrom && nextTo
        ? getEdgeByIdBetween(roadGraph, state.targetEdgeId, nextFrom.id, nextTo.id)
        : null;
    if (!nextFrom || !nextTo || !edge) {
      return replanPedestrianNav(state, roadGraph, rng, isSegmentClear) ? 'active' : 'invalid';
    }

    if (!isPedestrianSideClear(edge, nextFrom, nextTo, state.targetSide, isSegmentClear)) {
      if (replanPedestrianNav(state, roadGraph, rng, isSegmentClear)) {
        return 'active';
      }
      state.blocked = true;
      return 'stopped';
    }

    const endpoints = getPedestrianEndpointsForEdge(edge, nextFrom, nextTo, state.targetSide);
    state.mode = 'sidewalk';
    state.edgeId = state.targetEdgeId;
    state.fromNodeId = nextFrom.id;
    state.toNodeId = nextTo.id;
    state.side = state.targetSide;
    state.fromPos = endpoints.start;
    state.toPos = endpoints.end;
    state.segmentLength = endpoints.length;
    state.segmentProgress = 0;
    state.position = { ...endpoints.start };
    state.yaw = computeYaw(endpoints.start, endpoints.end, state.yaw);
    state.blocked = false;
    return 'active';
  }

  const arrivalNode = roadGraph.getNode(state.toNodeId);
  if (!arrivalNode) {
    return replanPedestrianNav(state, roadGraph, rng, isSegmentClear) ? 'active' : 'invalid';
  }

  const edges = roadGraph.getConnectedEdges(arrivalNode.id);
  if (edges.length === 0) {
    return 'invalid';
  }

  // Follow planned multi-hop route if still valid and clear
  while (state.routeQueue && state.routeQueue.length > 0) {
    const plannedNextId = state.routeQueue[0];
    const plannedEdge = edges.find((e) => otherEndpointId(e, arrivalNode.id) === plannedNextId);
    const plannedTo = plannedEdge ? roadGraph.getNode(plannedNextId) : null;
    if (plannedEdge && plannedTo) {
      const nextSide = chooseSideAtJunction(
        state.position,
        plannedEdge,
        arrivalNode,
        plannedTo,
        rng,
        isSegmentClear,
      );
      if (nextSide !== null) {
        const ep = getPedestrianEndpointsForEdge(plannedEdge, arrivalNode, plannedTo, nextSide);
        if (
          !isSegmentClear ||
          isSegmentClear(state.position.x, state.position.z, ep.start.x, ep.start.z, 'pedestrian') ||
          distanceXZ(state.position, ep.start) <= CORNER_SNAP_EPSILON
        ) {
          state.routeQueue.shift();
          transitionPedestrianToTarget(state, plannedEdge, arrivalNode, plannedTo, nextSide);
          return 'active';
        }
      }
    }
    // Planned hop invalidated or blocked; clear stale route and replan below
    state.routeQueue = undefined;
    state.goalNodeId = undefined;
    break;
  }

  const continuations = edges.filter((e) => e.id !== state.edgeId);
  if (continuations.length > 0) {
    // Replan a multi-hop route avoiding immediate U-turn when clear continuations exist
    const planned = planRouteFromNode(roadGraph, arrivalNode.id, 'pedestrian', rng, {
      excludeEdgeId: state.edgeId,
      isSegmentClear,
    });
    if (planned && planned.routeQueue.length > 0) {
      const nextNodeId = planned.routeQueue[0];
      const nextEdge = continuations.find((e) => otherEndpointId(e, arrivalNode.id) === nextNodeId) ??
        edges.find((e) => otherEndpointId(e, arrivalNode.id) === nextNodeId);
      const nextTo = roadGraph.getNode(nextNodeId);
      if (nextEdge && nextTo) {
        const nextSide = chooseSideAtJunction(
          state.position,
          nextEdge,
          arrivalNode,
          nextTo,
          rng,
          isSegmentClear,
        );
        if (nextSide !== null) {
          planned.routeQueue.shift();
          state.goalNodeId = planned.goalNodeId;
          state.routeQueue = planned.routeQueue;
          transitionPedestrianToTarget(state, nextEdge, arrivalNode, nextTo, nextSide);
          return 'active';
        }
      }
    }

    // Direct continuation fallback over clear edges
    const startIdx = Math.floor(rng() * continuations.length);
    for (let i = 0; i < continuations.length; i++) {
      const nextEdge = continuations[(startIdx + i) % continuations.length];
      const nextTo = roadGraph.getNode(otherEndpointId(nextEdge, arrivalNode.id));
      if (!nextTo) continue;
      const nextSide = chooseSideAtJunction(
        state.position,
        nextEdge,
        arrivalNode,
        nextTo,
        rng,
        isSegmentClear,
      );
      if (nextSide !== null) {
        transitionPedestrianToTarget(state, nextEdge, arrivalNode, nextTo, nextSide);
        return 'active';
      }
    }
  }

  // Dead end or all continuations blocked: safely reverse along clear side of incoming edge
  const incomingEdge = edges[0];
  const prevNode = roadGraph.getNode(otherEndpointId(incomingEdge, arrivalNode.id));
  if (!prevNode) {
    return 'invalid';
  }

  const reverseSide: -1 | 1 = state.side === 1 ? -1 : 1;
  const fallbackSide: -1 | 1 = state.side;
  const chosenReverse = isPedestrianSideClear(
    incomingEdge,
    arrivalNode,
    prevNode,
    reverseSide,
    isSegmentClear,
  )
    ? reverseSide
    : isPedestrianSideClear(incomingEdge, arrivalNode, prevNode, fallbackSide, isSegmentClear)
      ? fallbackSide
      : null;

  if (chosenReverse === null) {
    state.blocked = true;
    return 'stopped';
  }

  transitionPedestrianToTarget(state, incomingEdge, arrivalNode, prevNode, chosenReverse);
  return 'active';
}

function tryFindSurvivingNode(
  state: PedestrianNavState,
  roadGraph: RoadGraph,
): RoadNode | null {
  const candidates =
    state.mode === 'sidewalk'
      ? [state.fromNodeId, state.toNodeId]
      : [state.targetFromNodeId, state.fromNodeId, state.toNodeId];

  let bestNode: RoadNode | null = null;
  let bestDist = REPLAN_MAX_NODE_DIST;

  for (const nodeId of candidates) {
    const node = roadGraph.getNode(nodeId);
    if (!node) {
      continue;
    }
    if (roadGraph.getConnectedEdges(node.id).length === 0) {
      continue;
    }
    const dist = distanceXZ(state.position, { x: node.x, y: state.position.y, z: node.z });
    if (dist <= bestDist) {
      bestDist = dist;
      bestNode = node;
    }
  }

  return bestNode;
}

/**
 * Replans a pedestrian onto an active connected sidewalk if the pedestrian is still
 * physically inside a loaded chunk with remaining edges. Returns `false` when the
 * underlying road chunk or all nearby edges have been removed.
 */
export function replanPedestrianNav(
  state: PedestrianNavState,
  roadGraph: RoadGraph,
  rng: () => number = Math.random,
  isSegmentClear?: PathClearPredicate,
): boolean {
  const survivingNode = tryFindSurvivingNode(state, roadGraph);
  if (!survivingNode) {
    return false;
  }

  const edges = roadGraph.getConnectedEdges(survivingNode.id);
  if (edges.length === 0) {
    return false;
  }

  const startIdx = Math.floor(rng() * edges.length);
  for (let i = 0; i < edges.length; i++) {
    const nextEdge = edges[(startIdx + i) % edges.length];
    const nextTo = roadGraph.getNode(otherEndpointId(nextEdge, survivingNode.id));
    if (!nextTo) {
      continue;
    }

    const leftEp = getPedestrianEndpointsForEdge(nextEdge, survivingNode, nextTo, -1);
    const rightEp = getPedestrianEndpointsForEdge(nextEdge, survivingNode, nextTo, 1);
    const closerSide: -1 | 1 =
      distanceXZ(state.position, leftEp.start) <= distanceXZ(state.position, rightEp.start)
        ? -1
        : 1;
    const otherSide: -1 | 1 = closerSide === 1 ? -1 : 1;

    const chosenSide = isPedestrianSideClear(nextEdge, survivingNode, nextTo, closerSide, isSegmentClear)
      ? closerSide
      : isPedestrianSideClear(nextEdge, survivingNode, nextTo, otherSide, isSegmentClear)
        ? otherSide
        : null;

    if (chosenSide === null) {
      continue;
    }

    const planned = planRouteFromNode(roadGraph, nextTo.id, 'pedestrian', rng, {
      excludeEdgeId: nextEdge.id,
      isSegmentClear,
    });
    state.goalNodeId = planned?.goalNodeId;
    state.routeQueue = planned?.routeQueue;

    transitionPedestrianToTarget(state, nextEdge, survivingNode, nextTo, chosenSide);
    return true;
  }

  return false;
}

/**
 * Validates against `roadGraph` and advances the pedestrian along its current
 * sidewalk or junction connector at `state.speed` m/s.
 */
export function stepPedestrianNav(
  state: PedestrianNavState,
  dt: number,
  roadGraph: RoadGraph,
  rng: () => number = Math.random,
  isSegmentClear?: PathClearPredicate,
): NavStepResult {
  if (state.mode === 'sidewalk') {
    if (!edgeExistsBetween(roadGraph, state.edgeId, state.fromNodeId, state.toNodeId)) {
      if (!replanPedestrianNav(state, roadGraph, rng, isSegmentClear)) {
        return 'invalid';
      }
    }
  } else {
    if (
      !edgeExistsBetween(
        roadGraph,
        state.targetEdgeId,
        state.targetFromNodeId,
        state.targetToNodeId,
      )
    ) {
      if (!replanPedestrianNav(state, roadGraph, rng, isSegmentClear)) {
        return 'invalid';
      }
    }
  }

  if (state.blocked) {
    if (state.segmentProgress >= 1 - 1e-4) {
      return advancePedestrianAtArrival(state, roadGraph, rng, isSegmentClear);
    }
    return 'stopped';
  }

  if (!Number.isFinite(dt) || dt <= 0) {
    return 'active';
  }

  let remainingDist = state.speed * dt;
  let guard = 0;

  while (remainingDist > 0 && guard < 4) {
    guard++;
    const segLen = Math.max(0.001, state.segmentLength);
    const distLeft = Math.max(0, (1 - state.segmentProgress) * segLen);

    if (remainingDist < distLeft) {
      state.segmentProgress += remainingDist / segLen;
      remainingDist = 0;
      break;
    }

    remainingDist -= distLeft;
    state.segmentProgress = 1;
    state.position = { ...state.toPos };

    const arrivalStatus = advancePedestrianAtArrival(state, roadGraph, rng, isSegmentClear);
    if (arrivalStatus === 'invalid') {
      return 'invalid';
    }
    if (arrivalStatus === 'stopped') {
      return 'stopped';
    }
  }

  const t = Math.max(0, Math.min(1, state.segmentProgress));
  state.position = {
    x: state.fromPos.x + (state.toPos.x - state.fromPos.x) * t,
    y: PEDESTRIAN_CENTER_Y,
    z: state.fromPos.z + (state.toPos.z - state.fromPos.z) * t,
  };
  state.yaw = computeYaw(state.fromPos, state.toPos, state.yaw);

  return 'active';
}

/**
 * Creates an AI vehicle navigation state anchored to an existing road edge.
 */
export function createVehicleNavState(
  edge: RoadEdge,
  fromNode: RoadNode,
  toNode: RoadNode,
  speed: number,
  initialProgress = 0,
): VehicleNavState {
  const endpoints = getVehicleEndpointsForEdge(edge, fromNode, toNode);
  const t = Math.max(0, Math.min(1, initialProgress));
  const position: NavVec3 = {
    x: endpoints.start.x + (endpoints.end.x - endpoints.start.x) * t,
    y: AI_VEHICLE_CENTER_Y,
    z: endpoints.start.z + (endpoints.end.z - endpoints.start.z) * t,
  };

  return {
    mode: 'lane',
    edgeId: edge.id,
    fromNodeId: fromNode.id,
    toNodeId: toNode.id,
    targetEdgeId: edge.id,
    targetFromNodeId: fromNode.id,
    targetToNodeId: toNode.id,
    fromPos: endpoints.start,
    toPos: endpoints.end,
    segmentLength: endpoints.length,
    segmentProgress: t,
    speed: Math.max(AI_VEHICLE_MIN_SPEED, speed),
    position,
    yaw: computeYaw(endpoints.start, endpoints.end),
    blocked: false,
  };
}

export function spawnVehicleNavNear(
  roadGraph: RoadGraph,
  probePos: { x: number; z: number },
  maxDist: number,
  maxSpeed: number,
  rng: () => number = Math.random,
  isSegmentClear?: PathClearPredicate,
): VehicleNavState | null {
  const candidateNodes = getNearbyNodesSorted(roadGraph, probePos, maxDist);

  for (const node of candidateNodes) {
    const edges = filterLegalVehicleEdges(
      node.id,
      roadGraph.getConnectedEdges(node.id),
    );
    if (edges.length === 0) {
      continue;
    }

    const startIdx = Math.floor(rng() * edges.length);
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[(startIdx + i) % edges.length];
      const toNode = roadGraph.getNode(otherEndpointId(edge, node.id));
      if (!toNode) {
        continue;
      }
      if (!isVehicleEdgeClear(edge, node, toNode, isSegmentClear)) {
        continue;
      }

      const effectiveMax = Math.min(maxSpeed, edge.speedLimit > 0 ? edge.speedLimit : maxSpeed);
      const cappedMax = Math.max(AI_VEHICLE_MIN_SPEED, effectiveMax);
      const speedRange = Math.max(0, cappedMax - AI_VEHICLE_MIN_SPEED);
      const speed = AI_VEHICLE_MIN_SPEED + rng() * speedRange;

      const state = createVehicleNavState(edge, node, toNode, speed, 0);
      const planned = planRouteFromNode(roadGraph, toNode.id, 'vehicle', rng, {
        excludeEdgeId: edge.id,
        isSegmentClear,
      });
      if (planned) {
        state.goalNodeId = planned.goalNodeId;
        state.routeQueue = planned.routeQueue;
      }
      return state;
    }
  }

  return null;
}

function transitionVehicleToEdge(
  state: VehicleNavState,
  nextEdge: RoadEdge,
  fromNode: RoadNode,
  toNode: RoadNode,
  maxSpeed: number,
): void {
  const endpoints = getVehicleEndpointsForEdge(nextEdge, fromNode, toNode);
  const connectorDist = distanceXZ(state.position, endpoints.start);
  const targetMax = Math.min(maxSpeed, nextEdge.speedLimit > 0 ? nextEdge.speedLimit : maxSpeed);
  state.speed = Math.max(AI_VEHICLE_MIN_SPEED, Math.min(state.speed || targetMax, targetMax));
  state.blocked = false;

  if (connectorDist <= CORNER_SNAP_EPSILON) {
    state.mode = 'lane';
    state.edgeId = nextEdge.id;
    state.fromNodeId = fromNode.id;
    state.toNodeId = toNode.id;
    state.targetEdgeId = nextEdge.id;
    state.targetFromNodeId = fromNode.id;
    state.targetToNodeId = toNode.id;
    state.fromPos = endpoints.start;
    state.toPos = endpoints.end;
    state.segmentLength = endpoints.length;
    state.segmentProgress = 0;
    state.position = { ...endpoints.start };
    state.yaw = computeYaw(endpoints.start, endpoints.end, state.yaw);
    return;
  }

  state.mode = 'connector';
  state.targetEdgeId = nextEdge.id;
  state.targetFromNodeId = fromNode.id;
  state.targetToNodeId = toNode.id;
  state.fromPos = { ...state.position };
  state.toPos = { ...endpoints.start };
  state.segmentLength = connectorDist;
  state.segmentProgress = 0;
  state.yaw = computeYaw(state.fromPos, state.toPos, state.yaw);
}

function advanceVehicleAtArrival(
  state: VehicleNavState,
  roadGraph: RoadGraph,
  rng: () => number,
  isSegmentClear?: PathClearPredicate,
  maxSpeed = 14,
): NavStepResult {
  if (state.mode === 'connector') {
    const nextFrom = roadGraph.getNode(state.targetFromNodeId);
    const nextTo = roadGraph.getNode(state.targetToNodeId);
    const edge =
      nextFrom && nextTo
        ? getEdgeByIdBetween(roadGraph, state.targetEdgeId, nextFrom.id, nextTo.id)
        : null;
    if (!nextFrom || !nextTo || !edge) {
      return replanVehicleNav(state, roadGraph, rng, isSegmentClear, maxSpeed)
        ? 'active'
        : 'invalid';
    }

    if (!isVehicleEdgeClear(edge, nextFrom, nextTo, isSegmentClear)) {
      state.blocked = true;
      state.speed = 0;
      return 'stopped';
    }

    const endpoints = getVehicleEndpointsForEdge(edge, nextFrom, nextTo);
    state.mode = 'lane';
    state.edgeId = state.targetEdgeId;
    state.fromNodeId = nextFrom.id;
    state.toNodeId = nextTo.id;
    state.fromPos = endpoints.start;
    state.toPos = endpoints.end;
    state.segmentLength = endpoints.length;
    state.segmentProgress = 0;
    state.position = { ...endpoints.start };
    state.yaw = computeYaw(endpoints.start, endpoints.end, state.yaw);
    state.blocked = false;
    return 'active';
  }

  const arrivalNode = roadGraph.getNode(state.toNodeId);
  if (!arrivalNode) {
    return 'invalid';
  }

  const legalEdges = filterLegalVehicleEdges(
    arrivalNode.id,
    roadGraph.getConnectedEdges(arrivalNode.id),
  );
  if (legalEdges.length === 0) {
    // Reached a legal one-way dead-end sink: stop gracefully without driving wrong-way or vanishing
    state.blocked = true;
    state.speed = 0;
    return 'stopped';
  }

  // Follow planned multi-hop route if still valid & obstacle-free
  while (state.routeQueue && state.routeQueue.length > 0) {
    const plannedNextId = state.routeQueue[0];
    const plannedEdge = legalEdges.find((e) => otherEndpointId(e, arrivalNode.id) === plannedNextId);
    const plannedTo = plannedEdge ? roadGraph.getNode(plannedNextId) : null;
    if (plannedEdge && plannedTo && isVehicleEdgeClear(plannedEdge, arrivalNode, plannedTo, isSegmentClear)) {
      state.routeQueue.shift();
      transitionVehicleToEdge(state, plannedEdge, arrivalNode, plannedTo, maxSpeed);
      return 'active';
    }
    state.routeQueue = undefined;
    state.goalNodeId = undefined;
    break;
  }

  // Plan a new multi-hop destination avoiding pointless U-turns whenever possible
  const planned = planRouteFromNode(roadGraph, arrivalNode.id, 'vehicle', rng, {
    excludeEdgeId: state.edgeId,
    isSegmentClear,
  });
  if (planned && planned.routeQueue.length > 0) {
    const nextNodeId = planned.routeQueue[0];
    const nextEdge = legalEdges.find((e) => otherEndpointId(e, arrivalNode.id) === nextNodeId);
    const nextTo = roadGraph.getNode(nextNodeId);
    if (nextEdge && nextTo) {
      planned.routeQueue.shift();
      state.goalNodeId = planned.goalNodeId;
      state.routeQueue = planned.routeQueue;
      transitionVehicleToEdge(state, nextEdge, arrivalNode, nextTo, maxSpeed);
      return 'active';
    }
  }

  // Fallback directly over legal clear edges (non-reverse first, then reverse if two-way)
  const continuations = legalEdges.filter((e) => e.id !== state.edgeId);
  const pools = continuations.length > 0 ? [continuations, [legalEdges.find((e) => e.id === state.edgeId)!].filter(Boolean)] : [legalEdges];

  for (const pool of pools) {
    if (pool.length === 0) continue;
    const startIdx = Math.floor(rng() * pool.length);
    for (let i = 0; i < pool.length; i++) {
      const nextEdge = pool[(startIdx + i) % pool.length];
      const nextTo = roadGraph.getNode(otherEndpointId(nextEdge, arrivalNode.id));
      if (!nextTo) continue;
      if (!isVehicleEdgeClear(nextEdge, arrivalNode, nextTo, isSegmentClear)) continue;
      transitionVehicleToEdge(state, nextEdge, arrivalNode, nextTo, maxSpeed);
      return 'active';
    }
  }

  // All legal exits are currently obstructed: stop cleanly without colliding or breaking one-way rules
  state.blocked = true;
  state.speed = 0;
  return 'stopped';
}

/**
 * Replans an active or stopped vehicle onto a clear legal outgoing lane when its
 * current target edge unloaded or became blocked. Returns `false` if no valid loaded
 * node remains nearby.
 */
export function replanVehicleNav(
  state: VehicleNavState,
  roadGraph: RoadGraph,
  rng: () => number = Math.random,
  isSegmentClear?: PathClearPredicate,
  maxSpeed = 14,
): boolean {
  const candidates =
    state.mode === 'lane'
      ? [state.fromNodeId, state.toNodeId]
      : [state.targetFromNodeId, state.fromNodeId, state.toNodeId];

  let survivingNode: RoadNode | null = null;
  let bestDist = REPLAN_MAX_NODE_DIST;

  for (const nodeId of candidates) {
    const node = roadGraph.getNode(nodeId);
    if (!node) continue;
    if (filterLegalVehicleEdges(node.id, roadGraph.getConnectedEdges(node.id)).length === 0) {
      continue;
    }
    const dist = distanceXZ(state.position, { x: node.x, y: state.position.y, z: node.z });
    if (dist <= bestDist) {
      bestDist = dist;
      survivingNode = node;
    }
  }

  if (!survivingNode) {
    return false;
  }

  const legal = filterLegalVehicleEdges(
    survivingNode.id,
    roadGraph.getConnectedEdges(survivingNode.id),
  );
  const startIdx = Math.floor(rng() * legal.length);
  for (let i = 0; i < legal.length; i++) {
    const nextEdge = legal[(startIdx + i) % legal.length];
    if (nextEdge.id === state.edgeId && legal.length > 1) continue;
    const nextTo = roadGraph.getNode(otherEndpointId(nextEdge, survivingNode.id));
    if (!nextTo) continue;
    if (!isVehicleEdgeClear(nextEdge, survivingNode, nextTo, isSegmentClear)) continue;

    const planned = planRouteFromNode(roadGraph, nextTo.id, 'vehicle', rng, {
      excludeEdgeId: nextEdge.id,
      isSegmentClear,
    });
    state.goalNodeId = planned?.goalNodeId;
    state.routeQueue = planned?.routeQueue;
    transitionVehicleToEdge(state, nextEdge, survivingNode, nextTo, maxSpeed);
    return true;
  }

  return false;
}

export function stepVehicleNav(
  state: VehicleNavState,
  dt: number,
  roadGraph: RoadGraph,
  rng: () => number = Math.random,
  isSegmentClear?: PathClearPredicate,
  maxSpeed = 14,
): NavStepResult {
  const edgeAlive =
    state.mode === 'lane'
      ? edgeExistsBetween(roadGraph, state.edgeId, state.fromNodeId, state.toNodeId)
      : edgeExistsBetween(
          roadGraph,
          state.targetEdgeId,
          state.targetFromNodeId,
          state.targetToNodeId,
        );

  if (!edgeAlive) {
    if (!replanVehicleNav(state, roadGraph, rng, isSegmentClear, maxSpeed)) {
      return 'invalid';
    }
  }

  if (state.blocked) {
    if (state.segmentProgress >= 1 - 1e-4) {
      return advanceVehicleAtArrival(state, roadGraph, rng, isSegmentClear, maxSpeed);
    }
    return 'stopped';
  }

  if (!Number.isFinite(dt) || dt <= 0) {
    return 'active';
  }

  let remainingDist = state.speed * dt;
  let guard = 0;

  while (remainingDist > 0 && guard < 4) {
    guard++;
    const segLen = Math.max(0.001, state.segmentLength);
    const distLeft = Math.max(0, (1 - state.segmentProgress) * segLen);

    if (remainingDist < distLeft) {
      state.segmentProgress += remainingDist / segLen;
      remainingDist = 0;
      break;
    }

    remainingDist -= distLeft;
    state.segmentProgress = 1;
    state.position = { ...state.toPos };

    const arrivalStatus = advanceVehicleAtArrival(
      state,
      roadGraph,
      rng,
      isSegmentClear,
      maxSpeed,
    );
    if (arrivalStatus === 'invalid') {
      return 'invalid';
    }
    if (arrivalStatus === 'stopped') {
      return 'stopped';
    }
  }

  const t = Math.max(0, Math.min(1, state.segmentProgress));
  state.position = {
    x: state.fromPos.x + (state.toPos.x - state.fromPos.x) * t,
    y: AI_VEHICLE_CENTER_Y,
    z: state.fromPos.z + (state.toPos.z - state.fromPos.z) * t,
  };
  state.yaw = computeYaw(state.fromPos, state.toPos, state.yaw);

  return 'active';
}

/**
 * Finds the closest active legal RoadGraph driving lane within `maxLaneDist` of `position`
 * and constructs a `VehicleNavState` that smoothly rejoins the lane toward the edge's
 * end intersection without teleporting or violating one-way rules.
 */
export function findReturnVehicleNav(
  roadGraph: RoadGraph,
  position: { x: number; y: number; z: number },
  yaw: number,
  speed: number,
  maxLaneDist = 10,
  isSegmentClear?: PathClearPredicate,
): VehicleNavState | null {
  const nearestNode = roadGraph.getNearestIntersection(
    { x: position.x, z: position.z },
    150,
  );
  if (!nearestNode) {
    return null;
  }

  const edges = roadGraph.getConnectedEdges(nearestNode.id);
  if (edges.length === 0) {
    return null;
  }

  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);

  let bestScore = Number.POSITIVE_INFINITY;
  let bestCandidate: {
    edge: RoadEdge;
    from: RoadNode;
    to: RoadNode;
    endpoints: SegmentEndpoints;
    projT: number;
    laneDist: number;
  } | null = null;

  for (const edge of edges) {
    const otherId = otherEndpointId(edge, nearestNode.id);
    const otherNode = roadGraph.getNode(otherId);
    if (!otherNode) {
      continue;
    }

    const directions: Array<[RoadNode, RoadNode]> =
      edge.oneway
        ? [
            edge.fromId === nearestNode.id
              ? [nearestNode, otherNode]
              : [otherNode, nearestNode],
          ]
        : [
            [nearestNode, otherNode],
            [otherNode, nearestNode],
          ];

    for (const [from, to] of directions) {
      const endpoints = getVehicleEndpointsForEdge(edge, from, to);
      if (endpoints.length < 1e-3) {
        continue;
      }

      if (!isVehicleEdgeClear(edge, from, to, isSegmentClear)) {
        continue;
      }

      const sx = endpoints.end.x - endpoints.start.x;
      const sz = endpoints.end.z - endpoints.start.z;
      const lenSq = sx * sx + sz * sz;
      const t = Math.max(
        0,
        Math.min(
          1,
          ((position.x - endpoints.start.x) * sx +
            (position.z - endpoints.start.z) * sz) /
            lenSq,
        ),
      );

      const closestX = endpoints.start.x + sx * t;
      const closestZ = endpoints.start.z + sz * t;
      const laneDist = Math.hypot(position.x - closestX, position.z - closestZ);
      if (laneDist > maxLaneDist) {
        continue;
      }

      const dirLen = Math.hypot(sx, sz);
      const dot = (sx / dirLen) * fx + (sz / dirLen) * fz;
      const headingPenalty = (1 - dot) * 3.0;
      const score = laneDist + headingPenalty;

      if (score < bestScore) {
        bestScore = score;
        bestCandidate = {
          edge,
          from,
          to,
          endpoints,
          projT: t,
          laneDist,
        };
      }
    }
  }

  if (!bestCandidate) {
    return null;
  }

  const startPos: NavVec3 = {
    x: position.x,
    y: AI_VEHICLE_CENTER_Y,
    z: position.z,
  };
  const endPos = bestCandidate.endpoints.end;
  const distToEnd = distanceXZ(startPos, endPos);

  if (distToEnd < 3.0) {
    // Already right at the end intersection; pick a legal clear continuation edge from `to`.
    const legalPool = filterLegalVehicleEdges(
      bestCandidate.to.id,
      roadGraph.getConnectedEdges(bestCandidate.to.id),
    );
    const nonReverse = legalPool.filter((e) => e.id !== bestCandidate.edge.id);
    const pool = nonReverse.length > 0 ? nonReverse : legalPool;
    for (const chosen of pool) {
      const nextTo = roadGraph.getNode(otherEndpointId(chosen, bestCandidate.to.id));
      if (!nextTo) continue;
      if (!isVehicleEdgeClear(chosen, bestCandidate.to, nextTo, isSegmentClear)) continue;
      const nextEndpoints = getVehicleEndpointsForEdge(chosen, bestCandidate.to, nextTo);
      return {
        mode: 'lane',
        edgeId: chosen.id,
        fromNodeId: bestCandidate.to.id,
        toNodeId: nextTo.id,
        targetEdgeId: chosen.id,
        targetFromNodeId: bestCandidate.to.id,
        targetToNodeId: nextTo.id,
        fromPos: startPos,
        toPos: nextEndpoints.end,
        segmentLength: distanceXZ(startPos, nextEndpoints.end),
        segmentProgress: 0,
        speed: Math.max(AI_VEHICLE_MIN_SPEED, speed),
        position: startPos,
        yaw: computeYaw(startPos, nextEndpoints.end, yaw),
        blocked: false,
      };
    }
  }

  return {
    mode: 'lane',
    edgeId: bestCandidate.edge.id,
    fromNodeId: bestCandidate.from.id,
    toNodeId: bestCandidate.to.id,
    targetEdgeId: bestCandidate.edge.id,
    targetFromNodeId: bestCandidate.from.id,
    targetToNodeId: bestCandidate.to.id,
    fromPos: startPos,
    toPos: endPos,
    segmentLength: distToEnd,
    segmentProgress: 0,
    speed: Math.max(AI_VEHICLE_MIN_SPEED, speed),
    position: startPos,
    yaw: computeYaw(startPos, endPos, yaw),
    blocked: false,
  };
}
