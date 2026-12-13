import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AbstractMesh, NullEngine, Scene, Vector3 } from '@babylonjs/core';
import { InputManager } from '../src/core/InputManager.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import { createGameWorld } from '../src/core/ecs.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { Player } from '../src/player/Player.ts';
import { ThirdPersonCamera } from '../src/player/ThirdPersonCamera.ts';
import { createBasicScene } from '../src/world/BasicScene.ts';
import {
  ChunkManager,
  RABAT_TEST_HOUSE_PLACEMENT,
} from '../src/world/ChunkManager.ts';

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

function installXhrShim(): () => void {
  const prevXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
  (globalThis as Record<string, unknown>).XMLHttpRequest = class MockXHR extends EventTarget {
    public status = 0;
    public statusText = '';
    public readyState = 0;
    public responseType = '';
    public response: unknown = null;
    public responseText = '';
    public responseURL = '';
    public onreadystatechange: (() => void) | null = null;
    public onload: (() => void) | null = null;
    public onerror: ((err: unknown) => void) | null = null;
    private reqUrl = '';
    private responseHeaders = new Map<string, string>();

    public open(_method: string, url: string): void {
      this.reqUrl = url;
      this.responseURL = url;
      this.readyState = 1;
    }

    public setRequestHeader(): void {}
    public abort(): void {}

    public getResponseHeader(name: string): string | null {
      return this.responseHeaders.get(name.toLowerCase()) ?? null;
    }

    public getAllResponseHeaders(): string {
      return Array.from(this.responseHeaders.entries())
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
    }

    public async send(): Promise<void> {
      try {
        const res = await fetch(this.reqUrl);
        this.status = res.status;
        this.statusText = res.statusText;
        this.responseHeaders.clear();
        res.headers.forEach((val, key) => {
          this.responseHeaders.set(key.toLowerCase(), val);
        });
        if (this.responseType === 'arraybuffer') {
          this.response = await res.arrayBuffer();
        } else {
          this.response = await res.text();
        }
        this.responseText = typeof this.response === 'string' ? this.response : '';
        this.readyState = 4;
        this.dispatchEvent(new Event('readystatechange'));
        this.dispatchEvent(new Event('load'));
        this.dispatchEvent(new Event('loadend'));
        this.onload?.();
        this.onreadystatechange?.();
      } catch (err) {
        this.status = 0;
        this.readyState = 4;
        this.dispatchEvent(new Event('error'));
        this.dispatchEvent(new Event('loadend'));
        this.onerror?.(err);
      }
    }
  };

  return () => {
    if (prevXhr === undefined) {
      delete (globalThis as Record<string, unknown>).XMLHttpRequest;
    } else {
      (globalThis as Record<string, unknown>).XMLHttpRequest = prevXhr;
    }
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for async condition');
}

test('ChunkManager integrates rabat_moroccan_house.glb in chunk (0,0) with Rapier collision and clean unload/reload', async () => {
  ensureOffscreenCanvasShim();
  const restoreXhr = installXhrShim();

  const glbPath = path.join(
    process.cwd(),
    'public',
    'assets',
    'buildings',
    'rabat_moroccan_house.glb',
  );
  assert.equal(fs.existsSync(glbPath), true, 'GLB asset must exist in public/assets/buildings');

  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const filePath = path.join(process.cwd(), 'public', cleanUrl);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { Connection: 'close' });
      res.end();
      return;
    }
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': 'model/gltf-binary',
      'Content-Length': data.length,
      Connection: 'close',
    });
    res.end(data);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const glbUrl = `http://127.0.0.1:${address.port}/assets/buildings/rabat_moroccan_house.glb`;

  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph, {
    buildingModelUrl: glbUrl,
  });

  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(
    scene,
    { addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement,
    physics,
    camInput,
    { initialYaw: 0, initialPitch: -0.2 },
  );
  // Start just south of the front entrance facing -Z toward the house at z = -15
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: {
      x: RABAT_TEST_HOUSE_PLACEMENT.position.x,
      y: 1.4,
      z: RABAT_TEST_HOUSE_PLACEMENT.position.z + 6.5,
    },
  });
  camera.setExcludedCollider(player.collider);

  const countHouseMeshes = (): AbstractMesh[] =>
    scene.meshes.filter((m) => m.name.startsWith('rabatTestHouse_'));

  try {
    const baselineMeshes = scene.meshes.length;
    const baselineBodies = physics.world.bodies.len();

    // Load chunk (0, 0) and surrounding 3x3 ring
    chunks.update(new Vector3(0, 1.4, 10), 1 / 60);

    await waitForCondition(() => countHouseMeshes().length > 0);
    const loadedHouseMeshes = countHouseMeshes();
    assert.ok(loadedHouseMeshes.length >= 70, `Expected full house hierarchy, got ${loadedHouseMeshes.length}`);

    const displayGround = loadedHouseMeshes.find((m) => m.name.includes('Display ground'));
    assert.ok(displayGround, 'Expected Display ground mesh inside GLB');
    assert.equal(displayGround.isVisible, false);
    assert.equal(displayGround.isEnabled(), false);

    const rootNode = scene.getTransformNodeByName('rabatTestHouseRoot_0_0');
    assert.ok(rootNode);
    assert.equal(rootNode.position.x, RABAT_TEST_HOUSE_PLACEMENT.position.x);
    assert.equal(rootNode.position.y, RABAT_TEST_HOUSE_PLACEMENT.position.y);
    assert.equal(rootNode.position.z, RABAT_TEST_HOUSE_PLACEMENT.position.z);

    // Walk toward the house front facade (-Z from z = -8.5 toward z = -15) -> Rapier static box must stop the player outside front wall (~z = -11.85)
    const walkNorth = createKeyInput(['KeyW']);
    for (let i = 0; i < 150; i++) {
      player.fixedUpdate(1 / 60, walkNorth, camera);
      physics.step(1 / 60);
      player.syncAfterPhysics();
    }
    const blockedPos = player.getPosition();
    const expectedFrontLimit =
      RABAT_TEST_HOUSE_PLACEMENT.position.z +
      RABAT_TEST_HOUSE_PLACEMENT.colliderHalfExtents.z;
    assert.ok(
      blockedPos.z >= expectedFrontLimit - 0.05,
      `Expected player stopped outside front wall >= ${expectedFrontLimit}, got z=${blockedPos.z}`,
    );

    // Stream far away until chunk (0, 0) unloads -> house meshes & root must be cleaned up
    const farPos = new Vector3(5000, 0, -4000);
    for (let i = 0; i < 20; i++) {
      chunks.update(farPos, 1 / 60);
    }
    assert.equal(countHouseMeshes().length, 0);
    assert.equal(scene.getTransformNodeByName('rabatTestHouseRoot_0_0'), null);

    // Return to (0, 0) -> cached container re-instantiates the house
    chunks.update(new Vector3(0, 1.4, 10), 1 / 60);
    await waitForCondition(() => countHouseMeshes().length > 0);
    assert.ok(countHouseMeshes().length >= 70);

    // Full dispose cleans up all chunk meshes, house meshes, and physics bodies
    chunks.dispose();
    assert.equal(countHouseMeshes().length, 0);
    assert.equal(scene.meshes.length, baselineMeshes);
    assert.equal(physics.world.bodies.len(), baselineBodies);
  } finally {
    player.dispose();
    camera.dispose();
    chunks.dispose();
    roadGraph.dispose();
    basic.dispose();
    physics.dispose();
    scene.dispose();
    engine.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreXhr();
  }
});
