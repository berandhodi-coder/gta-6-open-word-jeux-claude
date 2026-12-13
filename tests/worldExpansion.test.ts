import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullEngine, Scene, Vector3 } from '@babylonjs/core';
import { TrafficAI } from '../src/ai/TrafficAI.ts';
import { InputManager } from '../src/core/InputManager.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import {
  capturePreviousTransforms,
  createGameWorld,
  syncEcsToMeshes,
  syncPhysicsToEcs,
} from '../src/core/ecs.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { Player } from '../src/player/Player.ts';
import { ThirdPersonCamera } from '../src/player/ThirdPersonCamera.ts';
import { Car } from '../src/vehicles/Car.ts';
import { createBasicScene } from '../src/world/BasicScene.ts';
import { ChunkManager } from '../src/world/ChunkManager.ts';
import {
  RABAT_ORIGIN,
  RABAT_REFERENCE_ANCHORS,
  RABAT_ZONES,
  geoToWorld,
  getRabatZoneForChunk,
  isWithinWorldBounds,
  worldToGeo,
} from '../src/world/rabatGeo.ts';
import {
  CHUNK_SIZE,
  MAX_CHUNK,
  MIN_CHUNK,
  TOTAL_LOGICAL_CHUNKS,
  WORLD_CHUNKS,
  WORLD_MAX_COORD,
  WORLD_MIN_COORD,
  WORLD_SIZE,
  clampChunkCoord,
  getChunkCoord,
  isChunkInWorld,
} from '../src/world/worldGeneration.ts';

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

test('13 km x 13 km world dimensions, bounds, and world<->chunk conversions', () => {
  assert.equal(WORLD_CHUNKS, 130);
  assert.equal(TOTAL_LOGICAL_CHUNKS, 16_900);
  assert.equal(WORLD_SIZE, 13_000);
  assert.equal(WORLD_MAX_COORD - WORLD_MIN_COORD, 13_000);
  assert.equal(MAX_CHUNK - MIN_CHUNK + 1, 130);

  assert.equal(isWithinWorldBounds(0, 0), true);
  assert.equal(isWithinWorldBounds(-6550, -6550), true);
  assert.equal(isWithinWorldBounds(6450, 6450), true);
  assert.equal(isWithinWorldBounds(6451, 0), false);
  assert.equal(isWithinWorldBounds(0, -6551), false);

  assert.deepEqual(getChunkCoord(-6500, -6500), { x: -65, z: -65 });
  assert.deepEqual(getChunkCoord(6400, 6400), { x: 64, z: 64 });
  assert.equal(isChunkInWorld(-65, 64), true);
  assert.equal(isChunkInWorld(65, 0), false);
  assert.equal(clampChunkCoord(-120), -65);
  assert.equal(clampChunkCoord(120), 64);
});

test('Rabat georeferencing round-trips accurately and separates reference anchors from approximations', () => {
  const originWorld = geoToWorld(RABAT_ORIGIN.geo.lat, RABAT_ORIGIN.geo.lon);
  assert.equal(originWorld.x, 0);
  assert.equal(originWorld.z, 0);

  // +lat -> North (-Z), +lon -> East (+X)
  const northEast = geoToWorld(RABAT_ORIGIN.geo.lat + 0.01, RABAT_ORIGIN.geo.lon + 0.01);
  assert.ok(northEast.z < -1000);
  assert.ok(northEast.x > 800);

  // Bidirectional inverse round-trip check across distant coordinates
  for (const sample of [
    { x: 0, z: 0 },
    { x: 4820, z: -3150 },
    { x: -6100, z: 6050 },
  ]) {
    const geo = worldToGeo(sample.x, sample.z);
    const back = geoToWorld(geo.lat, geo.lon);
    assert.ok(Math.abs(back.x - sample.x) < 1e-6);
    assert.ok(Math.abs(back.z - sample.z) < 1e-6);
  }

  // Verified reference anchors sit inside world bounds and map to distinct zones
  for (const anchor of RABAT_REFERENCE_ANCHORS) {
    assert.equal(anchor.provenance, 'reference-anchor');
    const worldPos = geoToWorld(anchor.geo.lat, anchor.geo.lon);
    assert.equal(isWithinWorldBounds(worldPos.x, worldPos.z), true, `${anchor.id} inside 13km world`);
  }

  // Provenance separation between named zones and outer procedural infill
  assert.equal(RABAT_ZONES['central-plaza'].provenance, 'approximate-zone');
  assert.equal(RABAT_ZONES['hassan-historic'].provenance, 'approximate-zone');
  assert.equal(RABAT_ZONES['bouregreg-waterfront'].provenance, 'approximate-zone');
  assert.equal(RABAT_ZONES.agdal.provenance, 'approximate-zone');
  assert.equal(RABAT_ZONES['hay-riad'].provenance, 'approximate-zone');
  assert.equal(RABAT_ZONES['outer-greenbelt'].provenance, 'procedural-filler');
  assert.equal(RABAT_ZONES['outer-urban-infill'].provenance, 'procedural-filler');

  assert.equal(getRabatZoneForChunk(-38, 50).id, 'hay-riad');
  assert.equal(getRabatZoneForChunk(15, -6).id, 'bouregreg-waterfront');
  assert.equal(getRabatZoneForChunk(-22, 26).id, 'agdal');
  assert.equal(getRabatZoneForChunk(62, 62).id, 'outer-greenbelt');
});

test('ChunkManager bounds streaming to <= 9 chunks across distant 13km moves and frees unloaded resources', async () => {
  ensureOffscreenCanvasShim();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);

  const baselineMeshes = scene.meshes.length;
  const baselineBodies = physics.world.bodies.len();

  const streamAt = (pos: Vector3, ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      chunks.update(pos, 1 / 60);
      assert.ok(chunks.getLoadedChunkCount() <= 9, `chunk count <= 9 at (${pos.x},${pos.z})`);
    }
  };

  // Stream around origin -> 9 chunks (Central Plaza + surrounding verified OSM Hassan chunks)
  streamAt(new Vector3(0, 0, 0), 15);
  assert.equal(chunks.getLoadedChunkCount(), 9);
  const originMeshCount = scene.meshes.length;
  const originBodyCount = physics.world.bodies.len();
  assert.ok(originMeshCount > baselineMeshes);
  assert.ok(originBodyCount > baselineBodies);
  assert.ok(roadGraph.getNodeCount() >= 9);
  assert.ok(
    roadGraph.getRenderSegments().some((seg) => seg.edge.provenance === 'osm-verified'),
    'Expected verified OSM segments around central plaza perimeter',
  );

  // Stream at distant Hay Riad / SE sector -> bounded 3x3, old chunks unloaded
  streamAt(new Vector3(4800, 0, -4200), 25);
  assert.equal(chunks.getLoadedChunkCount(), 9);
  assert.equal(roadGraph.getNodeCount(), 9);

  // Stream at outer world corners (edges clamp cleanly: 2x2 corner grid = 4 chunks)
  streamAt(new Vector3(-6540, 0, -6540), 25);
  assert.equal(chunks.getLoadedChunkCount(), 4);

  streamAt(new Vector3(6440, 0, 6440), 25);
  assert.equal(chunks.getLoadedChunkCount(), 4);

  // Full disposal leaves zero leaked chunk meshes, bodies, or RoadGraph entries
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

test('TrafficAI cleans up unloaded edges while preserving promoted player vehicle across 13km streaming', async () => {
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
    pedestrianDensity: 0,
  });

  const originPos = new Vector3(0, 0, 10);
  for (let i = 0; i < 60; i++) {
    chunks.update(originPos, 1 / 60);
    traffic.update(i * 20, 1 / 60, originPos);
    physics.step(1 / 60);
  }
  assert.ok(traffic.getVehicleCount() >= 1);

  let ambientId = -1;
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    if (mesh.name.startsWith('trafficAI_vehicle_')) {
      ambientId = eid;
      break;
    }
  }
  assert.notEqual(ambientId, -1);

  const handle = traffic.promoteVehicle(ambientId)!;
  const promotedCar = Car.fromAmbientVehicle(scene, physics, ecsWorld, handle);
  promotedCar.setOccupied(true);

  // Move focus 5 km away so all origin chunks unload -> traffic cleanly relocates, promotedCar stays alive
  const farPos = new Vector3(5000, 0, -4000);
  for (let i = 60; i < 120; i++) {
    chunks.update(farPos, 1 / 60);
    traffic.update(i * 20, 1 / 60, farPos);
    physics.step(1 / 60);
  }

  assert.equal(promotedCar.isDisposed(), false);
  assert.equal(chunks.getLoadedChunkCount(), 9);
  assert.equal(roadGraph.getNodeCount(), 9);
  assert.equal(roadGraph.getNearestIntersection(originPos, 80), null);
  assert.notEqual(roadGraph.getNearestIntersection(farPos, 80), null);

  promotedCar.dispose();
  traffic.dispose();
  chunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('Player walks smoothly across chunk boundaries, near outer world edges, and respects 13km boundary walls', async () => {
  ensureOffscreenCanvasShim();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(scene, createFakeCanvas(), physics, camInput, {
    initialYaw: 0,
    initialPitch: -0.2,
  });
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: 46, y: 1.4, z: 0 },
  });
  camera.setExcludedCollider(player.collider);

  const moveEast = createKeyInput(['KeyD']);
  const moveSouthWest = createKeyInput(['KeyS', 'KeyA']);
  const idle = createKeyInput([]);

  // 1. Walk east across chunk (0,0) -> (1,0) boundary at x = 50 on road y = 0
  chunks.update(player.getPosition(), 1 / 60);
  for (let i = 0; i < 20; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idle, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    chunks.update(player.getPosition(), 1 / 60);
  }

  const crossStart = player.getPosition().clone();
  let minStep = Infinity;
  for (let i = 0; i < 120; i++) {
    const prev = player.getPosition().clone();
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveEast, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    syncEcsToMeshes(ecsWorld, 1);
    chunks.update(player.getPosition(), 1 / 60);
    camera.update(1 / 60, player.getPosition());
    const cur = player.getPosition();
    const step = Math.hypot(cur.x - prev.x, cur.z - prev.z);
    if (step < minStep) minStep = step;
  }
  const crossEnd = player.getPosition();
  assert.ok(crossStart.x < 50 && crossEnd.x > 55, `Expected chunk seam cross x>55, got ${crossEnd.x}`);
  assert.ok(minStep > 0.08, `Expected smooth crossing across x=50 seam, minStep=${minStep}`);
  assert.equal(player.isGrounded, true);
  assert.ok(crossEnd.y > 0.91 && crossEnd.y < 0.98);

  // 2. Walk near far NE corner chunk (64, 64) around (6400, 6400) -> grounded & bounded by wall at 6450
  player.exitVehicle({ x: 6438, y: 1.4, z: 6400 }, 0);
  for (let i = 0; i < 15; i++) {
    chunks.update(player.getPosition(), 1 / 60);
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idle, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
  }
  assert.equal(player.isGrounded, true);

  for (let i = 0; i < 150; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveEast, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    chunks.update(player.getPosition(), 1 / 60);
    camera.update(1 / 60, player.getPosition());
  }
  const eastBoundaryPos = player.getPosition();
  assert.ok(eastBoundaryPos.x > 6445 && eastBoundaryPos.x <= WORLD_MAX_COORD);
  assert.equal(player.isGrounded, true);

  // 3. Walk near far SW corner chunk (-65, -65) around (-6500, -6500) (sunken ocean bed at y = -0.65)
  player.exitVehicle({ x: -6515, y: 1.4, z: -6515 }, 0);
  for (let i = 0; i < 30; i++) {
    chunks.update(player.getPosition(), 1 / 60);
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idle, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
  }
  assert.equal(player.isGrounded, true);

  for (let i = 0; i < 90; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveSouthWest, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    chunks.update(player.getPosition(), 1 / 60);
    camera.update(1 / 60, player.getPosition());
  }
  const westBoundaryPos = player.getPosition();
  assert.ok(westBoundaryPos.x >= WORLD_MIN_COORD && westBoundaryPos.x < -6515);
  assert.equal(player.isGrounded, true);

  player.dispose();
  camera.dispose();
  chunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});
