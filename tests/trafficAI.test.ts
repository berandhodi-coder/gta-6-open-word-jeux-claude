import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullEngine, Scene, Vector3, type ShadowGenerator } from '@babylonjs/core';
import RAPIER from '@dimforge/rapier3d-compat';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { createGameWorld } from '../src/core/ecs.ts';
import type { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import type { Game } from '../src/core/Game.ts';
import { TrafficAI } from '../src/ai/TrafficAI.ts';
import { TrafficAIController } from '../src/ai/TrafficAIController.ts';
import {
  PEDESTRIAN_CENTER_Y,
  PEDESTRIAN_MAX_SPEED,
  PEDESTRIAN_MIN_SPEED,
  SIDEWALK_OFFSET,
  computeSidewalkEndpoints,
  createPedestrianNavState,
  distanceXZ,
  spawnPedestrianNavNear,
  stepPedestrianNav,
} from '../src/ai/trafficNavigation.ts';

async function createTestPhysics(): Promise<PhysicsWorld> {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const fakePhysics = {
    fixedTimestep: 1 / 60,
    isInitialized: true,
    world,
    rapier: RAPIER,
    dispose(): void {
      if (fakePhysics.isInitialized) {
        world.free();
        fakePhysics.isInitialized = false;
      }
    },
  };
  return fakePhysics as unknown as PhysicsWorld;
}

test('pedestrian speed is normalized by real segment length in [1.0, 1.7] m/s', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  const from = graph.getNode('node_0_0_center')!;
  const to = graph.getNode('node_1_0_center')!;
  const edge = graph.getConnectedEdges(from.id)[0];

  const ped = createPedestrianNavState(edge, from, to, 1, 1.4, 0);
  const endpoints = computeSidewalkEndpoints(from, to, 1);
  assert.ok(Math.abs(endpoints.length - 83.5) < 1e-6);
  assert.equal(ped.position.y, PEDESTRIAN_CENTER_Y);

  // Advance 10 seconds at 1.4 m/s -> should travel exactly 14.0m (not 140m).
  const startPos = { ...ped.position };
  for (let i = 0; i < 600; i++) {
    const res = stepPedestrianNav(ped, 1 / 60, graph, () => 0);
    assert.equal(res, 'active');
  }

  const traveled = distanceXZ(startPos, ped.position);
  assert.ok(Math.abs(traveled - 14.0) < 1e-3, `expected ~14.0m, got ${traveled}`);

  // Spawned speeds stay in realistic walking range.
  for (let i = 0; i < 10; i++) {
    const spawned = spawnPedestrianNavNear(graph, { x: 0, z: 0 }, 50, () => i / 10);
    assert.ok(spawned);
    assert.ok(
      spawned.speed >= PEDESTRIAN_MIN_SPEED && spawned.speed <= PEDESTRIAN_MAX_SPEED,
    );
  }
});

test('dead-end reversal walks back continuously without teleporting', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  const from = graph.getNode('node_0_0_center')!;
  const to = graph.getNode('node_1_0_center')!;
  const edge = graph.getConnectedEdges(from.id)[0];

  const ped = createPedestrianNavState(edge, from, to, 1, 1.5, 0.96);
  let maxStepJump = 0;
  let sawReturn = false;

  for (let step = 0; step < 300; step++) {
    const prev = { ...ped.position };
    const status = stepPedestrianNav(ped, 0.1, graph, () => 0);
    assert.equal(status, 'active');

    const jump = distanceXZ(prev, ped.position);
    if (jump > maxStepJump) {
      maxStepJump = jump;
    }

    if (ped.fromNodeId === to.id && ped.toNodeId === from.id) {
      sawReturn = true;
    }
  }

  assert.equal(sawReturn, true, 'expected pedestrian to reverse at dead end');
  assert.ok(
    maxStepJump <= 1.5 * 0.1 + 1e-6,
    `pedestrian teleported by ${maxStepJump}m in one step`,
  );
  assert.ok(
    Math.abs(Math.abs(ped.position.z) - SIDEWALK_OFFSET) < 1e-6,
    'pedestrian stayed on sidewalk offset',
  );
});

test('junction transitions follow valid connected edges without teleporting', () => {
  const graph = new RoadGraph();
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);
  graph.addChunkRoads(1, 1, 100, 100);

  const n0 = graph.getNode('node_0_0_center')!;
  const n1 = graph.getNode('node_1_0_center')!;
  const n2 = graph.getNode('node_1_1_center')!;
  const edge01 = graph
    .getConnectedEdges(n0.id)
    .find((e) => e.fromId === n1.id || e.toId === n1.id)!;
  const edge12 = graph
    .getConnectedEdges(n2.id)
    .find((e) => e.fromId === n1.id || e.toId === n1.id)!;

  // Approach intersection n1 along edge01 on side +1; corner connects straight to edge12.
  const ped = createPedestrianNavState(edge01, n0, n1, 1, 1.5, 0.98);
  let enteredSecondEdge = false;
  let maxStepJump = 0;

  for (let step = 0; step < 200; step++) {
    const prev = { ...ped.position };
    // Deterministic rng=0 picks closest corner without crossing street unnecessarily.
    const status = stepPedestrianNav(ped, 0.1, graph, () => 0);
    assert.equal(status, 'active');

    const jump = distanceXZ(prev, ped.position);
    if (jump > maxStepJump) {
      maxStepJump = jump;
    }

    if (ped.edgeId === edge12.id || ped.targetEdgeId === edge12.id) {
      enteredSecondEdge = true;
    }
  }

  assert.equal(enteredSecondEdge, true, 'expected transition onto connected edge');
  assert.ok(maxStepJump <= 1.5 * 0.1 + 1e-6);
});

test('removed road chunk invalidates actors in removed chunk and replans actors still on loaded chunks', () => {
  // 1. Two-node graph: removing one chunk leaves zero edges -> pedestrian invalidated.
  const twoNodeGraph = new RoadGraph();
  twoNodeGraph.addChunkRoads(0, 0, 0, 0);
  twoNodeGraph.addChunkRoads(1, 0, 100, 0);

  const from2 = twoNodeGraph.getNode('node_0_0_center')!;
  const to2 = twoNodeGraph.getNode('node_1_0_center')!;
  const edge2 = twoNodeGraph.getConnectedEdges(from2.id)[0];
  const ped2 = createPedestrianNavState(edge2, from2, to2, 1, 1.3, 0.5);

  twoNodeGraph.removeChunkRoads(1, 0);
  assert.equal(stepPedestrianNav(ped2, 0.05, twoNodeGraph), 'invalid');

  // 2. Three-node line (-1,0) - (0,0) - (1,0): removing (1,0)...
  const lineGraph = new RoadGraph();
  lineGraph.addChunkRoads(-1, 0, -100, 0);
  lineGraph.addChunkRoads(0, 0, 0, 0);
  lineGraph.addChunkRoads(1, 0, 100, 0);

  const n0 = lineGraph.getNode('node_0_0_center')!;
  const n1 = lineGraph.getNode('node_1_0_center')!;
  const edge01 = lineGraph
    .getConnectedEdges(n0.id)
    .find((e) => e.fromId === n1.id || e.toId === n1.id)!;

  // Pedestrian still inside chunk (0,0) replans smoothly onto surviving edge (-1,0)-(0,0).
  const pedInsideZero = createPedestrianNavState(edge01, n0, n1, 1, 1.3, 0.1);
  // Pedestrian already inside chunk (1,0) is invalidated when chunk (1,0) unloads.
  const pedInsideOne = createPedestrianNavState(edge01, n0, n1, 1, 1.3, 0.9);

  lineGraph.removeChunkRoads(1, 0);

  const prevInsideZero = { ...pedInsideZero.position };
  assert.equal(stepPedestrianNav(pedInsideZero, 0.1, lineGraph, () => 0), 'active');
  assert.ok(distanceXZ(prevInsideZero, pedInsideZero.position) <= 1.3 * 0.1 + 1e-6);
  assert.equal(stepPedestrianNav(pedInsideOne, 0.1, lineGraph, () => 0), 'invalid');
});

test('TrafficAI and TrafficAIController manage ECS/Rapier lifecycle and idempotent disposal', async () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = await createTestPhysics();
  const ecsWorld = createGameWorld();
  const graph = new RoadGraph();

  // Create 3x3 chunk grid so probing around origin always finds edges.
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      graph.addChunkRoads(x, z, x * 100, z * 100);
    }
  }

  const traffic = new TrafficAI(scene, physics, ecsWorld, graph, {
    maxVehicles: 4,
    spawnInterval: 10,
    maxSpeed: 12,
    pedestrianDensity: 0.5,
  });

  const playerPos = new Vector3(0, 1, 0);
  for (let step = 0; step < 10; step++) {
    traffic.update(step * 20, 1 / 60, playerPos);
    physics.world.step();
  }

  assert.ok(traffic.getVehicleCount() > 0, 'expected spawned AI vehicles');
  assert.ok(traffic.getPedestrianCount() > 0, 'expected spawned AI pedestrians');
  const spawnedBodyCount = physics.world.bodies.len();
  assert.equal(
    spawnedBodyCount,
    traffic.getVehicleCount() + traffic.getPedestrianCount(),
  );
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    if (mesh.name.startsWith('trafficAI_pedestrian_')) {
      const bodyPos = ecsWorld.bodies.get(eid)!.translation();
      assert.ok(Math.abs(bodyPos.y - PEDESTRIAN_CENTER_Y) < 1e-4);
      const rot = ecsWorld.bodies.get(eid)!.rotation();
      assert.ok(Math.abs(rot.x) < 1e-6 && Math.abs(rot.z) < 1e-6);
    }
  }

  // Removing every chunk invalidates all actors on the next update.
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      graph.removeChunkRoads(x, z);
    }
  }
  traffic.update(1000, 1 / 60, playerPos);
  assert.equal(traffic.getVehicleCount(), 0);
  assert.equal(traffic.getPedestrianCount(), 0);
  assert.equal(physics.world.bodies.len(), 0);
  assert.equal(ecsWorld.bodies.size, 0);
  assert.equal(ecsWorld.meshes.size, 0);

  // Controller idempotent start(), updateHUD(), and repeated dispose().
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  const controller = new TrafficAIController(
    scene,
    physics,
    ecsWorld,
    graph,
    {} as ShadowGenerator,
    {} as Game,
  );
  controller.start();
  controller.start(); // second start must not duplicate system or leak entities

  for (let i = 0; i < 40; i++) {
    controller.update(0.1, playerPos);
  }
  const hud = controller.updateHUD({
    stamina: 100,
    maxStamina: 100,
    isSprinting: false,
    isGrounded: true,
    isAiming: false,
    isPointerLocked: false,
    canEnterVehicle: false,
    isDriving: false,
    carTelemetry: null,
    fps: 60,
    loadedChunks: 2,
    timeOfDay: 12,
    mission: null,
  });
  assert.ok(hud.trafficInfo);
  assert.equal(
    hud.trafficInfo.totalEntities,
    controller.getVehicleCount() + controller.getPedestrianCount(),
  );

  // Repeated disposal must be safe and leave zero physics/ECS resources behind.
  traffic.dispose();
  traffic.dispose();
  controller.dispose();
  controller.dispose();

  // Post-dispose updates are harmless no-ops.
  traffic.update(2000, 1 / 60, playerPos);
  controller.update(0.1, playerPos);

  assert.equal(controller.getVehicleCount(), 0);
  assert.equal(controller.getPedestrianCount(), 0);
  assert.equal(physics.world.bodies.len(), 0);
  assert.equal(ecsWorld.bodies.size, 0);
  assert.equal(ecsWorld.meshes.size, 0);

  physics.dispose();
  scene.dispose();
  engine.dispose();
});
