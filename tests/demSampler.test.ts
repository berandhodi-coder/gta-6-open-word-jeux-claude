import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NullEngine, Scene, Vector3, VertexBuffer } from '@babylonjs/core';
import {
  getDemSamplingStatus,
  loadDemAsset,
  resetDemSamplerForTests,
  sampleDemChunkHeightfield,
  sampleDemElevationAtWorldDetailed,
  sampleDemElevationDetailed,
  sampleRawGeoTiffInNode,
  setDemAssetForTests,
  type DemGridAsset,
} from '../src/world/demSampler.ts';
import {
  queryTerrainFootprint,
  queryTerrainHeight,
  sampleChunkHeightfieldSurfaceY,
  sampleConformingRoadProfile,
} from '../src/world/terrainHeight.ts';
import { WATER_BED_Y } from '../src/world/rabatWater.ts';
import { getOsmNodeById, getOsmNodesForChunk } from '../src/world/rabatOsmIndex.ts';
import { geoToWorld, worldToGeo, WORLD_MAX_COORD, WORLD_MIN_COORD } from '../src/world/rabatGeo.ts';
import {
  ChunkManager,
  DEFAULT_DEM_PILOT_BOUNDS,
  DEFAULT_DEM_TEST_BOUNDS,
  DEFAULT_OSM_DEM_TEST_BOUNDS,
  DEM_HEIGHTFIELD_CELLS,
} from '../src/world/ChunkManager.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { createBasicScene } from '../src/world/BasicScene.ts';
import {
  capturePreviousTransforms,
  createGameWorld,
  syncEcsToMeshes,
  syncPhysicsToEcs,
} from '../src/core/ecs.ts';
import { InputManager } from '../src/core/InputManager.ts';
import { Player } from '../src/player/Player.ts';
import { ThirdPersonCamera } from '../src/player/ThirdPersonCamera.ts';
import { Car } from '../src/vehicles/Car.ts';
import { TrafficAI } from '../src/ai/TrafficAI.ts';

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

test('DEM preprocessed asset metadata matches verified N34+N33 raw Copernicus COGs (Predictor=3 decoded)', async () => {
  resetDemSamplerForTests();
  const ok = await loadDemAsset();
  assert.equal(ok, true);

  const status = getDemSamplingStatus();
  assert.equal(status.status, 'loaded');
  assert.equal(status.source, 'preprocessed-grid');
  assert.deepEqual(status.dimensions, { cols: 181, rows: 181 });

  const rawJson = JSON.parse(fs.readFileSync('public/data/rabat-dem-grid.json', 'utf8'));
  assert.equal(rawJson.crs, 'EPSG:4326');
  assert.equal(rawJson.units, 'meters');
  assert.equal(rawJson.rowOrder, 'north-to-south');
  assert.equal(rawJson.colOrder, 'west-to-east');
  assert.equal(rawJson.nodata, -9999);
  assert.equal(rawJson.missingTiles.length, 0);
  assert.equal(rawJson.sourceTiles.length, 2);
  assert.equal(rawJson.stats.validSamples, 181 * 181);
  assert.equal(rawJson.stats.nodataSamples, 0);

  // Confirm fused N34+N33 asset covers ALL four corners of the 13 km x 13 km Rabat-Sale world
  const corners = [
    worldToGeo(WORLD_MIN_COORD, WORLD_MIN_COORD), // NW
    worldToGeo(WORLD_MAX_COORD, WORLD_MIN_COORD), // NE
    worldToGeo(WORLD_MIN_COORD, WORLD_MAX_COORD), // SW
    worldToGeo(WORLD_MAX_COORD, WORLD_MAX_COORD), // SE
  ];
  for (const c of corners) {
    assert.ok(c.lat >= rawJson.bounds.minLat && c.lat <= rawJson.bounds.maxLat);
    assert.ok(c.lon >= rawJson.bounds.minLon && c.lon <= rawJson.bounds.maxLon);
    assert.equal(sampleDemElevationDetailed(c.lat, c.lon).valid, true);
  }

  // Cross-check representative N34 + N33 locations against direct Predictor=3 raw GeoTIFF reads
  const checkpoints = [
    { name: 'Rabat Origin (Hassan, N34)', x: 0, z: 0 },
    { name: 'Tour Hassan (N34)', x: 296, z: -182 },
    { name: 'Sale Test Plateau (N34)', x: 1850, z: -1750 },
    { name: 'Atlantic Ocean Offshore (N34)', x: -2000, z: -1000 },
    { name: 'Bouregreg River (N34)', x: 1500, z: -265 },
    { name: 'Agdal Core (N33)', x: -2122, z: 2672 },
    { name: 'Hay Riad Core (N33)', x: -3691, z: 5510 },
  ];

  for (const pt of checkpoints) {
    const geo = worldToGeo(pt.x, pt.z);
    const gridSample = sampleDemElevationDetailed(geo.lat, geo.lon);
    const rawTiffVal = await sampleRawGeoTiffInNode(geo.lat, geo.lon);
    assert.equal(gridSample.valid, true, `Expected valid DEM sample at ${pt.name}`);
    assert.ok(rawTiffVal !== null, `Expected raw TIFF value at ${pt.name}`);
    // Preprocessed grid (~76m spacing) vs 30m pixel sample should agree closely on smooth features
    assert.ok(
      Math.abs(gridSample.elevationY - rawTiffVal) < 8.0,
      `${pt.name}: grid=${gridSample.elevationY.toFixed(2)}m vs raw=${rawTiffVal.toFixed(2)}m`,
    );
  }

  // Verify N34/N33 lat = 34.0 boundary continuity (zero step or missing row artifact)
  const boundaryLats = [34.00055, 34.00028, 34.0, 33.99972, 33.99945];
  const boundaryElevs: number[] = [];
  for (const lat of boundaryLats) {
    const s = sampleDemElevationDetailed(lat, -6.826);
    const raw = await sampleRawGeoTiffInNode(lat, -6.826);
    assert.equal(s.valid, true, `Expected valid boundary sample at lat=${lat}`);
    assert.ok(raw !== null, `Expected valid raw TIFF sample at lat=${lat}`);
    assert.ok(
      Math.abs(s.elevationY - raw) < 6.0,
      `Boundary lat=${lat}: grid=${s.elevationY.toFixed(2)}m vs raw=${raw.toFixed(2)}m`,
    );
    boundaryElevs.push(s.elevationY);
  }
  for (let i = 1; i < boundaryElevs.length; i++) {
    const stepDiff = Math.abs(boundaryElevs[i] - boundaryElevs[i - 1]);
    assert.ok(
      stepDiff < 3.0,
      `Expected smooth elevation across lat=34.0 seam, got jump ${stepDiff.toFixed(2)}m between ${boundaryLats[i - 1]} and ${boundaryLats[i]}`,
    );
  }

  // Verify ocean is ~0m while northern Salé and southern Hay Riad plateaus are >35m
  assert.ok(Math.abs(sampleDemElevationAtWorldDetailed(-2000, -1000).elevationY) < 0.5);
  assert.ok(sampleDemElevationAtWorldDetailed(1850, -1750).elevationY > 35);
  assert.ok(sampleDemElevationAtWorldDetailed(-3691, 5510).elevationY > 40);
});

test('DEM coordinate mapping enforces North(-Z)/South(+Z), West(-X)/East(+X), row orientation, and rejects NoData/missing assets', async () => {
  resetDemSamplerForTests();

  // 1. Missing asset never silently succeeds
  const missingOk = await loadDemAsset('public/data/does-not-exist-dem.json');
  assert.equal(missingOk, false);
  assert.equal(getDemSamplingStatus().status, 'error');
  assert.equal(getDemSamplingStatus().source, 'fallback');

  const unloadedSample = sampleDemElevationAtWorldDetailed(1850, -1750);
  assert.equal(unloadedSample.valid, false);
  assert.equal(unloadedSample.reason, 'asset-unavailable');

  const unloadedChunk = sampleDemChunkHeightfield(18, -18, 4);
  assert.equal(unloadedChunk.valid, false);
  assert.equal(unloadedChunk.reason, 'asset-unavailable');

  // 2. Malformed asset fails validation cleanly
  assert.equal(setDemAssetForTests({ crs: 'EPSG:3857' }), false);
  assert.equal(getDemSamplingStatus().status, 'error');

  // 3. Synthetic asymmetric grid to catch swapped axes, reversed rows, or bad offsets
  const synthetic: DemGridAsset = {
    crs: 'EPSG:4326',
    units: 'meters',
    rowOrder: 'north-to-south',
    colOrder: 'west-to-east',
    bounds: { minLat: 34.0, maxLat: 34.04, minLon: -6.85, maxLon: -6.80 },
    dimensions: { cols: 2, rows: 2 },
    nodata: -9999,
    grid: [
      // Row 0 = North (maxLat = 34.04): West=10, East=20
      [10, 20],
      // Row 1 = South (minLat = 34.00): West=30, East=40
      [30, 40],
    ],
  };
  assert.equal(setDemAssetForTests(synthetic), true);

  // NW corner -> row 0, col 0 -> 10m
  assert.ok(Math.abs(sampleDemElevationDetailed(34.04, -6.85).elevationY - 10) < 1e-6);
  // NE corner -> row 0, col 1 -> 20m
  assert.ok(Math.abs(sampleDemElevationDetailed(34.04, -6.80).elevationY - 20) < 1e-6);
  // SW corner -> row 1, col 0 -> 30m
  assert.ok(Math.abs(sampleDemElevationDetailed(34.0, -6.85).elevationY - 30) < 1e-6);
  // SE corner -> row 1, col 1 -> 40m
  assert.ok(Math.abs(sampleDemElevationDetailed(34.0, -6.80).elevationY - 40) < 1e-6);
  // Center -> bilinear average = 25m
  assert.ok(Math.abs(sampleDemElevationDetailed(34.02, -6.825).elevationY - 25) < 1e-6);

  // World axis check: moving North (-Z) decreases elevation from 25 toward 10/20, moving East (+X) increases toward 20/40
  const centerWorld = geoToWorld(34.02, -6.825);
  const northSample = sampleDemElevationAtWorldDetailed(centerWorld.x, centerWorld.z - 500);
  const southSample = sampleDemElevationAtWorldDetailed(centerWorld.x, centerWorld.z + 500);
  const westSample = sampleDemElevationAtWorldDetailed(centerWorld.x - 500, centerWorld.z);
  const eastSample = sampleDemElevationAtWorldDetailed(centerWorld.x + 500, centerWorld.z);
  assert.ok(northSample.elevationY < southSample.elevationY, 'Expected North (-Z) to map to Row 0 (10/20) and South (+Z) to Row 1 (30/40)');
  assert.ok(westSample.elevationY < eastSample.elevationY, 'Expected West (-X) to map to Col 0 (10/30) and East (+X) to Col 1 (20/40)');

  // 4. Out-of-bounds and NoData rejection
  const oob = sampleDemElevationDetailed(33.97, -6.85); // South of 34.0 (missing N33)
  assert.equal(oob.valid, false);
  assert.equal(oob.reason, 'out-of-bounds');

  synthetic.grid[0][1] = -9999;
  const nodataRes = sampleDemElevationDetailed(34.03, -6.81);
  assert.equal(nodataRes.valid, false);
  assert.equal(nodataRes.reason, 'nodata');

  resetDemSamplerForTests();
});

test('ChunkManager keeps DEM disabled by default and builds matched rendered terrain + Rapier collision in opt-in test patch', async () => {
  ensureOffscreenCanvasShim();
  resetDemSamplerForTests();
  const loaded = await loadDemAsset();
  assert.equal(loaded, true);

  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);

  // 1. Verify disabled by default -> flat terrain at Salé pilot chunk (18, -22) & Central Plaza (0,0)
  assert.equal(chunks.enableDemTerrain, false);
  const testCenter = new Vector3(1850, 0, -2150);
  for (let i = 0; i < 15; i++) {
    chunks.update(testCenter, 1 / 60);
  }
  assert.equal(chunks.isDemChunkActive(18, -22), false);
  assert.ok(scene.meshes.some((m) => m.name === 'landDeck_18_-22'));
  assert.equal(scene.meshes.some((m) => m.name.startsWith('demTerrain_')), false);
  assert.equal(chunks.sampleLoadedGroundY(1845, -2200), 0);

  physics.step(1 / 60);
  const RAPIER = physics.rapier;
  const flatRay = new RAPIER.Ray({ x: 1800, y: 100, z: -2200 }, { x: 0, y: -1, z: 0 });
  const flatHit = physics.world.castRay(flatRay, 200, true);
  assert.ok(flatHit);
  assert.ok(Math.abs((100 - flatHit.timeOfImpact) - 0) < 0.05);

  chunks.dispose();

  // 2. Enable opt-in DEM terrain in ChunkManager across Salé pilot 2x2 patch [18..19, -22..-21]
  const demChunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  demChunks.enableDemTerrain = true;
  assert.deepEqual(demChunks.demTestBounds, DEFAULT_DEM_TEST_BOUNDS);
  assert.deepEqual(DEFAULT_DEM_PILOT_BOUNDS, {
    minChunkX: 18,
    maxChunkX: 19,
    minChunkZ: -22,
    maxChunkZ: -21,
  });

  for (let i = 0; i < 20; i++) {
    demChunks.update(testCenter, 1 / 60);
  }
  physics.step(1 / 60);
  assert.equal(demChunks.getLoadedChunkCount(), 9);

  // Verify ALL 4 pilot chunks are active DEM terrain, while neighbor (20, -22) remains flat
  const pilotCoords: ReadonlyArray<readonly [number, number]> = [
    [18, -22],
    [19, -22],
    [18, -21],
    [19, -21],
  ];
  for (const [cx, cz] of pilotCoords) {
    assert.equal(demChunks.isDemChunkActive(cx, cz), true, `Expected DEM active at (${cx},${cz})`);
    assert.ok(scene.meshes.some((m) => m.name === `demTerrain_${cx}_${cz}`));
  }
  assert.equal(demChunks.isDemChunkActive(20, -22), false);
  assert.ok(scene.meshes.some((m) => m.name === 'landDeck_20_-22'));

  // 3. Verify rendered mesh vertices have real non-constant DEM elevations, upward normals,
  //    exact boundary continuity, and match Rapier heightfield raycasts!
  let globalMinY = Number.POSITIVE_INFINITY;
  let globalMaxY = Number.NEGATIVE_INFINITY;

  const seamVerticesX1850East = new Map<number, number>();
  const seamVerticesX1850West = new Map<number, number>();

  for (const [cx, cz] of pilotCoords) {
    const mesh = scene.meshes.find((m) => m.name === `demTerrain_${cx}_${cz}`)!;
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind)!;
    const normals = mesh.getVerticesData(VertexBuffer.NormalKind)!;
    assert.equal(positions.length, (DEM_HEIGHTFIELD_CELLS + 1) ** 2 * 3);

    for (let i = 0; i < positions.length; i += 3) {
      const vx = positions[i];
      const vy = positions[i + 1];
      const vz = positions[i + 2];
      const ny = normals[i + 1];

      assert.ok(ny > 0.5, `Expected upward terrain normal at (${vx},${vz}), got ny=${ny}`);
      if (vy < globalMinY) globalMinY = vy;
      if (vy > globalMaxY) globalMaxY = vy;

      if (cx === 18 && Math.abs(vx - 1850) < 1e-4) {
        seamVerticesX1850East.set(Math.round(vz * 100), vy);
      }
      if (cx === 19 && Math.abs(vx - 1850) < 1e-4) {
        seamVerticesX1850West.set(Math.round(vz * 100), vy);
      }

      // Check Rapier heightfield matches rendered vertex elevation at interior points
      // (avoid exact chunk outer boundary where flat neighbor collider touches, and
      // filter to HeightField colliders so pilot buildings standing on the slope don't occlude terrain)
      const chunkWorldX = cx * 100;
      const chunkWorldZ = cz * 100;
      if (Math.abs(vx - chunkWorldX) < 48 && Math.abs(vz - chunkWorldZ) < 48) {
        const ray = new RAPIER.Ray({ x: vx, y: 200, z: vz }, { x: 0, y: -1, z: 0 });
        const hit = physics.world.castRay(
          ray,
          300,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          (collider) => collider.shape.type === RAPIER.ShapeType.HeightField,
        );
        assert.ok(hit, `Expected Rapier heightfield hit at (${vx}, ${vz})`);
        const hitY = 200 - hit.timeOfImpact;
        assert.ok(
          Math.abs(hitY - vy) < 0.05,
          `Rapier height (${hitY.toFixed(3)}) must match rendered mesh vertex (${vy.toFixed(3)}) at (${vx},${vz})`,
        );
      }
    }
  }

  assert.ok(
    globalMaxY - globalMinY > 5.0,
    `Expected significant real DEM elevation variation in pilot patch, got ${globalMinY.toFixed(2)}..${globalMaxY.toFixed(2)}m`,
  );

  // Verify shared boundary seam continuity at x = 1850 between (18, -22) and (19, -22)
  assert.ok(seamVerticesX1850East.size >= 9);
  for (const [zKey, eastY] of seamVerticesX1850East.entries()) {
    const westY = seamVerticesX1850West.get(zKey);
    assert.ok(westY !== undefined, `Expected matching seam vertex at z=${zKey / 100}`);
    assert.ok(Math.abs(eastY - westY) < 1e-5, `Seam mismatch at x=1850, z=${zKey / 100}: ${eastY} vs ${westY}`);
  }

  // 4. Verify Player stands on elevated DEM road and walks across chunk seam (18,-22) -> (19,-22)
  const spawnGroundY = demChunks.sampleLoadedGroundY(1845, -2200);
  assert.ok(spawnGroundY > 25, `Expected Salé pilot road elevation >25m, got ${spawnGroundY}`);
  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(scene, createFakeCanvas(), physics, camInput, {
    initialYaw: 0,
    initialPitch: -0.2,
  });
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: 1845, y: spawnGroundY + 1.4, z: -2200 },
  });
  camera.setExcludedCollider(player.collider);

  const idle = createKeyInput([]);
  for (let i = 0; i < 30; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idle, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
  }
  assert.equal(player.isGrounded, true, 'Player should settle cleanly on elevated DEM pilot road');

  const moveEast = createKeyInput(['KeyD']);
  const walkStart = player.getPosition().clone();
  for (let i = 0; i < 120; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveEast, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    syncEcsToMeshes(ecsWorld, 1);
    demChunks.update(player.getPosition(), 1 / 60);
  }
  const walkEnd = player.getPosition();
  assert.ok(walkStart.x < 1850 && walkEnd.x > 1854, `Expected player to cross x=1850 DEM seam, got x=${walkEnd.x}`);
  assert.equal(player.isGrounded, true, 'Player should remain grounded across sloped DEM chunk seam');

  const endGroundY = demChunks.sampleLoadedGroundY(walkEnd.x, walkEnd.z);
  const playerFootY = walkEnd.y - Player.TOTAL_HEIGHT * 0.5;
  assert.ok(
    Math.abs(playerFootY - endGroundY) < 0.35,
    `Player feet (${playerFootY.toFixed(2)}m) should track DEM surface (${endGroundY.toFixed(2)}m)`,
  );

  // 5. Cleanup & missing-asset fallback inside ChunkManager
  player.dispose();
  camera.dispose();
  demChunks.dispose();
  assert.equal(demChunks.getDemDiagnostics().activeChunks.length, 0);

  resetDemSamplerForTests();
  const fallbackChunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  fallbackChunks.enableDemTerrain = true;
  fallbackChunks.update(testCenter, 1 / 60);
  assert.equal(fallbackChunks.isDemChunkActive(19, -21), false);
  assert.equal(fallbackChunks.getDemDiagnostics().lastFallbackReason, 'asset-unavailable');
  assert.ok(scene.meshes.some((m) => m.name === 'landDeck_19_-21'));

  fallbackChunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('ChunkManager opt-in southern patch spans lat=34.0 N34/N33 boundary seamlessly with matched Rapier collision', async () => {
  ensureOffscreenCanvasShim();
  resetDemSamplerForTests();
  const loaded = await loadDemAsset();
  assert.equal(loaded, true);

  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();

  // Chunks (-35, 25) and (-35, 26) are dry, non-OSM, and straddle lat = 34.0 (z = 2504.69 m)
  const southernChunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  southernChunks.enableDemTerrain = true;
  southernChunks.demTestBounds = {
    minChunkX: -35,
    maxChunkX: -35,
    minChunkZ: 25,
    maxChunkZ: 26,
  };

  const focusPos = new Vector3(-3500, 0, 2550);
  for (let i = 0; i < 15; i++) {
    southernChunks.update(focusPos, 1 / 60);
  }
  physics.step(1 / 60);

  assert.equal(southernChunks.isDemChunkActive(-35, 25), true);
  assert.equal(southernChunks.isDemChunkActive(-35, 26), true);

  const meshNorth = scene.meshes.find((m) => m.name === 'demTerrain_-35_25')!;
  const meshSouth = scene.meshes.find((m) => m.name === 'demTerrain_-35_26')!;
  assert.ok(meshNorth && meshSouth);

  const posNorth = meshNorth.getVerticesData(VertexBuffer.PositionKind)!;
  const posSouth = meshSouth.getVerticesData(VertexBuffer.PositionKind)!;

  // Verify exact chunk seam continuity at z = 2550 (across N33/N34 boundary)
  const northEdgeZ2550 = new Map<number, number>();
  const southEdgeZ2550 = new Map<number, number>();
  for (let i = 0; i < posNorth.length; i += 3) {
    if (Math.abs(posNorth[i + 2] - 2550) < 1e-4) {
      northEdgeZ2550.set(Math.round(posNorth[i] * 100), posNorth[i + 1]);
    }
  }
  for (let i = 0; i < posSouth.length; i += 3) {
    if (Math.abs(posSouth[i + 2] - 2550) < 1e-4) {
      southEdgeZ2550.set(Math.round(posSouth[i] * 100), posSouth[i + 1]);
    }
  }
  assert.ok(northEdgeZ2550.size >= 9);
  for (const [xKey, yN] of northEdgeZ2550.entries()) {
    const yS = southEdgeZ2550.get(xKey);
    assert.ok(yS !== undefined);
    assert.ok(Math.abs(yN - yS) < 1e-5);
  }

  // Verify Rapier heightfield hits interior of N33 chunk (-35, 26)
  const sampleN33 = sampleDemElevationAtWorldDetailed(-3500, 2600);
  assert.equal(sampleN33.valid, true);
  assert.ok(sampleN33.elevationY > 20, `Expected N33 elevation >20m at (-3500, 2600), got ${sampleN33.elevationY}`);

  const RAPIER = physics.rapier;
  const ray = new RAPIER.Ray({ x: -3500, y: 200, z: 2600 }, { x: 0, y: -1, z: 0 });
  const hit = physics.world.castRay(ray, 300, true);
  assert.ok(hit);
  const hitY = 200 - hit.timeOfImpact;
  assert.ok(Math.abs(hitY - sampleN33.elevationY) < 0.05);

  southernChunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('terrainHeight single elevation API distinguishes DEM, flat fallback, water, and invalid states cleanly', async () => {
  resetDemSamplerForTests();

  // Disabled DEM returns documented flat fallback without pretending to be DEM
  const disabledLand = queryTerrainHeight(1850, -2200, { useDem: false });
  assert.equal(disabledLand.elevationY, 0);
  assert.equal(disabledLand.valid, true);
  assert.equal(disabledLand.source, 'flat-fallback');
  assert.equal(disabledLand.reason, 'dem-disabled');

  const disabledWater = queryTerrainHeight(-2000, -1000, { useDem: false });
  assert.equal(disabledWater.elevationY, WATER_BED_Y);
  assert.equal(disabledWater.reason, 'water');

  // Unloaded asset when useDem=true explicitly marks valid=false + asset-unavailable
  const missingDem = queryTerrainHeight(1850, -2200, { useDem: true });
  assert.equal(missingDem.valid, false);
  assert.equal(missingDem.source, 'flat-fallback');
  assert.equal(missingDem.reason, 'asset-unavailable');
  assert.equal(missingDem.elevationY, 0);

  // Loaded asset queries real elevation on dry pilot land and rejects water
  assert.equal(await loadDemAsset(), true);
  const pilotCenter = queryTerrainHeight(1850, -2200, { useDem: true });
  assert.equal(pilotCenter.valid, true);
  assert.equal(pilotCenter.source, 'dem');
  assert.equal(pilotCenter.reason, 'ok');
  assert.ok(pilotCenter.elevationY > 30 && pilotCenter.elevationY < 50);

  const waterWithDem = queryTerrainHeight(1500, -265, { useDem: true });
  assert.equal(waterWithDem.valid, false);
  assert.equal(waterWithDem.source, 'flat-fallback');
  assert.equal(waterWithDem.reason, 'water');
  assert.equal(waterWithDem.elevationY, WATER_BED_Y);

  // Footprint query returns non-zero relief across sloped pilot building footprint
  const fp = queryTerrainFootprint(1868, -2168, 22, 22, { useDem: true });
  assert.equal(fp.valid, true);
  assert.equal(fp.source, 'dem');
  assert.ok(fp.maxY >= fp.minY);
  assert.ok(fp.centerY >= fp.minY && fp.centerY <= fp.maxY);

  // Out-of-bounds query outside asset envelope reports out-of-bounds
  const oob = queryTerrainHeight(50000, 50000, { useDem: true });
  assert.equal(oob.valid, false);
  assert.equal(oob.reason, 'out-of-bounds');
  assert.equal(oob.elevationY, 0);

  resetDemSamplerForTests();
});

test('Pilot [18..19, -22..-21] integrates conforming roads/sidewalks, slope-anchored buildings/trees, Car driving, and TrafficAI', async () => {
  ensureOffscreenCanvasShim();
  resetDemSamplerForTests();
  assert.equal(await loadDemAsset(), true);

  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  chunks.enableDemTerrain = true;

  const pilotFocus = new Vector3(1850, 0, -2150);
  for (let i = 0; i < 20; i++) {
    chunks.update(pilotFocus, 1 / 60);
  }
  physics.step(1 / 60);

  const pilotCoords: ReadonlyArray<readonly [number, number]> = [
    [18, -22],
    [19, -22],
    [18, -21],
    [19, -21],
  ];

  // Confirm pilot area has zero OSM roads/water interference and builds 4 connected road crosses + 22 buildings
  let totalBuildings = 0;
  let totalTrees = 0;
  for (const [cx, cz] of pilotCoords) {
    assert.equal(getOsmNodesForChunk(cx, cz).length, 0);
    assert.equal(chunks.isDemChunkActive(cx, cz), true);

    for (const prefix of ['roadX', 'roadZ', 'markingX', 'markingZ']) {
      const roadMesh = scene.meshes.find((m) => m.name === `${prefix}_${cx}_${cz}`);
      assert.ok(roadMesh, `Missing ${prefix}_${cx}_${cz} in DEM pilot`);
      const pos = roadMesh.getVerticesData(VertexBuffer.PositionKind)!;
      const normals = roadMesh.getVerticesData(VertexBuffer.NormalKind)!;
      const indices = roadMesh.getIndices()!;
      const ys: number[] = [];

      // Check every triangle: top-surface triangles must wind upward (+Y), vertical skirt triangles sit at ny~0
      let topTriCount = 0;
      for (let ti = 0; ti < indices.length; ti += 3) {
        const i0 = indices[ti];
        const i1 = indices[ti + 1];
        const i2 = indices[ti + 2];
        const ny0 = normals[i0 * 3 + 1];
        const ny1 = normals[i1 * 3 + 1];
        const ny2 = normals[i2 * 3 + 1];
        const isTopTri = ny0 > 0.5 && ny1 > 0.5 && ny2 > 0.5;
        if (isTopTri) {
          topTriCount++;
          for (const vi of [i0, i1, i2]) {
            const vx = pos[vi * 3];
            const vy = pos[vi * 3 + 1];
            const vz = pos[vi * 3 + 2];
            // Clamp 1mm inside chunk bounds at the outer pilot perimeter (x=1950 / z=-2050) where
            // [min, max) chunk indexing crosses into an intentionally flat outside-pilot neighbor.
            const qx = vx >= cx * 100 + 50 ? cx * 100 + 49.999 : vx;
            const qz = vz >= cz * 100 + 50 ? cz * 100 + 49.999 : vz;
            const expectedGround = chunks.sampleLoadedGroundY(qx, qz);
            assert.ok(
              Math.abs(vy - expectedGround) < 0.12,
              `Expected ${roadMesh.name} top vertex (${vy.toFixed(2)}) near ground (${expectedGround.toFixed(2)}) at (${vx},${vz})`,
            );
          }
        }
      }
      assert.ok(topTriCount > 0, `Expected upward-facing top triangles on ${roadMesh.name}`);
      for (let i = 0; i < pos.length; i += 3) {
        ys.push(pos[i + 1]);
      }
      if (prefix.startsWith('road')) {
        assert.ok(
          Math.max(...ys) - Math.min(...ys) > 1.0,
          `Expected ${roadMesh.name} to slope with real terrain`,
        );
      }
    }

    for (const side of [-1, 1]) {
      for (const prefix of ['sidewalkX', 'sidewalkZ']) {
        const sw = scene.meshes.find((m) => m.name === `${prefix}_${cx}_${cz}_${side}`);
        assert.ok(sw, `Missing ${sw?.name ?? `${prefix}_${cx}_${cz}_${side}`}`);
        const normals = sw.getVerticesData(VertexBuffer.NormalKind)!;
        assert.ok(normals.some((ny, idx) => idx % 3 === 1 && ny > 0.5));
      }
    }

    const chunkBuildings = scene.meshes.filter((m) => m.name.startsWith(`building_${cx}_${cz}_`));
    assert.ok(chunkBuildings.length > 0, `Expected buildings in pilot chunk (${cx},${cz})`);
    const RAPIER = physics.rapier;
    for (const bMesh of chunkBuildings) {
      totalBuildings++;
      bMesh.computeWorldMatrix(true);
      const bi = bMesh.getBoundingInfo().boundingBox;
      const minX = bi.minimumWorld.x;
      const maxX = bi.maximumWorld.x;
      const minZ = bi.minimumWorld.z;
      const maxZ = bi.maximumWorld.z;
      const minY = bi.minimumWorld.y;
      const maxY = bi.maximumWorld.y;
      const centerX = (minX + maxX) * 0.5;
      const centerZ = (minZ + maxZ) * 0.5;

      const groundCorners = [
        chunks.sampleLoadedGroundY(centerX, centerZ),
        chunks.sampleLoadedGroundY(minX, minZ),
        chunks.sampleLoadedGroundY(maxX, minZ),
        chunks.sampleLoadedGroundY(minX, maxZ),
        chunks.sampleLoadedGroundY(maxX, maxZ),
      ];
      const minCornerY = Math.min(...groundCorners);
      const maxCornerY = Math.max(...groundCorners);
      assert.ok(
        minY <= minCornerY - 1.0,
        `Building ${bMesh.name} floats on slope: bottom=${minY.toFixed(2)} > minCorner=${minCornerY.toFixed(2)}`,
      );
      assert.ok(
        maxY >= maxCornerY + 5.0,
        `Building ${bMesh.name} buried uphill: top=${maxY.toFixed(2)} vs maxCorner=${maxCornerY.toFixed(2)}`,
      );

      // Verify Rapier static box collider matches rendered building roof elevation
      const roofRay = new RAPIER.Ray({ x: centerX, y: maxY + 20, z: centerZ }, { x: 0, y: -1, z: 0 });
      const roofHit = physics.world.castRay(
        roofRay,
        40,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        (collider) => collider.shape.type === RAPIER.ShapeType.Cuboid,
      );
      assert.ok(roofHit, `Expected Rapier box collider roof hit for ${bMesh.name}`);
      const roofHitY = maxY + 20 - roofHit.timeOfImpact;
      assert.ok(
        Math.abs(roofHitY - maxY) < 0.05,
        `Building collider roof (${roofHitY.toFixed(2)}) must match mesh top (${maxY.toFixed(2)}) for ${bMesh.name}`,
      );
    }

    const chunkTrunks = scene.meshes.filter((m) => m.name.startsWith(`trunk_${cx}_${cz}_`));
    for (const trunk of chunkTrunks) {
      totalTrees++;
      const gY = chunks.sampleLoadedGroundY(trunk.position.x, trunk.position.z);
      assert.ok(Math.abs(trunk.position.y - (gY + 1.85)) < 0.05);
    }
  }
  assert.equal(totalBuildings, 22);
  assert.equal(totalTrees, 9);
  assert.ok(roadGraph.getNodeCount() >= 4);

  // Verify dynamic Car drives cleanly on sloped pilot road (18,-22) -> (19,-22)
  const carSpawnGround = chunks.sampleLoadedGroundY(1835, -2197);
  const car = new Car(scene, physics, ecsWorld, basic.shadowGenerator, {
    name: 'pilotTestCar',
    position: { x: 1835, y: carSpawnGround + 1.0, z: -2197 },
    yaw: Math.PI * 0.5,
  });
  car.setOccupied(true);

  const settleInput = createKeyInput([]);
  for (let i = 0; i < 30; i++) {
    capturePreviousTransforms(ecsWorld);
    car.fixedUpdate(1 / 60, settleInput);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    syncEcsToMeshes(ecsWorld, 1);
    car.updateVisuals();
  }
  const settledPos = car.chassisBody.translation();
  assert.ok(
    settledPos.y > carSpawnGround && settledPos.y < carSpawnGround + 2.5,
    `Car settled awkwardly on slope: chassisY=${settledPos.y.toFixed(2)} vs ground=${carSpawnGround.toFixed(2)}`,
  );

  const accelInput = createKeyInput(['KeyW']);
  for (let i = 0; i < 120; i++) {
    capturePreviousTransforms(ecsWorld);
    car.fixedUpdate(1 / 60, accelInput);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    syncEcsToMeshes(ecsWorld, 1);
    car.updateVisuals();
    chunks.update(car.getPosition(), 1 / 60);
  }
  const endCarPos = car.chassisBody.translation();
  const endCarGround = chunks.sampleLoadedGroundY(endCarPos.x, endCarPos.z);
  const telemetry = car.getTelemetry();
  assert.ok(endCarPos.x > settledPos.x + 8, `Expected car to drive east uphill on pilot road, moved dx=${(endCarPos.x - settledPos.x).toFixed(2)}`);
  assert.ok(telemetry.speedKmh > 10, `Expected car speed >10 km/h, got ${telemetry.speedKmh}`);
  assert.ok(Math.abs(endCarPos.y - endCarGround) < 2.5, `Car chassis (${endCarPos.y.toFixed(2)}) lost ground (${endCarGround.toFixed(2)})`);

  // Verify TrafficAI spawns vehicles & pedestrians tracking terrain groundY
  const traffic = new TrafficAI(scene, physics, ecsWorld, roadGraph, {
    maxVehicles: 4,
    spawnInterval: 0,
    pedestrianDensity: 1.0,
    sampleGroundY: (x, z) => chunks.sampleLoadedGroundY(x, z),
  });
  for (let step = 0; step < 8; step++) {
    traffic.update(step * 100, 0.05, new Vector3(1850, endCarGround, -2200));
  }
  assert.ok(traffic.getVehicleCount() > 0, 'Expected ambient AI vehicle on pilot RoadGraph');
  for (const [eid, body] of ecsWorld.bodies.entries()) {
    const mesh = ecsWorld.meshes.get(eid);
    if (!mesh) continue;
    const pos = body.translation();
    const gY = chunks.sampleLoadedGroundY(pos.x, pos.z);
    if (mesh.name.startsWith('trafficAI_vehicle_')) {
      assert.ok(Math.abs(pos.y - (gY + 0.63)) < 0.05, `AI vehicle y=${pos.y.toFixed(2)} vs expected ${(gY + 0.63).toFixed(2)}`);
    } else if (mesh.name.startsWith('trafficAI_ped_')) {
      assert.ok(Math.abs(pos.y - (gY + 0.94)) < 0.05, `AI ped y=${pos.y.toFixed(2)} vs expected ${(gY + 0.94).toFixed(2)}`);
    }
  }

  // Verify outside-pilot Central Plaza remains flat at y=0 even if enableDemTerrain is true
  chunks.update(new Vector3(0, 0, 0), 1 / 60);
  assert.equal(chunks.isDemChunkActive(0, 0), false);
  assert.equal(chunks.sampleLoadedGroundY(0, 0), 0);

  traffic.dispose();
  car.dispose();
  chunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('sampleConformingRoadProfile samples centerline and both road edges cleanly and explicitly rejects invalid samples', async () => {
  resetDemSamplerForTests();

  const from = getOsmNodeById('osm_n_1722671523')!;
  const to = getOsmNodeById('osm_n_1722671557')!;
  assert.ok(from && to);

  // 1. Unloaded DEM explicitly fails without substituting 0
  const unloaded = sampleConformingRoadProfile(from.x, from.z, to.x, to.z, 10);
  assert.equal(unloaded.valid, false);
  assert.equal(unloaded.reason, 'asset-unavailable');
  assert.equal(unloaded.stations.length, 0);

  assert.equal(await loadDemAsset(), true);

  // 2. Degenerate length/width rejects cleanly
  const degen = sampleConformingRoadProfile(from.x, from.z, from.x + 0.05, from.z, 10);
  assert.equal(degen.valid, false);
  assert.equal(degen.reason, 'degenerate-segment');

  // 3. Water-crossing segment rejects with 'water'
  const waterSeg = sampleConformingRoadProfile(1400, -265, 1550, -265, 10);
  assert.equal(waterSeg.valid, false);
  assert.equal(waterSeg.reason, 'water');

  // 4. Out-of-bounds segment rejects with 'out-of-bounds'
  const oobSeg = sampleConformingRoadProfile(50000, 50000, 50060, 50000, 10);
  assert.equal(oobSeg.valid, false);
  assert.equal(oobSeg.reason, 'out-of-bounds');

  // 5. Inactive chunk resolver callback rejects perimeter/inactive segments cleanly
  const inactiveRes = sampleConformingRoadProfile(from.x, from.z, to.x, to.z, 10, {
    resolveSurfaceY: () => null,
  });
  assert.equal(inactiveRes.valid, false);
  assert.equal(inactiveRes.reason, 'inactive-dem-chunk');

  // 6. Valid Avenue Sidi Mohammed Ben Abdellah segment samples continuous slope along centerline + left/right edges
  const validProfile = sampleConformingRoadProfile(from.x, from.z, to.x, to.z, 10);
  assert.equal(validProfile.valid, true);
  assert.equal(validProfile.reason, 'ok');
  assert.equal(validProfile.width, 10);
  assert.ok(validProfile.stations.length >= 20);
  for (const st of validProfile.stations) {
    assert.ok(st.centerY > 28 && st.centerY < 40);
    assert.ok(st.leftY > 28 && st.leftY < 40);
    assert.ok(st.rightY > 28 && st.rightY < 40);
    const spanAcross = Math.hypot(st.rightX - st.leftX, st.rightZ - st.leftZ);
    assert.ok(Math.abs(spanAcross - 10) < 1e-4, `Expected 10m lateral road width, got ${spanAcross}`);
  }
  const firstSt = validProfile.stations[0];
  const lastSt = validProfile.stations[validProfile.stations.length - 1];
  assert.ok(firstSt.centerY - lastSt.centerY > 1.5, 'Expected real downhill slope along Avenue Sidi Mohammed Ben Abdellah');

  resetDemSamplerForTests();
});

test('Milestone 13D OSM pilot [-29..-28, 10..11] conforms verified OSM roads, markings, colliders, infill buildings, Player walking, and Car driving', async () => {
  ensureOffscreenCanvasShim();
  resetDemSamplerForTests();
  assert.equal(await loadDemAsset(), true);

  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld(1 / 60);
  await physics.init();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();

  // 1. Verify enableDemTerrain=true + enableOsmDemTerrain=false preserves Milestone 13C isolation (OSM chunks remain flat!)
  const isolatedChunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  isolatedChunks.enableDemTerrain = true;
  assert.equal(isolatedChunks.enableOsmDemTerrain, false);
  assert.deepEqual(isolatedChunks.osmDemTestBounds, DEFAULT_OSM_DEM_TEST_BOUNDS);
  const osmFocus = new Vector3(-2850, 0, 1050);
  for (let i = 0; i < 15; i++) {
    isolatedChunks.update(osmFocus, 1 / 60);
  }
  assert.equal(isolatedChunks.isDemChunkActive(-29, 11), false);
  assert.ok(scene.meshes.some((m) => m.name === 'landDeck_-29_11'));
  const flatOsmMesh = scene.meshes.find((m) => m.name === 'osmRoad_osm_e_1722671523_1722671557')!;
  assert.ok(flatOsmMesh);
  assert.ok(Math.abs(flatOsmMesh.position.y - 0.05) < 1e-4);
  isolatedChunks.dispose();

  // 2. Enable opt-in OSM DEM pilot in Agdal [-29..-28, 10..11]
  const osmChunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);
  osmChunks.enableDemTerrain = true;
  osmChunks.enableOsmDemTerrain = true;

  for (let i = 0; i < 20; i++) {
    osmChunks.update(osmFocus, 1 / 60);
  }
  physics.step(1 / 60);

  const osmPilotCoords: ReadonlyArray<readonly [number, number]> = [
    [-29, 10],
    [-28, 10],
    [-29, 11],
    [-28, 11],
  ];
  for (const [cx, cz] of osmPilotCoords) {
    assert.equal(osmChunks.isDemChunkActive(cx, cz), true, `Expected DEM active at OSM pilot chunk (${cx},${cz})`);
    assert.ok(scene.meshes.some((m) => m.name === `demTerrain_${cx}_${cz}`));
  }
  // Immediate loaded neighbors outside pilot must stay flat (landDeck)
  assert.equal(osmChunks.isDemChunkActive(-27, 11), false);
  assert.ok(scene.meshes.some((m) => m.name === 'landDeck_-27_11'));
  assert.equal(osmChunks.isDemChunkActive(-29, 12), false);
  assert.ok(scene.meshes.some((m) => m.name === 'landDeck_-29_12'));

  // 3. Verify all 6 interior verified OSM segments conform cleanly to hillside slopes with matched Rapier TriMesh
  const conformedEdgeIds = [
    'osm_e_11804364531_3004353407', // Avenue Sidi Mohammed Ben Abdellah (secondary, 10m, markings)
    'osm_e_1722671523_1722671557',  // Avenue Sidi Mohammed Ben Abdellah (secondary, 10m, markings)
    'osm_e_1722671557_1722671588',  // Avenue Sidi Mohammed Ben Abdellah (secondary, 10m, cross-chunk (-29,11)->(-28,10))
    'osm_e_896616877_1722671557',   // Rue Rais Sebbata (residential, 7.5m, 6.4m hill)
    'osm_e_896619616_1722671588',   // Rue Ahmed Ben Aboud (residential, 7.5m)
    'osm_e_896616877_896619616',    // Rue Omar Esslaoui (residential, 7.5m)
  ];

  const RAPIER = physics.rapier;
  for (const edgeId of conformedEdgeIds) {
    const roadMesh = scene.meshes.find((m) => m.name === `osmRoad_${edgeId}`);
    assert.ok(roadMesh, `Expected conforming mesh osmRoad_${edgeId}`);
    const positions = roadMesh.getVerticesData(VertexBuffer.PositionKind)!;
    const normals = roadMesh.getVerticesData(VertexBuffer.NormalKind)!;
    const indices = roadMesh.getIndices()!;
    assert.ok(positions.length > 60, `Expected tessellated conforming road geometry on osmRoad_${edgeId}`);

    let topTriCount = 0;
    let minTopY = Number.POSITIVE_INFINITY;
    let maxTopY = Number.NEGATIVE_INFINITY;
    for (let ti = 0; ti < indices.length; ti += 3) {
      const i0 = indices[ti];
      const i1 = indices[ti + 1];
      const i2 = indices[ti + 2];
      const ny0 = normals[i0 * 3 + 1];
      const ny1 = normals[i1 * 3 + 1];
      const ny2 = normals[i2 * 3 + 1];
      if (ny0 > 0.5 && ny1 > 0.5 && ny2 > 0.5) {
        topTriCount++;
        const cx = (positions[i0 * 3] + positions[i1 * 3] + positions[i2 * 3]) / 3;
        const cy = (positions[i0 * 3 + 1] + positions[i1 * 3 + 1] + positions[i2 * 3 + 1]) / 3;
        const cz = (positions[i0 * 3 + 2] + positions[i1 * 3 + 2] + positions[i2 * 3 + 2]) / 3;
        minTopY = Math.min(minTopY, cy);
        maxTopY = Math.max(maxTopY, cy);

        const groundY = osmChunks.sampleLoadedGroundY(cx, cz);
        assert.ok(
          cy > groundY && cy < groundY + 0.14,
          `Expected ${roadMesh.name} top triangle (${cy.toFixed(3)}) cleanly above ground (${groundY.toFixed(3)})`,
        );

        // Verify matching Rapier TriMesh collider sits flush with visual top road surface
        const ray = new RAPIER.Ray({ x: cx, y: cy + 5, z: cz }, { x: 0, y: -1, z: 0 });
        const hit = physics.world.castRay(
          ray,
          10,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          (col) => col.shape.type === RAPIER.ShapeType.TriMesh,
        );
        assert.ok(hit, `Expected Rapier TriMesh hit on ${roadMesh.name} at (${cx.toFixed(1)}, ${cz.toFixed(1)})`);
        const hitY = cy + 5 - hit.timeOfImpact;
        assert.ok(
          Math.abs(hitY - cy) < 0.06,
          `Rapier TriMesh (${hitY.toFixed(3)}) must match ${roadMesh.name} visual top (${cy.toFixed(3)})`,
        );
      }
    }
    assert.ok(topTriCount > 16, `Expected upward top triangles on ${roadMesh.name}`);
    assert.ok(maxTopY - minTopY > 1.0, `Expected real elevation relief on ${roadMesh.name}, got ${(maxTopY - minTopY).toFixed(2)}m`);
  }

  // Secondary avenue yellow center markings must conform above asphalt with upward normals
  for (const secondaryId of [
    'osm_e_11804364531_3004353407',
    'osm_e_1722671523_1722671557',
    'osm_e_1722671557_1722671588',
  ]) {
    const markMesh = scene.meshes.find((m) => m.name === `osmMark_${secondaryId}`);
    assert.ok(markMesh, `Expected conforming marking mesh osmMark_${secondaryId}`);
    const mPos = markMesh.getVerticesData(VertexBuffer.PositionKind)!;
    const mNorm = markMesh.getVerticesData(VertexBuffer.NormalKind)!;
    assert.ok(mPos.length >= 18, `Expected subdivided marking mesh for ${secondaryId}`);
    for (let i = 0; i < mPos.length; i += 3) {
      assert.ok(mNorm[i + 1] > 0.5, `Expected upward normal on ${markMesh.name}`);
      const gY = osmChunks.sampleLoadedGroundY(mPos[i], mPos[i + 2]);
      assert.ok(mPos[i + 1] > gY + 0.05 && mPos[i + 1] < gY + 0.16);
    }
  }

  // Perimeter edges exiting pilot bounds must fall back cleanly to flat (no 32m hillside cliff ramps)
  const perimeterExit = scene.meshes.find((m) => m.name === 'osmRoad_osm_e_3004353407_11909461122');
  assert.ok(perimeterExit);
  assert.ok(Math.abs(perimeterExit.position.y - 0.05) < 1e-4);

  // Verify surrounding infill buildings & trees sit anchored cleanly on sloped hillside
  for (const [cx, cz] of osmPilotCoords) {
    const buildings = scene.meshes.filter((m) => m.name.startsWith(`building_${cx}_${cz}_`));
    for (const bMesh of buildings) {
      bMesh.computeWorldMatrix(true);
      const bi = bMesh.getBoundingInfo().boundingBox;
      const minX = bi.minimumWorld.x;
      const maxX = bi.maximumWorld.x;
      const minZ = bi.minimumWorld.z;
      const maxZ = bi.maximumWorld.z;
      const centerX = (minX + maxX) * 0.5;
      const centerZ = (minZ + maxZ) * 0.5;
      const minCorner = Math.min(
        osmChunks.sampleLoadedGroundY(centerX, centerZ),
        osmChunks.sampleLoadedGroundY(minX, minZ),
        osmChunks.sampleLoadedGroundY(maxX, minZ),
        osmChunks.sampleLoadedGroundY(minX, maxZ),
        osmChunks.sampleLoadedGroundY(maxX, maxZ),
      );
      assert.ok(
        bi.minimumWorld.y <= minCorner - 1.0,
        `Infill building ${bMesh.name} floats above OSM slope`,
      );
    }
  }

  // 4. Verify Player walks from terrain onto & across Avenue Sidi Mohammed Ben Abdellah
  const fromNode = getOsmNodeById('osm_n_1722671523')!;
  const midNode = getOsmNodeById('osm_n_1722671557')!;
  const roadDir = new Vector3(midNode.x - fromNode.x, 0, midNode.z - fromNode.z).normalize();
  const roadYaw = Math.atan2(roadDir.x, roadDir.z);

  const camInput = new InputManager();
  const camera = new ThirdPersonCamera(scene, createFakeCanvas(), physics, camInput, {
    initialYaw: roadYaw,
    initialPitch: -0.2,
  });

  // Start ~8m off-road west of midpoint, walk diagonally across Avenue Sidi Mohammed Ben Abdellah
  const startWalkX = -2920;
  const startWalkZ = 1104;
  const walkGround = osmChunks.sampleLoadedGroundY(startWalkX, startWalkZ);
  const player = new Player(scene, physics, ecsWorld, basic.shadowGenerator, {
    startPosition: { x: startWalkX, y: walkGround + 1.4, z: startWalkZ },
  });
  camera.setExcludedCollider(player.collider);

  const idle = createKeyInput([]);
  for (let i = 0; i < 30; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, idle, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
  }
  assert.equal(player.isGrounded, true);

  const moveRightAndFwd = createKeyInput(['KeyD', 'KeyW']);
  for (let i = 0; i < 150; i++) {
    capturePreviousTransforms(ecsWorld);
    player.fixedUpdate(1 / 60, moveRightAndFwd, camera);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    player.syncAfterPhysics();
    syncEcsToMeshes(ecsWorld, 1);
    osmChunks.update(player.getPosition(), 1 / 60);
  }
  const walkedPos = player.getPosition();
  assert.ok(Math.hypot(walkedPos.x - startWalkX, walkedPos.z - startWalkZ) > 8.0);
  assert.equal(player.isGrounded, true, 'Player should remain grounded across sloped OSM road');
  const walkEndGround = osmChunks.sampleLoadedGroundY(walkedPos.x, walkedPos.z);
  const footY = walkedPos.y - Player.TOTAL_HEIGHT * 0.5;
  assert.ok(
    Math.abs(footY - walkEndGround) < 0.35,
    `Player feet (${footY.toFixed(2)}m) should track OSM slope/road (${walkEndGround.toFixed(2)}m)`,
  );
  player.dispose();
  camera.dispose();

  // 5. Verify dynamic Car drives smoothly along sloped Avenue Sidi Mohammed Ben Abdellah,
  //    through node 1722671557 across chunk seam (-29, 11) -> (-28, 10) onto osm_e_1722671557_1722671588!
  const spawnX = fromNode.x + roadDir.x * 20;
  const spawnZ = fromNode.z + roadDir.z * 20;
  const carSpawnY = osmChunks.sampleLoadedGroundY(spawnX, spawnZ);
  const car = new Car(scene, physics, ecsWorld, basic.shadowGenerator, {
    name: 'osmRoadCar',
    position: { x: spawnX, y: carSpawnY + 0.9, z: spawnZ },
    yaw: roadYaw,
  });
  car.setOccupied(true);

  for (let i = 0; i < 25; i++) {
    capturePreviousTransforms(ecsWorld);
    car.fixedUpdate(1 / 60, idle);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    syncEcsToMeshes(ecsWorld, 1);
    car.updateVisuals();
  }
  const carStartPos = car.chassisBody.translation();
  assert.ok(
    carStartPos.y > carSpawnY && carStartPos.y < carSpawnY + 2.0,
    `Car should rest cleanly on sloped OSM road (chassisY=${carStartPos.y.toFixed(2)}, ground=${carSpawnY.toFixed(2)})`,
  );

  const driveFwd = createKeyInput(['KeyW']);
  let maxDistAlongRoad = 0;
  for (let i = 0; i < 240; i++) {
    capturePreviousTransforms(ecsWorld);
    car.fixedUpdate(1 / 60, driveFwd);
    physics.step(1 / 60);
    syncPhysicsToEcs(ecsWorld);
    syncEcsToMeshes(ecsWorld, 1);
    car.updateVisuals();
    osmChunks.update(car.getPosition(), 1 / 60);

    const cp = car.chassisBody.translation();
    const gY = osmChunks.sampleLoadedGroundY(cp.x, cp.z);
    assert.ok(
      cp.y > gY - 0.1 && cp.y < gY + 2.5,
      `Car lost ground contact at step ${i}: chassisY=${cp.y.toFixed(2)}, groundY=${gY.toFixed(2)}`,
    );
    const dx = cp.x - spawnX;
    const dz = cp.z - spawnZ;
    maxDistAlongRoad = Math.max(maxDistAlongRoad, dx * roadDir.x + dz * roadDir.z);
  }

  const endCarPos = car.chassisBody.translation();
  assert.ok(
    maxDistAlongRoad > 45 && endCarPos.x > -2890 && endCarPos.z < 1075,
    `Expected car to cross node 1722671557 into chunk (-28, 10), reached (${endCarPos.x.toFixed(1)}, ${endCarPos.z.toFixed(1)}), dist=${maxDistAlongRoad.toFixed(1)}m`,
  );

  car.dispose();
  osmChunks.dispose();
  roadGraph.dispose();
  basic.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});



