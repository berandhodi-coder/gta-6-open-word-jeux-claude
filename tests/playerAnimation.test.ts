import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  Animation,
  AnimationGroup,
  NullEngine,
  Scene,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import {
  LocomotionAnimator,
  adaptBabylonAnimationGroup,
  resolveClipForState,
  selectLocomotionState,
  type LocomotionClipKey,
  type LocomotionTelemetry,
  type PlayableAnimationClip,
} from '../src/animation/LocomotionAnimator.ts';
import {
  areSkeletonSignaturesCompatible,
  hasVerifiedFemaleCharacterModel,
} from '../src/animation/CharacterPackCatalog.ts';
import {
  MixamoCharacterLoader,
  retargetAnimationGroupToHierarchy,
} from '../src/animation/MixamoCharacterLoader.ts';
import { TrafficAI } from '../src/ai/TrafficAI.ts';
import { InputManager } from '../src/core/InputManager.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import { createGameWorld, capturePreviousTransforms, syncPhysicsToEcs } from '../src/core/ecs.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { Player } from '../src/player/Player.ts';
import { ThirdPersonCamera } from '../src/player/ThirdPersonCamera.ts';
import { createBasicScene } from '../src/world/BasicScene.ts';
import { ChunkManager } from '../src/world/ChunkManager.ts';

interface FakeClip extends PlayableAnimationClip {
  startCount: number;
  stopCount: number;
  lastLoop: boolean | undefined;
}

function makeFakeClip(name: string): FakeClip {
  let playing = false;
  const clip: FakeClip = {
    name,
    weight: 0,
    speedRatio: 1,
    startCount: 0,
    stopCount: 0,
    lastLoop: undefined,
    get isPlaying() {
      return playing;
    },
    start(loop = true, speedRatio = 1) {
      playing = true;
      clip.lastLoop = loop;
      clip.speedRatio = speedRatio;
      clip.startCount++;
      return clip;
    },
    stop() {
      if (playing) {
        clip.stopCount++;
      }
      playing = false;
      return clip;
    },
  };
  return clip;
}

function baseTelemetry(overrides: Partial<LocomotionTelemetry> = {}): LocomotionTelemetry {
  return {
    horizontalSpeedMs: 0,
    verticalVelocityMs: 0,
    isGrounded: true,
    isSprinting: false,
    isAiming: false,
    localMoveX: 0,
    localMoveZ: 0,
    yawRateRadPerSec: 0,
    enabled: true,
    ...overrides,
  };
}

function createHeldInput(activeCodes: string[] = []): InputManager {
  const held = new Set(activeCodes);
  return {
    getMoveAxes() {
      let x = 0;
      let y = 0;
      if (held.has('KeyD')) x += 1;
      if (held.has('KeyA')) x -= 1;
      if (held.has('KeyW')) y += 1;
      if (held.has('KeyS')) y -= 1;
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
    isMouseButtonDown(btn: number) {
      return held.has(`Mouse${btn}`);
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

test('selectLocomotionState and resolveClipForState handle idle, walk, sprint fallback, jump, strafe, and turn', () => {
  const basicClips = new Set<LocomotionClipKey>([
    'idle',
    'walk',
    'jump',
    'strafeLeft',
    'strafeRight',
    'turnLeft',
    'turnRight',
  ]);
  const fullClips = new Set<LocomotionClipKey>([...basicClips, 'run']);

  assert.equal(selectLocomotionState(baseTelemetry()), 'idle');
  assert.equal(
    selectLocomotionState(baseTelemetry({ horizontalSpeedMs: 5.5, localMoveZ: 1 })),
    'walk',
  );
  assert.equal(
    selectLocomotionState(baseTelemetry({ horizontalSpeedMs: 9.5, isSprinting: true, localMoveZ: 1 })),
    'run',
  );

  // Basic pack has no separate running clip -> falls back cleanly to walk without inventing assets.
  assert.equal(resolveClipForState('run', basicClips), 'walk');
  assert.equal(resolveClipForState('run', fullClips), 'run');

  assert.equal(
    selectLocomotionState(baseTelemetry({ isGrounded: false, verticalVelocityMs: 5.0 })),
    'jump',
  );
  assert.equal(
    selectLocomotionState(
      baseTelemetry({ horizontalSpeedMs: 3.5, isAiming: true, localMoveX: -0.98, localMoveZ: 0.1 }),
    ),
    'strafeLeft',
  );
  assert.equal(
    selectLocomotionState(
      baseTelemetry({ horizontalSpeedMs: 3.5, isAiming: true, localMoveX: 0.98, localMoveZ: 0.1 }),
    ),
    'strafeRight',
  );
  assert.equal(
    selectLocomotionState(baseTelemetry({ yawRateRadPerSec: 2.5 })),
    'turnLeft',
  );
  assert.equal(
    selectLocomotionState(baseTelemetry({ yawRateRadPerSec: -2.5 })),
    'turnRight',
  );
});

test('LocomotionAnimator cross-fades cleanly without restarting every frame or leaving conflicting weights', () => {
  const clips = {
    idle: makeFakeClip('idle'),
    walk: makeFakeClip('walking'),
    jump: makeFakeClip('jump'),
    strafeLeft: makeFakeClip('left strafe walking'),
    strafeRight: makeFakeClip('right strafe walking'),
    turnLeft: makeFakeClip('left turn 90'),
    turnRight: makeFakeClip('right turn 90'),
  };

  const animator = new LocomotionAnimator(clips, {
    walkReferenceSpeedMs: 5.5,
    blendDurationSec: 0.12,
    jumpBlendDurationSec: 0.06,
  });

  assert.equal(animator.getState(), 'idle');
  assert.equal(animator.getActiveClipKey(), 'idle');
  assert.equal(clips.idle.startCount, 1);
  assert.equal(clips.idle.isPlaying, true);
  assert.equal(clips.idle.weight, 1);

  // Walking for 30 frames must start walk ONCE and cleanly fade out/stop idle.
  for (let i = 0; i < 30; i++) {
    animator.update(1 / 60, baseTelemetry({ horizontalSpeedMs: 5.5, localMoveZ: 1 }));
  }
  assert.equal(animator.getState(), 'walk');
  assert.equal(animator.getActiveClipKey(), 'walk');
  assert.equal(clips.walk.startCount, 1);
  assert.equal(clips.walk.lastLoop, true);
  assert.ok(Math.abs(clips.walk.weight - 1) < 1e-6);
  assert.equal(clips.idle.isPlaying, false);
  assert.equal(clips.idle.weight, 0);

  // Sprinting without dedicated run clip keeps walk playing with speedRatio scaled up to avoid foot sliding.
  const prevWalkStarts = clips.walk.startCount;
  for (let i = 0; i < 15; i++) {
    animator.update(1 / 60, baseTelemetry({ horizontalSpeedMs: 9.5, isSprinting: true, localMoveZ: 1 }));
  }
  assert.equal(animator.getState(), 'run');
  assert.equal(animator.getActiveClipKey(), 'walk');
  assert.equal(clips.walk.startCount, prevWalkStarts);
  assert.ok(clips.walk.speedRatio > 1.5, `Expected scaled walk speedRatio > 1.5, got ${clips.walk.speedRatio}`);

  // Jump plays non-looping and stops walk once blended.
  for (let i = 0; i < 15; i++) {
    animator.update(1 / 60, baseTelemetry({ isGrounded: false, verticalVelocityMs: 6.5, horizontalSpeedMs: 5.5 }));
  }
  assert.equal(animator.getState(), 'jump');
  assert.equal(clips.jump.lastLoop, false);
  assert.equal(clips.jump.startCount, 1);
  assert.equal(clips.jump.isPlaying, true);
  assert.equal(clips.walk.isPlaying, false);

  animator.dispose();
  assert.equal(clips.jump.isPlaying, false);
});

test('CharacterPackCatalog verifies skeleton compatibility and never assumes female model without verification', () => {
  const mixamoBones = ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'LeftUpLeg', 'RightUpLeg'];
  const differentRig = ['Root', 'Pelvis', 'Torso', 'Arm_L', 'Arm_R', 'Leg_L', 'Leg_R'];

  assert.equal(areSkeletonSignaturesCompatible(mixamoBones, mixamoBones), true);
  assert.equal(areSkeletonSignaturesCompatible(mixamoBones, differentRig), false);

  assert.equal(hasVerifiedFemaleCharacterModel(null), false);
  assert.equal(
    hasVerifiedFemaleCharacterModel({
      version: 1,
      packs: {
        female: {
          id: 'female',
          modelUrl: '/assets/characters/female/x_bot.glb',
          hasDistinctFemaleMesh: false,
          clips: { idle: { url: '/assets/characters/female/idle.glb' } },
        },
      },
    }),
    false,
  );
  assert.equal(
    hasVerifiedFemaleCharacterModel({
      version: 1,
      packs: {
        female: {
          id: 'female',
          modelUrl: '/assets/characters/female/female_character.glb',
          hasDistinctFemaleMesh: true,
          clips: { idle: { url: '/assets/characters/female/idle.glb' } },
        },
      },
    }),
    true,
  );
});

test('Babylon AnimationGroup retargeting binds Mixamo bone names cleanly in NullEngine', () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);

  const hips = new TransformNode('mixamorig:Hips', scene);
  const spine = new TransformNode('mixamorig:Spine', scene);
  spine.parent = hips;

  const sourceHips = new TransformNode('mixamorig:Hips', scene);
  const sourceSpine = new TransformNode('mixamorig:Spine', scene);
  const sourceAnim = new Animation('hipsY', 'position.y', 30, Animation.ANIMATIONTYPE_FLOAT);
  sourceAnim.setKeys([
    { frame: 0, value: 0.9 },
    { frame: 30, value: 1.0 },
  ]);
  const sourceGroup = new AnimationGroup('idle', scene);
  sourceGroup.addTargetedAnimation(sourceAnim, sourceHips);
  sourceGroup.addTargetedAnimation(sourceAnim.clone(), sourceSpine);

  const retargeted = retargetAnimationGroupToHierarchy(
    sourceGroup,
    [hips, spine],
    'player_idle',
    scene,
  );
  assert.ok(retargeted);
  assert.equal(retargeted.targetedAnimations.length, 2);
  assert.equal(retargeted.targetedAnimations[0].target, hips);

  const animator = new LocomotionAnimator({
    idle: adaptBabylonAnimationGroup(retargeted),
  });
  assert.equal(animator.isClipPlaying('idle'), true);

  animator.dispose();
  retargeted.dispose();
  sourceGroup.dispose();
  scene.dispose();
  engine.dispose();
});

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

test('Player and TrafficAI gracefully fall back when Mixamo GLBs are missing and update animation state from real motion', async () => {
  ensureOffscreenCanvasShim();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  const loader = new MixamoCharacterLoader(scene);

  const camera = new ThirdPersonCamera(
    scene,
    { addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement,
    physics,
    new InputManager(),
    { initialYaw: 0, initialPitch: -0.2 },
  );

  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: 0, y: 1.4, z: 10 },
  });
  camera.setExcludedCollider(player.collider);

  // Missing manifest URL returns false cleanly without throwing or hiding capsule fallback.
  const loaded = await player.loadCharacterVisual(
    loader,
    'basic',
    'http://127.0.0.1:0/nonexistent/manifest.json',
  );
  assert.equal(loaded, false);
  assert.equal(player.hasLoadedCharacterVisual(), false);
  assert.equal(player.mesh.isVisible, true);

  // Settle on ground -> idle
  const idleInput = createHeldInput([]);
  for (let i = 0; i < 20; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idleInput, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    chunks.update(player.getPosition(), 1 / 60);
  }
  assert.equal(player.getAnimationState(), 'idle');

  // Walk forward -> walk
  const walkInput = createHeldInput(['KeyW']);
  for (let i = 0; i < 15; i++) {
    player.fixedUpdate(1 / 60, walkInput, camera);
    physics.step(1 / 60);
    player.syncAfterPhysics();
  }
  assert.equal(player.getAnimationState(), 'walk');

  // Aim + strafe left -> strafeLeft
  const strafeLeftInput = createHeldInput(['Mouse2', 'KeyA']);
  camera.update(1 / 60, player.getPosition());
  // Inject mouse button down via camera input reference:
  const aimCam = new ThirdPersonCamera(
    scene,
    { addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement,
    physics,
    strafeLeftInput,
    { initialYaw: 0, initialPitch: -0.2 },
  );
  aimCam.update(1 / 60, player.getPosition());
  for (let i = 0; i < 10; i++) {
    player.fixedUpdate(1 / 60, strafeLeftInput, aimCam);
    physics.step(1 / 60);
    player.syncAfterPhysics();
  }
  assert.equal(player.getAnimationState(), 'strafeLeft');

  // Sprint -> run state
  const sprintInput = createHeldInput(['KeyW', 'ShiftLeft']);
  for (let i = 0; i < 15; i++) {
    player.fixedUpdate(1 / 60, sprintInput, camera);
    physics.step(1 / 60);
    player.syncAfterPhysics();
  }
  assert.equal(player.getAnimationState(), 'run');

  // Jump -> jump state
  player.captureFrameInput({
    wasKeyPressed: (c: string) => c === 'Space',
  } as unknown as InputManager);
  player.fixedUpdate(1 / 60, sprintInput, camera);
  physics.step(1 / 60);
  player.syncAfterPhysics();
  assert.equal(player.getAnimationState(), 'jump');

  // TrafficAI pedestrians track walking animation state without altering density or nav speed
  const traffic = new TrafficAI(scene, physics, ecsWorld, roadGraph, {
    maxVehicles: 4,
    spawnInterval: 10,
    pedestrianDensity: 0.5,
    characterLoader: loader,
    pedestrianManifestUrl: 'http://127.0.0.1:0/nonexistent/manifest.json',
  });
  for (let i = 0; i < 10; i++) {
    traffic.update(i * 20, 1 / 60, new Vector3(0, 1, 0));
    physics.world.step();
  }
  assert.ok(traffic.getPedestrianCount() > 0);
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    if (mesh.name.startsWith('trafficAI_pedestrian_')) {
      assert.equal(traffic.getPedestrianAnimationState(eid), 'walk');
    }
  }

  traffic.dispose();
  player.dispose();
  await loader.dispose();
  aimCam.dispose();
  camera.dispose();
  chunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('Real converted Mixamo GLBs load via MixamoCharacterLoader and drive Player + TrafficAI animations', async () => {
  ensureOffscreenCanvasShim();
  const prevXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
  (globalThis as Record<string, unknown>).XMLHttpRequest = class extends EventTarget {
    private _method = 'GET';
    private _url = '';
    private _headers: Headers | null = null;
    public readyState = 0;
    public responseType = '';
    public status = 0;
    public statusText = '';
    public responseURL = '';
    public response: unknown = null;
    public responseText = '';
    public onload: (() => void) | null = null;
    public onreadystatechange: (() => void) | null = null;
    public onerror: ((err: unknown) => void) | null = null;

    open(method: string, url: string) {
      this._method = method;
      this._url = url;
      this.readyState = 1;
    }
    setRequestHeader() {}
    getResponseHeader(name: string) {
      return this._headers?.get(name.toLowerCase()) ?? null;
    }
    abort() {}
    async send() {
      try {
        const res = await fetch(this._url, { method: this._method });
        this._headers = res.headers;
        this.status = res.status;
        this.statusText = res.statusText;
        this.responseURL = res.url;
        const buf = await res.arrayBuffer();
        this.response = this.responseType === 'arraybuffer' ? buf : new TextDecoder().decode(buf);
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

  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const filePath = path.join(process.cwd(), 'public', cleanUrl);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': filePath.endsWith('.json') ? 'application/json' : 'model/gltf-binary',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const manifestUrl = `http://127.0.0.1:${address.port}/assets/characters/manifest.json`;

  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  const loader = new MixamoCharacterLoader(scene);

  const camera = new ThirdPersonCamera(
    scene,
    { addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement,
    physics,
    new InputManager(),
    { initialYaw: 0, initialPitch: -0.2 },
  );
  const strafeLeftInput = createHeldInput(['Mouse2', 'KeyA']);
  const aimCam = new ThirdPersonCamera(
    scene,
    { addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement,
    physics,
    strafeLeftInput,
    { initialYaw: 0, initialPitch: -0.2 },
  );

  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: 0, y: 1.4, z: 10 },
  });
  camera.setExcludedCollider(player.collider);

  try {
    const manifest = await loader.getManifest(manifestUrl);
    assert.ok(manifest?.packs?.basic);
    assert.equal(hasVerifiedFemaleCharacterModel(manifest), false);

    const loaded = await player.loadCharacterVisual(loader, 'basic', manifestUrl);
    assert.equal(loaded, true);
    assert.equal(player.hasLoadedCharacterVisual(), true);
    assert.equal(player.mesh.isVisible, false);

    const idleInput = createHeldInput([]);
    for (let i = 0; i < 20; i++) {
      player.fixedUpdate(1 / 60, idleInput, camera);
      physics.step(1 / 60);
      player.syncAfterPhysics();
      chunks.update(player.getPosition(), 1 / 60);
    }
    assert.equal(player.getActiveAnimationClip(), 'idle');

    const walkInput = createHeldInput(['KeyW']);
    for (let i = 0; i < 15; i++) {
      player.fixedUpdate(1 / 60, walkInput, camera);
      physics.step(1 / 60);
      player.syncAfterPhysics();
    }
    assert.equal(player.getActiveAnimationClip(), 'walk');

    aimCam.update(1 / 60, player.getPosition());
    for (let i = 0; i < 10; i++) {
      player.fixedUpdate(1 / 60, strafeLeftInput, aimCam);
      physics.step(1 / 60);
      player.syncAfterPhysics();
    }
    assert.equal(player.getActiveAnimationClip(), 'strafeLeft');

    const sprintInput = createHeldInput(['KeyW', 'ShiftLeft']);
    for (let i = 0; i < 15; i++) {
      player.fixedUpdate(1 / 60, sprintInput, camera);
      physics.step(1 / 60);
      player.syncAfterPhysics();
    }
    assert.equal(player.getActiveAnimationClip(), 'run');

    player.captureFrameInput({
      wasKeyPressed: (c: string) => c === 'Space',
    } as unknown as InputManager);
    player.fixedUpdate(1 / 60, sprintInput, camera);
    physics.step(1 / 60);
    player.syncAfterPhysics();
    assert.equal(player.getActiveAnimationClip(), 'jump');

    const traffic = new TrafficAI(scene, physics, ecsWorld, roadGraph, {
      maxVehicles: 2,
      spawnInterval: 10,
      pedestrianDensity: 0.5,
      characterLoader: loader,
      pedestrianManifestUrl: manifestUrl,
    });
    for (let i = 0; i < 5; i++) {
      traffic.update(i * 20, 1 / 60, new Vector3(0, 1, 0));
      physics.world.step();
    }
    // Wait for async GLB instantiation of spawned pedestrians.
    await new Promise((r) => setTimeout(r, 100));
    for (let i = 5; i < 10; i++) {
      traffic.update(i * 20, 1 / 60, new Vector3(0, 1, 0));
      physics.world.step();
    }
    assert.ok(traffic.getPedestrianCount() > 0);
    let checkedPedestrians = 0;
    for (const [eid, mesh] of ecsWorld.meshes.entries()) {
      if (mesh.name.startsWith('trafficAI_pedestrian_')) {
        checkedPedestrians++;
        const anim = traffic.getPedestrianAnimator(eid);
        assert.ok(anim);
        assert.equal(anim.getAvailableClipKeys().has('walk'), true);
        assert.equal(anim.getActiveClipKey(), 'walk');
        assert.equal(mesh.isVisible, false);
      }
    }
    assert.ok(checkedPedestrians > 0);

    traffic.dispose();
  } finally {
    player.dispose();
    await loader.dispose();
    aimCam.dispose();
    camera.dispose();
    chunks.dispose();
    roadGraph.dispose();
    basic.dispose();
    physics.dispose();
    scene.dispose();
    engine.dispose();
    server.close();
    if (prevXhr === undefined) {
      delete (globalThis as Record<string, unknown>).XMLHttpRequest;
    } else {
      (globalThis as Record<string, unknown>).XMLHttpRequest = prevXhr;
    }
  }
});

