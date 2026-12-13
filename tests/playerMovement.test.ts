import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Color3, NullEngine, Scene, Vector3 } from '@babylonjs/core';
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

test('Player walks continuously without getting trapped in central plaza, on roads, or across sidewalks', async () => {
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
    startPosition: { x: 0, y: 1.4, z: 10 },
  });
  camera.setExcludedCollider(player.collider);

  const idleInput = createKeyInput([]);
  // Stream in the full 3x3 chunk grid around spawn and let player land on y = 0 ground.
  for (let i = 0; i < 25; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idleInput, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    syncEcsToMeshes(ecsWorld, 1);
    chunks.update(player.getPosition(), 1 / 60);
    camera.update(1 / 60, player.getPosition());
  }
  assert.equal(chunks.getLoadedChunkCount(), 9);
  assert.equal(player.isGrounded, true);

  const measureWalk = (
    codes: string[],
    ticks: number,
    resetPos?: { x: number; y: number; z: number },
  ) => {
    if (resetPos) {
      player.exitVehicle(resetPos, 0);
      for (let i = 0; i < 20; i++) {
        capturePreviousTransforms(ecsWorld);
        player.fixedUpdate(1 / 60, idleInput, camera);
        physics.step(1 / 60);
        syncPhysicsToEcs(ecsWorld);
        player.syncAfterPhysics();
        chunks.update(player.getPosition(), 1 / 60);
      }
    }

    const input = createKeyInput(codes);
    const start = player.getPosition().clone();
    let minHorizStep = Infinity;
    let minY = Infinity;
    let totalHorizDist = 0;

    for (let i = 0; i < ticks; i++) {
      const prev = player.getPosition().clone();
      capturePreviousTransforms(ecsWorld);
      player.fixedUpdate(1 / 60, input, camera);
      physics.step(1 / 60);
      syncPhysicsToEcs(ecsWorld);
      player.syncAfterPhysics();
      syncEcsToMeshes(ecsWorld, 1);
      chunks.update(player.getPosition(), 1 / 60);
      camera.update(1 / 60, player.getPosition());

      const cur = player.getPosition();
      const step = Math.hypot(cur.x - prev.x, cur.z - prev.z);
      totalHorizDist += step;
      if (step < minHorizStep) minHorizStep = step;
      if (cur.y < minY) minY = cur.y;
    }

    const end = player.getPosition().clone();
    return {
      start,
      end,
      totalHorizDist,
      netDist: Math.hypot(end.x - start.x, end.z - start.z),
      minHorizStep,
      minY,
      grounded: player.isGrounded,
    };
  };

  // Backward (+Z) into open central white plaza
  const plazaBackward = measureWalk(['KeyS'], 120);
  assert.ok(plazaBackward.netDist > 10.5 && plazaBackward.netDist < 11.2);
  assert.ok(plazaBackward.minHorizStep > 0.08);
  assert.ok(plazaBackward.minY > 0.9);
  assert.equal(plazaBackward.grounded, true);

  // Forward (-Z) across plaza onto sidewalk and road
  const roadForward = measureWalk(['KeyW'], 180, { x: 0, y: 1.4, z: 14 });
  assert.ok(roadForward.netDist > 15.8 && roadForward.netDist < 16.8);
  assert.ok(roadForward.minHorizStep > 0.08);
  assert.ok(roadForward.minY > 0.9);
  assert.equal(roadForward.grounded, true);

  // Right (+X) and Left (-X) along sidewalk
  const sidewalkRight = measureWalk(['KeyD'], 120, { x: 0, y: 1.4, z: 8.25 });
  assert.ok(sidewalkRight.netDist > 10.5);
  assert.ok(sidewalkRight.minHorizStep > 0.08);

  const sidewalkLeft = measureWalk(['KeyA'], 120, { x: 25, y: 1.4, z: 8.25 });
  assert.ok(sidewalkLeft.netDist > 10.5);
  assert.ok(sidewalkLeft.minHorizStep > 0.08);

  // Diagonal (W+D) in plaza
  const diag = measureWalk(['KeyW', 'KeyD'], 120, { x: 18, y: 1.4, z: 22 });
  assert.ok(diag.netDist > 10.5 && diag.netDist < 11.2);
  assert.ok(diag.minHorizStep > 0.08);
  assert.ok(diag.end.x > diag.start.x + 7.0);
  assert.ok(diag.end.z < diag.start.z - 7.0);

  // Sprint (W + ShiftLeft)
  const sprint = measureWalk(['KeyW', 'ShiftLeft'], 60, { x: 20, y: 1.4, z: 30 });
  assert.ok(sprint.netDist > 9.0, `Expected sprint distance > 9.0m, got ${sprint.netDist}`);

  player.dispose();
  camera.dispose();
  chunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('Player preserves gravity, jumping, ramp climbing, wall collision, and post-vehicle-exit movement', async () => {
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
  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(scene, createFakeCanvas(), physics, camInput, {
    initialYaw: 0,
    initialPitch: -0.2,
  });
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: 15, y: 3.5, z: 15 },
  });
  camera.setExcludedCollider(player.collider);

  const idleInput = createKeyInput([]);

  // 1. Gravity & grounding: dropping from y = 3.5 lands solidly near y = 0.94 without sinking.
  for (let i = 0; i < 70; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idleInput, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    chunks.update(player.getPosition(), 1 / 60);
    traffic.update(i * 20, 1 / 60, player.getPosition());
  }
  const landed = player.getPosition();
  assert.equal(player.isGrounded, true);
  assert.ok(landed.y > 0.91 && landed.y < 0.97, `Expected landed y ~0.94, got ${landed.y}`);

  // 2. Jump clears ground and lands cleanly while moving forward.
  const moveW = createKeyInput(['KeyW']);
  player.captureFrameInput({ wasKeyPressed: (c: string) => c === 'Space' } as unknown as InputManager);
  let peakY = 0;
  for (let i = 0; i < 70; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    const y = player.getPosition().y;
    if (y > peakY) peakY = y;
  }
  assert.ok(peakY > 2.0, `Expected jump peak > 2.0m, got ${peakY}`);
  assert.equal(player.isGrounded, true);

  // 3. Wall collision: static back wall at z = -12 (thickness 0.6 -> front face z = -11.7) stops player.
  player.exitVehicle({ x: 0, y: 1.4, z: -9.5 }, 0);
  for (let i = 0; i < 90; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
  }
  const atWall = player.getPosition();
  assert.ok(atWall.z >= -11.4 && atWall.z <= -11.2, `Expected wall stop around z=-11.3, got ${atWall.z}`);

  // 4. Ramp climbing: walkable 22-degree ramp at x = 6.5 rises when walking -Z.
  player.exitVehicle({ x: 6.5, y: 1.4, z: 1.5 }, 0);
  for (let i = 0; i < 90; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
  }
  assert.ok(player.getPosition().y > 1.8, `Expected player climbed ramp, got y=${player.getPosition().y}`);

  // 5. Post-vehicle-exit movement: promote an ambient vehicle, drive briefly, exit, and walk cleanly.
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
  player.enterVehicle();
  promotedCar.setOccupied(true);
  camera.setDrivingMode(true);
  camera.setExcludedCollider(promotedCar.chassisCollider);

  for (let i = 0; i < 45; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    promotedCar.fixedUpdate(1 / 60, moveW);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    camera.update(
      1 / 60,
      promotedCar.getPosition(),
      promotedCar.getForwardXZ(),
      promotedCar.getTelemetry().forwardSpeedMs,
    );
  }

  const exitPos = promotedCar.getSafeExitPosition();
  promotedCar.setOccupied(false);
  player.exitVehicle(exitPos, 0);
  camera.setDrivingMode(false);
  camera.setExcludedCollider(player.collider);

  // Walk after exiting promoted vehicle
  const postExitStart = player.getPosition().clone();
  let minStep = Infinity;
  for (let i = 0; i < 120; i++) {
    const prev = player.getPosition().clone();
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveW, camera);
    promotedCar.fixedUpdate(1 / 60, idleInput);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    camera.update(1 / 60, player.getPosition());
    const cur = player.getPosition();
    const step = Math.hypot(cur.x - prev.x, cur.z - prev.z);
    if (i >= 15 && step < minStep) minStep = step;
  }
  const postExitEnd = player.getPosition();
  const walkedDist = Math.hypot(postExitEnd.x - postExitStart.x, postExitEnd.z - postExitStart.z);
  assert.ok(walkedDist > 10.0, `Expected smooth walking after car exit, walked ${walkedDist}`);
  assert.ok(minStep > 0.07, `Expected uninterrupted step after car exit, minStep=${minStep}`);
  assert.equal(player.isGrounded, true);

  promotedCar.dispose();
  traffic.dispose();
  player.dispose();
  camera.dispose();
  chunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});
