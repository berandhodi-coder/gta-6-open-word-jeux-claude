import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullEngine, Scene, Vector3 } from '@babylonjs/core';
import { TrafficAI } from '../src/ai/TrafficAI.ts';
import { spawnVehicleNavNear, stepVehicleNav } from '../src/ai/trafficNavigation.ts';
import { InputManager } from '../src/core/InputManager.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import {
  capturePreviousTransforms,
  createGameWorld,
  syncEcsToMeshes,
  syncPhysicsToEcs,
} from '../src/core/ecs.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import {
  OSM_ATLANTIC_OCEAN_POLYGON,
  OSM_BOUREGREG_RIVER_POLYGON,
  OSM_HASSAN_BUILDINGS,
  OSM_HASSAN_LANDMARKS,
  OSM_HASSAN_ROAD_EDGES,
  OSM_HASSAN_ROAD_NODES,
  OSM_RABAT_BUILDINGS,
  OSM_RABAT_LANDMARKS,
  OSM_RABAT_ROAD_EDGES,
  OSM_RABAT_ROAD_NODES,
  OSM_SOURCE_METADATA,
} from '../src/data/osm/rabatOsmData.ts';
import { Player } from '../src/player/Player.ts';
import { ThirdPersonCamera } from '../src/player/ThirdPersonCamera.ts';
import { Minimap } from '../src/ui/Minimap.ts';
import { Car } from '../src/vehicles/Car.ts';
import { createBasicScene } from '../src/world/BasicScene.ts';
import { ChunkManager } from '../src/world/ChunkManager.ts';
import { geoToWorld, getRabatZoneForChunk, worldToGeo } from '../src/world/rabatGeo.ts';
import {
  getOsmIncidentEdgesForChunk,
  getOsmNodesForChunk,
  getPlazaPerimeterBridgeTarget,
} from '../src/world/rabatOsmIndex.ts';
import {
  WATER_BED_Y,
  WATER_SURFACE_Y,
  getChunkWaterCoverage,
  getWaterBodyAt,
  isVerifiedOsmRoadChunk,
  isWaterAt,
  sampleTerrainAt,
} from '../src/world/rabatWater.ts';

function ensureOffscreenCanvasShim(): void {
  if (typeof (globalThis as Record<string, unknown>).OffscreenCanvas === 'function') {
    return;
  }
  const noopCtx = () => ({
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
  });
  (globalThis as Record<string, unknown>).OffscreenCanvas = class {
    public width: number;
    public height: number;
    constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
    }
    public getContext() {
      return noopCtx();
    }
  };
}

function createFakeCanvas(): HTMLCanvasElement {
  return {
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;
}

function createKeyInput(activeCodes: string[] = []): InputManager {
  const held = new Set(activeCodes);
  return {
    getMoveAxes() {
      let x = 0;
      let y = 0;
      if (held.has('KeyD') || held.has('ArrowRight')) x += 1;
      if (held.has('KeyA') || held.has('ArrowLeft')) x -= 1;
      if (held.has('KeyW') || held.has('ArrowUp')) y += 1;
      if (held.has('KeyS') || held.has('ArrowDown')) y -= 1;
      const lenSq = x * x + y * y;
      if (lenSq > 1) {
        const inv = 1 / Math.sqrt(lenSq);
        x *= inv;
        y *= inv;
      }
      return { x, y };
    },
    isKeyDown(code: string) {
      return held.has(code);
    },
    wasKeyPressed() {
      return false;
    },
    wasKeyReleased() {
      return false;
    },
    isMouseButtonDown() {
      return false;
    },
    wasMouseButtonPressed() {
      return false;
    },
    wasMouseButtonReleased() {
      return false;
    },
    getPointerDelta() {
      return { x: 0, y: 0 };
    },
    getWheelDelta() {
      return 0;
    },
    get isPointerLocked() {
      return false;
    },
  } as unknown as InputManager;
}

test('OSM dataset carries verified ODbL provenance, connected Hassan streets, and landmarks', () => {
  assert.equal(OSM_SOURCE_METADATA.license, 'ODbL-1.0');
  assert.ok(OSM_SOURCE_METADATA.attribution.includes('OpenStreetMap'));
  assert.ok(OSM_SOURCE_METADATA.sourceTimestamp.length > 0);
  assert.deepEqual(OSM_SOURCE_METADATA.verifiedDistrict.minChunkX, -7);
  assert.deepEqual(OSM_SOURCE_METADATA.verifiedDistrict.maxChunkX, 9);
  assert.deepEqual(OSM_SOURCE_METADATA.verifiedDistrict.minChunkZ, -8);
  assert.deepEqual(OSM_SOURCE_METADATA.verifiedDistrict.maxChunkZ, 6);

  assert.ok(OSM_HASSAN_ROAD_NODES.length >= 700);
  assert.ok(OSM_HASSAN_ROAD_EDGES.length >= 900);
  assert.ok(OSM_HASSAN_BUILDINGS.length >= 100);
  assert.ok(OSM_BOUREGREG_RIVER_POLYGON.length >= 100);
  assert.ok(OSM_ATLANTIC_OCEAN_POLYGON.length >= 100);

  const hassanTower = OSM_HASSAN_LANDMARKS.find((l) => l.kind === 'hassan-tower');
  const mausoleum = OSM_HASSAN_LANDMARKS.find((l) => l.kind === 'mausoleum');
  assert.ok(hassanTower, 'Expected Tour Hassan verified landmark');
  assert.ok(mausoleum, 'Expected Mausolée Mohammed V verified landmark');
  assert.ok(Math.abs(hassanTower.x - 296) < 20);
  assert.ok(Math.abs(hassanTower.z - -182) < 20);
  assert.ok(Math.abs(mausoleum.x - 422) < 20);
  assert.ok(Math.abs(mausoleum.z - -18) < 20);

  // Geo conversion sanity against verified Tour Hassan WGS84 coordinates
  const geo = worldToGeo(hassanTower.x, hassanTower.z);
  const back = geoToWorld(geo.lat, geo.lon);
  assert.ok(Math.hypot(back.x - hassanTower.x, back.z - hassanTower.z) < 1e-4);
});

test('Bouregreg river and Atlantic Ocean polygons exclude roads, buildings, and dry slabs', () => {
  assert.equal(getWaterBodyAt(500, -560), 'river');
  assert.equal(getWaterBodyAt(1500, -265), 'river');
  assert.equal(getWaterBodyAt(-2000, -1000), 'ocean');
  assert.equal(getWaterBodyAt(-5000, 2000), 'ocean');
  assert.equal(getWaterBodyAt(0, 0), 'land');
  assert.equal(getWaterBodyAt(296, -182), 'land');
  assert.equal(getWaterBodyAt(-2000, 2500), 'land');

  for (const node of OSM_HASSAN_ROAD_NODES) {
    assert.equal(
      isWaterAt(node.x, node.z),
      false,
      `OSM road node ${node.id} at (${node.x}, ${node.z}) must be on dry land`,
    );
  }

  assert.equal(getChunkWaterCoverage(-30, -20), 'all-water');
  assert.equal(getChunkWaterCoverage(0, 0), 'dry');
  assert.equal(sampleTerrainAt(0, 0).elevationProvenance, 'flat-placeholder');
  assert.equal(sampleTerrainAt(-2000, -1000).elevationY, WATER_BED_Y);
});

test('RoadGraph maintains cross-chunk continuity, one-way rules, and clean unload cleanup in Hassan', () => {
  const graph = new RoadGraph();

  // Stream a 3x3 neighborhood spanning Central Plaza (0,0) and verified OSM chunks (1,0), (0,-1), etc.
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      if (isVerifiedOsmRoadChunk(x, z)) {
        graph.addVerifiedChunkRoads(
          x,
          z,
          getOsmNodesForChunk(x, z),
          getOsmIncidentEdgesForChunk(x, z),
        );
      } else {
        graph.addChunkRoads(x, z, x * 100, z * 100);
      }
    }
  }

  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      const bridge = getPlazaPerimeterBridgeTarget(x, z);
      if (bridge) {
        graph.addEdgeIfConnected(x, z, {
          id: [bridge.plazaNodeId, bridge.osmNode.id].sort().join('_'),
          fromId: bridge.plazaNodeId,
          toId: bridge.osmNode.id,
          length: bridge.length,
          speedLimit: 13.9,
          width: 12,
          roadClass: 'secondary',
          oneway: false,
          name: 'Central Plaza Connector',
          provenance: 'osm-verified',
        });
      }
    }
  }

  const osmSegments = graph
    .getRenderSegments()
    .filter((seg) => seg.edge.provenance === 'osm-verified');
  assert.ok(osmSegments.length > 5, 'Expected verified OSM edges across loaded Hassan chunks');
  assert.ok(
    graph.getConnectedEdges('node_0_0_center').length >= 3,
    'Expected Central Plaza bridged cleanly into Hassan OSM street graph',
  );

  // Verify one-way constraint is honored when spawning & stepping along a one-way OSM edge
  const onewayGraph = new RoadGraph();
  const onewayEdge = OSM_HASSAN_ROAD_EDGES.find((e) => e.oneway);
  assert.ok(onewayEdge, 'Expected at least one one-way OSM edge in Rabat dataset');
  const fromNode = OSM_HASSAN_ROAD_NODES.find((n) => n.id === onewayEdge.fromId)!;
  const toNode = OSM_HASSAN_ROAD_NODES.find((n) => n.id === onewayEdge.toId)!;
  onewayGraph.addVerifiedChunkRoads(fromNode.chunkX, fromNode.chunkZ, [fromNode, toNode], [onewayEdge]);
  const spawned = spawnVehicleNavNear(onewayGraph, { x: fromNode.x, z: fromNode.z }, 20, 14, () => 0.1);
  assert.ok(spawned);
  assert.equal(spawned.fromNodeId, fromNode.id);
  assert.equal(spawned.toNodeId, toNode.id);
  assert.equal(stepVehicleNav(spawned, 0.2, onewayGraph, () => 0.1), 'active');

  // Remove every chunk and verify zero dangling nodes or edges remain
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      graph.removeChunkRoads(x, z);
    }
  }
  assert.equal(graph.getNodeCount(), 0);
  assert.equal(graph.getEdgeCount(), 0);
  onewayGraph.dispose();
  graph.dispose();
});

test('ChunkManager renders Tour Hassan landmarks, excludes offshore city blocks, and supports driving & traffic in Hassan', async () => {
  ensureOffscreenCanvasShim();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  const traffic = new TrafficAI(scene, physics, ecsWorld, roadGraph, {
    maxVehicles: 4,
    spawnInterval: 10,
    pedestrianDensity: 0.4,
  });

  const baselineMeshes = scene.meshes.length;
  const baselineBodies = physics.world.bodies.len();

  // 1. Stream directly into offshore Atlantic Ocean chunk (-30, -20) -> zero buildings/roads
  const oceanPos = new Vector3(-3000, 0, -2000);
  for (let i = 0; i < 15; i++) {
    chunks.update(oceanPos, 1 / 60);
  }
  assert.equal(chunks.getLoadedChunkCount(), 9);
  assert.equal(roadGraph.getNodeCount(), 0);
  assert.equal(roadGraph.getEdgeCount(), 0);
  const oceanBuildings = scene.meshes.filter(
    (m) => m.name.startsWith('building_') || m.name.startsWith('osmBuilding_'),
  );
  assert.equal(oceanBuildings.length, 0);
  const oceanMeshes = scene.meshes.filter((m) => m.name.startsWith('water_'));
  assert.equal(oceanMeshes.length, 9);
  assert.equal(oceanMeshes[0].position.y, WATER_SURFACE_Y);

  // 2. Stream into verified Tour Hassan neighborhood (296, 0, -182)
  const hassanPos = new Vector3(296, 0, -182);
  for (let i = 0; i < 20; i++) {
    chunks.update(hassanPos, 1 / 60);
  }
  assert.equal(chunks.getLoadedChunkCount(), 9);
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmLandmark_253426261')),
    'Expected Tour Hassan landmark mesh in scene',
  );
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmRoad_')),
    'Expected verified OSM street meshes in scene',
  );
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmBuilding_')),
    'Expected verified OSM Hassan building meshes in scene',
  );
  assert.ok(
    roadGraph.getRenderSegments().some((s) => s.edge.provenance === 'osm-verified'),
    'Expected active verified OSM segments around Tour Hassan',
  );

  // Verify TrafficAI spawns and drives on Hassan verified streets
  for (let i = 0; i < 90; i++) {
    traffic.update(i * 20, 1 / 60, hassanPos);
    physics.step(1 / 60);
  }
  assert.ok(traffic.getVehicleCount() >= 1, 'Expected ambient traffic on Hassan OSM streets');

  // 3. Player walks smoothly along Hassan ground & drives a car across verified chunk boundary
  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(scene, createFakeCanvas(), physics, camInput, {
    initialYaw: 0,
    initialPitch: -0.2,
  });
  const startNode = roadGraph.getNearestIntersection({ x: 250, z: -150 }, 80)!;
  assert.ok(startNode);
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: startNode.x, y: 1.4, z: startNode.z },
  });
  camera.setExcludedCollider(player.collider);

  const moveW = createKeyInput(['KeyW']);
  const walkStart = player.getPosition().clone();
  for (let i = 0; i < 60; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    syncEcsToMeshes(ecsWorld, 1);
    chunks.update(player.getPosition(), 1 / 60);
  }
  const walkedDist = Math.hypot(
    player.getPosition().x - walkStart.x,
    player.getPosition().z - walkStart.z,
  );
  assert.ok(walkedDist > 4.5, `Expected smooth walking in Hassan, walked ${walkedDist}m`);
  assert.equal(player.isGrounded, true);

  // Promote an ambient vehicle on Hassan avenue & drive it forward
  let ambientId = -1;
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    if (mesh.name.startsWith('trafficAI_vehicle_')) {
      ambientId = eid;
      break;
    }
  }
  assert.notEqual(ambientId, -1);
  const handle = traffic.promoteVehicle(ambientId)!;
  const car = Car.fromAmbientVehicle(scene, physics, ecsWorld, handle);
  car.setOccupied(true);
  const carStart = car.getPosition().clone();
  for (let i = 0; i < 90; i++) {
    capturePreviousTransforms(ecsWorld);
    car.fixedUpdate(1 / 60, moveW);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    chunks.update(car.getPosition(), 1 / 60);
  }
  const drivenDist = Math.hypot(car.getPosition().x - carStart.x, car.getPosition().z - carStart.z);
  assert.ok(drivenDist > 4.0, `Expected vehicle driving in Hassan, moved ${drivenDist}m`);

  // 4. Full cleanup frees all streamed Hassan/water meshes & physics colliders
  car.dispose();
  traffic.dispose();
  player.dispose();
  camera.dispose();
  chunks.dispose();
  assert.equal(chunks.getLoadedChunkCount(), 0);
  assert.equal(roadGraph.getNodeCount(), 0);
  assert.equal(roadGraph.getEdgeCount(), 0);
  assert.equal(scene.meshes.length, baselineMeshes);
  assert.equal(physics.world.bodies.len(), baselineBodies);

  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('Minimap renders verified water contours and OSM road segments cleanly in a DOM shim', () => {
  let fillCalls = 0;
  let strokeCalls = 0;
  const mockCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    globalAlpha: 1,
    clearRect() {},
    fillRect() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    arc() {},
    fill() {
      fillCalls++;
    },
    stroke() {
      strokeCalls++;
    },
  };
  const fakeEl = () => ({
    style: {} as Record<string, string>,
    width: 0,
    height: 0,
    appendChild() {},
    remove() {},
    getContext() {
      return mockCtx;
    },
  });

  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: fakeEl,
    body: { appendChild() {} },
  };
  try {
    const graph = new RoadGraph();
    graph.addVerifiedChunkRoads(
      3,
      -2,
      getOsmNodesForChunk(3, -2),
      getOsmIncidentEdgesForChunk(3, -2),
    );
    const minimap = new Minimap(
      graph,
      () => 0,
      () => new Vector3(296, 0, -182),
      () => [],
      () => null,
    );
    minimap.update();
    assert.ok(fillCalls >= 3, 'Expected water polygons + player marker filled on minimap');
    assert.ok(strokeCalls >= 2, 'Expected verified OSM streets + player border stroked');
    minimap.dispose();
    graph.dispose();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  }
});

test('Milestone 12: Expanded OSM dataset covers Hassan, Agdal, and Hay Riad with verified landmarks and road connectivity', () => {
  assert.ok(OSM_SOURCE_METADATA.verifiedDistricts.length >= 3);
  const districtIds = OSM_SOURCE_METADATA.verifiedDistricts.map((d) => d.id);
  assert.ok(districtIds.includes('hassan-central-osm'));
  assert.ok(districtIds.includes('agdal-corridor-osm'));
  assert.ok(districtIds.includes('hay-riad-osm'));

  assert.ok(OSM_RABAT_ROAD_NODES.length >= 5000);
  assert.ok(OSM_RABAT_ROAD_EDGES.length >= 6500);
  assert.ok(OSM_RABAT_LANDMARKS.length >= 6);

  const landmarksByKind = new Map(OSM_RABAT_LANDMARKS.map((l) => [l.kind, l]));
  const hassanTower = landmarksByKind.get('hassan-tower')!;
  const mausoleum = landmarksByKind.get('mausoleum')!;
  const babRouah = landmarksByKind.get('bab-rouah')!;
  const gareAgdal = landmarksByKind.get('gare-agdal')!;
  const mosqueeSoukaina = landmarksByKind.get('mosque-soukaina')!;
  const commercialHq = landmarksByKind.get('commercial-hq')!;

  assert.ok(hassanTower, 'Expected Tour Hassan landmark');
  assert.ok(mausoleum, 'Expected Mausolée Mohammed V landmark');
  assert.ok(babRouah, 'Expected Bab Rouah landmark');
  assert.ok(gareAgdal, 'Expected Gare Rabat Agdal landmark');
  assert.ok(mosqueeSoukaina, 'Expected Mosquée Lalla Soukaïna landmark');
  assert.ok(commercialHq, 'Expected Attijariwafa Bank HQ landmark');

  assert.ok(Math.abs(babRouah.x - -1067) < 30);
  assert.ok(Math.abs(babRouah.z - 1078) < 30);
  assert.ok(Math.abs(gareAgdal.x - -2896) < 30);
  assert.ok(Math.abs(gareAgdal.z - 2371) < 30);
  assert.ok(Math.abs(mosqueeSoukaina.x - -3272) < 30);
  assert.ok(Math.abs(mosqueeSoukaina.z - 5361) < 30);
  assert.ok(Math.abs(commercialHq.x - -4067) < 30);
  assert.ok(Math.abs(commercialHq.z - 5184) < 30);

  // Geographic roundtrip for all landmarks
  for (const lm of [hassanTower, mausoleum, babRouah, gareAgdal, mosqueeSoukaina, commercialHq]) {
    const geo = worldToGeo(lm.x, lm.z);
    const back = geoToWorld(geo.lat, geo.lon);
    assert.ok(Math.hypot(back.x - lm.x, back.z - lm.z) < 1e-4);
  }

  // Verification zoning: verified districts vs plaza/ocean exclusions
  assert.equal(isVerifiedOsmRoadChunk(3, -2), true); // Tour Hassan
  assert.equal(isVerifiedOsmRoadChunk(-11, 11), true); // Bab Rouah
  assert.equal(isVerifiedOsmRoadChunk(-29, 24), true); // Gare Agdal
  assert.equal(isVerifiedOsmRoadChunk(-33, 54), true); // Mosquée Lalla Soukaïna
  assert.equal(isVerifiedOsmRoadChunk(-41, 52), true); // Attijariwafa HQ
  assert.equal(isVerifiedOsmRoadChunk(0, 0), false); // Plaza (0,0) protected
  assert.equal(isVerifiedOsmRoadChunk(0, 1), false); // Plaza (0,1) protected
  assert.equal(isVerifiedOsmRoadChunk(-30, -20), false); // Offshore Atlantic Ocean
});

test('Milestone 12: Unified RoadGraph forms continuous connected component spanning Hassan, Bab Rouah, Agdal, and Hay Riad', () => {
  const graph = new RoadGraph();

  // Find representative nodes in each district
  function nearestNode(targetX: number, targetZ: number) {
    let best = OSM_RABAT_ROAD_NODES[0];
    let bestDist = Number.POSITIVE_INFINITY;
    for (const n of OSM_RABAT_ROAD_NODES) {
      const d = Math.hypot(n.x - targetX, n.z - targetZ);
      if (d < bestDist) {
        bestDist = d;
        best = n;
      }
    }
    return best;
  }

  const hassanNode = nearestNode(0, 0);
  const babRouahNode = nearestNode(-1067, 1078);
  const agdalNode = nearestNode(-2896, 2370);
  const hayRiadNode = nearestNode(-3272, 5360);

  // Adjacency verification across the entire 5,642-node dataset
  const adj = new Map<string, string[]>();
  for (const n of OSM_RABAT_ROAD_NODES) {
    adj.set(n.id, []);
  }
  for (const e of OSM_RABAT_ROAD_EDGES) {
    adj.get(e.fromId)?.push(e.toId);
    adj.get(e.toId)?.push(e.fromId);
  }

  // BFS search proving complete graph connectivity from Hassan to Hay Riad
  const visited = new Set<string>([hassanNode.id]);
  const queue = [hassanNode.id];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  assert.equal(visited.size, OSM_RABAT_ROAD_NODES.length);
  assert.ok(visited.has(babRouahNode.id), 'Expected reachable path from Hassan to Bab Rouah');
  assert.ok(visited.has(agdalNode.id), 'Expected reachable path from Hassan to Agdal');
  assert.ok(visited.has(hayRiadNode.id), 'Expected reachable path from Hassan to Hay Riad');

  // Verify road classifications and speed limits
  const roadClasses = new Set(OSM_RABAT_ROAD_EDGES.map((e) => e.roadClass));
  assert.ok(roadClasses.has('trunk'));
  assert.ok(roadClasses.has('primary'));
  assert.ok(roadClasses.has('secondary'));
  assert.ok(roadClasses.has('tertiary'));
  assert.ok(roadClasses.has('residential'));

  // Test one-way traffic navigation along an Agdal/Hay Riad edge
  const agdalOneway = OSM_RABAT_ROAD_EDGES.find(
    (e) => e.oneway && (e.roadClass === 'secondary' || e.roadClass === 'primary'),
  )!;
  assert.ok(agdalOneway);
  const fromN = OSM_RABAT_ROAD_NODES.find((n) => n.id === agdalOneway.fromId)!;
  const toN = OSM_RABAT_ROAD_NODES.find((n) => n.id === agdalOneway.toId)!;
  graph.addVerifiedChunkRoads(fromN.chunkX, fromN.chunkZ, [fromN, toN], [agdalOneway]);
  const nav = spawnVehicleNavNear(graph, { x: fromN.x, z: fromN.z }, 20, 14, () => 0.1);
  assert.ok(nav);
  assert.equal(nav.fromNodeId, fromN.id);
  assert.equal(nav.toNodeId, toN.id);
  assert.equal(stepVehicleNav(nav, 0.2, graph, () => 0.1), 'active');

  graph.dispose();
});

test('Milestone 12: ChunkManager renders Agdal and Hay Riad with distinct palettes, verified landmarks, and active gameplay', async () => {
  ensureOffscreenCanvasShim();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  const traffic = new TrafficAI(scene, physics, ecsWorld, roadGraph, {
    maxVehicles: 4,
    spawnInterval: 10,
    pedestrianDensity: 0.4,
  });

  const baselineMeshes = scene.meshes.length;
  const baselineBodies = physics.world.bodies.len();

  // 1. Stream into Agdal near Gare Rabat Agdal (-2896, 0, 2370)
  const agdalPos = new Vector3(-2896, 0, 2370);
  for (let i = 0; i < 20; i++) {
    chunks.update(agdalPos, 1 / 60);
  }
  assert.equal(chunks.getLoadedChunkCount(), 9);

  // Verify Gare Rabat Agdal terminal concourse and canopy mesh
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmLandmark_654504928')),
    'Expected Gare Rabat Agdal landmark mesh',
  );
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmLandmarkCanopy_654504928')),
    'Expected Gare Rabat Agdal canopy mesh',
  );

  // Verify district palette for Agdal: residential/commercial zone
  const agdalZone = getRabatZoneForChunk(-29, 24);
  assert.equal(agdalZone.id, 'agdal');

  // Verify player walks smoothly in Agdal and is grounded
  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(scene, createFakeCanvas(), physics, camInput, {
    initialYaw: 0,
    initialPitch: -0.2,
  });
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: -2780, y: 1.4, z: 2390 },
  });
  camera.setExcludedCollider(player.collider);

  const moveW = createKeyInput(['KeyW']);
  const startP = player.getPosition().clone();
  for (let i = 0; i < 60; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    syncEcsToMeshes(ecsWorld, 1);
    chunks.update(player.getPosition(), 1 / 60);
  }
  const walkDist = Math.hypot(player.getPosition().x - startP.x, player.getPosition().z - startP.z);
  assert.ok(walkDist > 4.0, `Expected smooth walking in Agdal, moved ${walkDist}m`);
  assert.equal(player.isGrounded, true);

  // 2. Stream into Hay Riad near Mosquée Lalla Soukaïna (-3272, 0, 5360)
  const hayRiadPos = new Vector3(-3272, 0, 5360);
  for (let i = 0; i < 25; i++) {
    chunks.update(hayRiadPos, 1 / 60);
  }
  assert.equal(chunks.getLoadedChunkCount(), 9);

  // Verify Mosquée Lalla Soukaïna prayer hall and minaret tower meshes
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmLandmark_284276179')),
    'Expected Mosquée Lalla Soukaïna landmark mesh',
  );
  assert.ok(
    scene.meshes.some((m) => m.name.startsWith('osmLandmarkMinaret_284276179')),
    'Expected Mosquée Lalla Soukaïna minaret tower mesh',
  );

  // Verify district palette for Hay Riad
  const hayRiadZone = getRabatZoneForChunk(-33, 54);
  assert.equal(hayRiadZone.id, 'hay-riad');

  // Verify traffic and vehicle driving in Hay Riad
  for (let i = 0; i < 90; i++) {
    traffic.update(i * 20, 1 / 60, hayRiadPos);
    physics.step(1 / 60);
  }
  assert.ok(traffic.getVehicleCount() >= 1, 'Expected ambient traffic in Hay Riad');

  let ambientId = -1;
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    if (mesh.name.startsWith('trafficAI_vehicle_')) {
      ambientId = eid;
      break;
    }
  }
  assert.notEqual(ambientId, -1);
  const handle = traffic.promoteVehicle(ambientId)!;
  const car = Car.fromAmbientVehicle(scene, physics, ecsWorld, handle);
  car.setOccupied(true);
  const carStart = car.getPosition().clone();
  for (let i = 0; i < 90; i++) {
    capturePreviousTransforms(ecsWorld);
    car.fixedUpdate(1 / 60, moveW);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    chunks.update(car.getPosition(), 1 / 60);
  }
  const carDriven = Math.hypot(car.getPosition().x - carStart.x, car.getPosition().z - carStart.z);
  assert.ok(carDriven > 4.0, `Expected car driving in Hay Riad, moved ${carDriven}m`);

  // 3. Full cleanup across streaming
  car.dispose();
  player.dispose();
  traffic.dispose();
  camera.dispose();
  chunks.dispose();

  assert.equal(chunks.getLoadedChunkCount(), 0);
  assert.equal(roadGraph.getNodeCount(), 0);
  assert.equal(roadGraph.getEdgeCount(), 0);
  assert.equal(scene.meshes.length, baselineMeshes);
  assert.equal(physics.world.bodies.len(), baselineBodies);

  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

