import type { RoadEdge, RoadGraph, RoadNode } from '../data/RoadGraph.ts';

export const ROAD_WIDTH = 14;
export const SIDEWALK_WIDTH = 2.5;
export const SIDEWALK_OFFSET = ROAD_WIDTH * 0.5 + SIDEWALK_WIDTH * 0.5; // 8.25m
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
}

export type NavStepResult = 'active' | 'invalid';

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

function edgeExistsBetween(
  roadGraph: RoadGraph,
  edgeId: string,
  nodeAId: string,
  nodeBId: string,
): boolean {
  const nodeA = roadGraph.getNode(nodeAId);
  const nodeB = roadGraph.getNode(nodeBId);
  if (!nodeA || !nodeB) {
    return false;
  }
  return roadGraph.getConnectedEdges(nodeA.id).some((e) => e.id === edgeId);
}

function otherEndpointId(edge: RoadEdge, nodeId: string): string {
  return edge.fromId === nodeId ? edge.toId : edge.fromId;
}

function filterLegalVehicleEdges(nodeId: string, edges: RoadEdge[]): RoadEdge[] {
  const legal = edges.filter((e) => !e.oneway || e.fromId === nodeId);
  return legal.length > 0 ? legal : edges;
}

/**
 * Computes the world-space start and end points of a sidewalk segment running
 * parallel to `from -> to` on the specified side (`-1` left, `+1` right).
 * Corners are inset by `SIDEWALK_CORNER_INSET` so adjacent 90° turns share
 * identical corner coordinates and dead-end reversals share exact endpoints.
 */
export function computeSidewalkEndpoints(
  from: RoadNode,
  to: RoadNode,
  side: -1 | 1,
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
  const inset = Math.min(SIDEWALK_CORNER_INSET, len * 0.25);

  const start: NavVec3 = {
    x: from.x + ux * inset + px * SIDEWALK_OFFSET,
    y: PEDESTRIAN_CENTER_Y,
    z: from.z + uz * inset + pz * SIDEWALK_OFFSET,
  };
  const end: NavVec3 = {
    x: to.x - ux * inset + px * SIDEWALK_OFFSET,
    y: PEDESTRIAN_CENTER_Y,
    z: to.z - uz * inset + pz * SIDEWALK_OFFSET,
  };

  return {
    start,
    end,
    length: distanceXZ(start, end),
  };
}

/**
 * Computes the right-hand driving lane endpoints along `from -> to`.
 */
export function computeVehicleLaneEndpoints(
  from: RoadNode,
  to: RoadNode,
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
  // Right-hand lane relative to forward direction (ux, uz) in right-handed Y-up space.
  const rx = -uz;
  const rz = ux;
  const inset = Math.min(AI_VEHICLE_INTERSECTION_INSET, len * 0.25);

  const start: NavVec3 = {
    x: from.x + ux * inset + rx * AI_VEHICLE_LANE_OFFSET,
    y: AI_VEHICLE_CENTER_Y,
    z: from.z + uz * inset + rz * AI_VEHICLE_LANE_OFFSET,
  };
  const end: NavVec3 = {
    x: to.x - ux * inset + rx * AI_VEHICLE_LANE_OFFSET,
    y: AI_VEHICLE_CENTER_Y,
    z: to.z - uz * inset + rz * AI_VEHICLE_LANE_OFFSET,
  };

  return {
    start,
    end,
    length: distanceXZ(start, end),
  };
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
  const endpoints = computeSidewalkEndpoints(fromNode, toNode, side);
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
  };
}

export function spawnPedestrianNavNear(
  roadGraph: RoadGraph,
  probePos: { x: number; z: number },
  maxDist: number,
  rng: () => number = Math.random,
): PedestrianNavState | null {
  const node = roadGraph.getNearestIntersection(probePos, maxDist);
  if (!node) {
    return null;
  }

  const edges = roadGraph.getConnectedEdges(node.id);
  if (edges.length === 0) {
    return null;
  }

  const edge = edges[Math.floor(rng() * edges.length)];
  const toId = otherEndpointId(edge, node.id);
  const toNode = roadGraph.getNode(toId);
  if (!toNode) {
    return null;
  }

  const side: -1 | 1 = rng() < 0.5 ? -1 : 1;
  const speed =
    PEDESTRIAN_MIN_SPEED +
    rng() * (PEDESTRIAN_MAX_SPEED - PEDESTRIAN_MIN_SPEED);

  return createPedestrianNavState(edge, node, toNode, side, speed, 0);
}

function transitionPedestrianToTarget(
  state: PedestrianNavState,
  nextEdge: RoadEdge,
  nextFrom: RoadNode,
  nextTo: RoadNode,
  nextSide: -1 | 1,
): void {
  const endpoints = computeSidewalkEndpoints(nextFrom, nextTo, nextSide);
  const connectorDist = distanceXZ(state.position, endpoints.start);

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
  nextFrom: RoadNode,
  nextTo: RoadNode,
  rng: () => number,
): -1 | 1 {
  const leftStart = computeSidewalkEndpoints(nextFrom, nextTo, -1).start;
  const rightStart = computeSidewalkEndpoints(nextFrom, nextTo, 1).start;
  const distLeft = distanceXZ(currentPos, leftStart);
  const distRight = distanceXZ(currentPos, rightStart);

  const closerSide: -1 | 1 = distLeft <= distRight ? -1 : 1;
  const fartherSide: -1 | 1 = closerSide === 1 ? -1 : 1;

  // Prefer continuing along the same/adjacent corner (75%), occasionally cross street (25%).
  return rng() < 0.75 ? closerSide : fartherSide;
}

function advancePedestrianAtArrival(
  state: PedestrianNavState,
  roadGraph: RoadGraph,
  rng: () => number,
): NavStepResult {
  if (state.mode === 'connector') {
    const nextFrom = roadGraph.getNode(state.targetFromNodeId);
    const nextTo = roadGraph.getNode(state.targetToNodeId);
    if (
      !nextFrom ||
      !nextTo ||
      !edgeExistsBetween(roadGraph, state.targetEdgeId, nextFrom.id, nextTo.id)
    ) {
      return replanPedestrianNav(state, roadGraph, rng) ? 'active' : 'invalid';
    }

    const endpoints = computeSidewalkEndpoints(nextFrom, nextTo, state.targetSide);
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
    return 'active';
  }

  const arrivalNode = roadGraph.getNode(state.toNodeId);
  if (!arrivalNode) {
    return replanPedestrianNav(state, roadGraph, rng) ? 'active' : 'invalid';
  }

  const edges = roadGraph.getConnectedEdges(arrivalNode.id);
  if (edges.length === 0) {
    return 'invalid';
  }

  const continuations = edges.filter((e) => e.id !== state.edgeId);
  if (continuations.length > 0) {
    const nextEdge = continuations[Math.floor(rng() * continuations.length)];
    const nextToId = otherEndpointId(nextEdge, arrivalNode.id);
    const nextTo = roadGraph.getNode(nextToId);
    if (!nextTo) {
      return 'invalid';
    }
    const nextSide = chooseSideAtJunction(state.position, arrivalNode, nextTo, rng);
    transitionPedestrianToTarget(state, nextEdge, arrivalNode, nextTo, nextSide);
    return 'active';
  }

  // Dead end: only the incoming edge remains. Reverse along the opposite side of
  // the same physical sidewalk (its start matches our current corner exactly).
  const incomingEdge = edges[0];
  const prevNode = roadGraph.getNode(otherEndpointId(incomingEdge, arrivalNode.id));
  if (!prevNode) {
    return 'invalid';
  }

  const reverseSide: -1 | 1 = state.side === 1 ? -1 : 1;
  transitionPedestrianToTarget(state, incomingEdge, arrivalNode, prevNode, reverseSide);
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
): boolean {
  const survivingNode = tryFindSurvivingNode(state, roadGraph);
  if (!survivingNode) {
    return false;
  }

  const edges = roadGraph.getConnectedEdges(survivingNode.id);
  if (edges.length === 0) {
    return false;
  }

  const nextEdge = edges[Math.floor(rng() * edges.length)];
  const nextTo = roadGraph.getNode(otherEndpointId(nextEdge, survivingNode.id));
  if (!nextTo) {
    return false;
  }

  const leftStart = computeSidewalkEndpoints(survivingNode, nextTo, -1).start;
  const rightStart = computeSidewalkEndpoints(survivingNode, nextTo, 1).start;
  const side: -1 | 1 =
    distanceXZ(state.position, leftStart) <= distanceXZ(state.position, rightStart)
      ? -1
      : 1;

  transitionPedestrianToTarget(state, nextEdge, survivingNode, nextTo, side);
  return true;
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
): NavStepResult {
  if (state.mode === 'sidewalk') {
    if (!edgeExistsBetween(roadGraph, state.edgeId, state.fromNodeId, state.toNodeId)) {
      if (!replanPedestrianNav(state, roadGraph, rng)) {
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
      if (!replanPedestrianNav(state, roadGraph, rng)) {
        return 'invalid';
      }
    }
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

    const arrivalStatus = advancePedestrianAtArrival(state, roadGraph, rng);
    if (arrivalStatus === 'invalid') {
      return 'invalid';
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
  const endpoints = computeVehicleLaneEndpoints(fromNode, toNode);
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
  };
}

export function spawnVehicleNavNear(
  roadGraph: RoadGraph,
  probePos: { x: number; z: number },
  maxDist: number,
  maxSpeed: number,
  rng: () => number = Math.random,
): VehicleNavState | null {
  const node = roadGraph.getNearestIntersection(probePos, maxDist);
  if (!node) {
    return null;
  }

  const edges = filterLegalVehicleEdges(
    node.id,
    roadGraph.getConnectedEdges(node.id),
  );
  if (edges.length === 0) {
    return null;
  }

  const edge = edges[Math.floor(rng() * edges.length)];
  const toNode = roadGraph.getNode(otherEndpointId(edge, node.id));
  if (!toNode) {
    return null;
  }

  const speedRange = Math.max(0, maxSpeed - AI_VEHICLE_MIN_SPEED);
  const speed = AI_VEHICLE_MIN_SPEED + rng() * speedRange;
  return createVehicleNavState(edge, node, toNode, speed, 0);
}

function advanceVehicleAtArrival(
  state: VehicleNavState,
  roadGraph: RoadGraph,
  rng: () => number,
): NavStepResult {
  if (state.mode === 'connector') {
    const nextFrom = roadGraph.getNode(state.targetFromNodeId);
    const nextTo = roadGraph.getNode(state.targetToNodeId);
    if (
      !nextFrom ||
      !nextTo ||
      !edgeExistsBetween(roadGraph, state.targetEdgeId, nextFrom.id, nextTo.id)
    ) {
      return 'invalid';
    }

    const endpoints = computeVehicleLaneEndpoints(nextFrom, nextTo);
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
    return 'active';
  }

  const arrivalNode = roadGraph.getNode(state.toNodeId);
  if (!arrivalNode) {
    return 'invalid';
  }

  const edges = filterLegalVehicleEdges(
    arrivalNode.id,
    roadGraph.getConnectedEdges(arrivalNode.id),
  );
  if (edges.length === 0) {
    return 'invalid';
  }

  const continuations = edges.filter((e) => e.id !== state.edgeId);
  const pool = continuations.length > 0 ? continuations : edges;
  const nextEdge = pool[Math.floor(rng() * pool.length)];
  const nextTo = roadGraph.getNode(otherEndpointId(nextEdge, arrivalNode.id));
  if (!nextTo) {
    return 'invalid';
  }

  const endpoints = computeVehicleLaneEndpoints(arrivalNode, nextTo);
  const connectorDist = distanceXZ(state.position, endpoints.start);

  if (connectorDist <= CORNER_SNAP_EPSILON) {
    state.mode = 'lane';
    state.edgeId = nextEdge.id;
    state.fromNodeId = arrivalNode.id;
    state.toNodeId = nextTo.id;
    state.targetEdgeId = nextEdge.id;
    state.targetFromNodeId = arrivalNode.id;
    state.targetToNodeId = nextTo.id;
    state.fromPos = endpoints.start;
    state.toPos = endpoints.end;
    state.segmentLength = endpoints.length;
    state.segmentProgress = 0;
    state.position = { ...endpoints.start };
    state.yaw = computeYaw(endpoints.start, endpoints.end, state.yaw);
    return 'active';
  }

  state.mode = 'connector';
  state.targetEdgeId = nextEdge.id;
  state.targetFromNodeId = arrivalNode.id;
  state.targetToNodeId = nextTo.id;
  state.fromPos = { ...state.position };
  state.toPos = { ...endpoints.start };
  state.segmentLength = connectorDist;
  state.segmentProgress = 0;
  state.yaw = computeYaw(state.fromPos, state.toPos, state.yaw);
  return 'active';
}

export function stepVehicleNav(
  state: VehicleNavState,
  dt: number,
  roadGraph: RoadGraph,
  rng: () => number = Math.random,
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
    return 'invalid';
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

    if (advanceVehicleAtArrival(state, roadGraph, rng) === 'invalid') {
      return 'invalid';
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
 * Finds the closest active RoadGraph driving lane within `maxLaneDist` of `position`
 * and constructs a `VehicleNavState` that smoothly rejoins the lane toward the edge's
 * end intersection without teleporting. Returns `null` if no loaded road lane is nearby.
 */
export function findReturnVehicleNav(
  roadGraph: RoadGraph,
  position: { x: number; y: number; z: number },
  yaw: number,
  speed: number,
  maxLaneDist = 10,
): VehicleNavState | null {
  const nearestNode = roadGraph.getNearestIntersection(
    { x: position.x, z: position.z },
    80,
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
      const endpoints = computeVehicleLaneEndpoints(from, to);
      if (endpoints.length < 1e-3) {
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

      // Prefer lanes aligned with the vehicle's current heading when distances are similar.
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
    // Already right at the end intersection; pick a continuation edge from `to`.
    const nextEdges = roadGraph
      .getConnectedEdges(bestCandidate.to.id)
      .filter((e) => e.id !== bestCandidate.edge.id);
    const pool =
      nextEdges.length > 0
        ? nextEdges
        : roadGraph.getConnectedEdges(bestCandidate.to.id);
    if (pool.length === 0) {
      return null;
    }
    const chosen = pool[0];
    const nextTo = roadGraph.getNode(otherEndpointId(chosen, bestCandidate.to.id));
    if (!nextTo) {
      return null;
    }
    const nextEndpoints = computeVehicleLaneEndpoints(bestCandidate.to, nextTo);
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
    };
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
  };
}

