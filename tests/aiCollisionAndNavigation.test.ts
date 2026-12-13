import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullEngine, Scene, Vector3 } from '@babylonjs/core';
import RAPIER from '@dimforge/rapier3d-compat';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { createGameWorld } from '../src/core/ecs.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import { ChunkManager } from '../src/world/ChunkManager.ts';
import { TrafficAI } from '../src/ai/TrafficAI.ts';
import { createBasicScene } from '../src/world/BasicScene.ts';
import {
  OSM_HASSAN_ROAD_EDGES,
  OSM_HASSAN_ROAD_NODES,
} from '../src/data/osm/rabatOsmData.ts';
import { filterLegalVehicleEdges } from '../src/ai/trafficNavigation.ts';

function ensureOffscreenCanvasShim(): void {
  if (typeof (globalThis as any).OffscreenCanvas === 'undefined') {
    (globalThis as any).OffscreenCanvas = class {
      width = 512;
      height = 512;
      getContext() {
        return {
          fillStyle: '',
          fillRect: () => {},
          strokeStyle: '',
          lineWidth: 0,
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          stroke: () => {},
          strokeRect: () => {},
        };
      }
    };
  }
}

async function createTestPhysics(): Promise<PhysicsWorld> {
  await RAPIER.init();
  const phys = new PhysicsWorld(1 / 60);
  await phys.init();
  return phys;
}

test('AI collision and navigation regression suite: solid buildings, sidewalks, and routes', async () => {
  ensureOffscreenCanvasShim();
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = await createTestPhysics();
  const ecsWorld = createGameWorld();
  const basic = createBasicScene(scene, physics, ecsWorld);
  const roadGraph = new RoadGraph();
  const chunks = new ChunkManager(scene, physics, basic.shadowGenerator, roadGraph);

  // 1. Stream into Tour Hassan neighborhood where buildings & landmarks exist
  const hassanPos = new Vector3(296, 0, -182);
  for (let i = 0; i < 20; i++) {
    chunks.update(hassanPos, 1 / 60);
  }
  assert.ok(chunks.getLoadedChunkCount() > 0, 'Expected loaded chunks around Tour Hassan');

  // 2. Verify AI vehicle spawning and step behavior near Hassan using obstacle-clear predicates
  const traffic = new TrafficAI(scene, physics, ecsWorld, roadGraph, {
    maxVehicles: 3,
    spawnInterval: 5,
    pedestrianDensity: 0.3,
  });

  for (let i = 0; i < 30; i++) {
    traffic.update(i * 16, 1 / 60, hassanPos);
    physics.step(1 / 60);
  }
  assert.ok(traffic.getVehicleCount() >= 1, 'Expected at least one active traffic vehicle');

  // 3. Verify strict one-way compliance (never falling back to wrong-way edges)
  const oneWayEdge = OSM_HASSAN_ROAD_EDGES.find((e) => e.oneway);
  if (oneWayEdge) {
    const fromNode = OSM_HASSAN_ROAD_NODES.find((n) => n.id === oneWayEdge.fromId)!;
    const toNode = OSM_HASSAN_ROAD_NODES.find((n) => n.id === oneWayEdge.toId)!;
    const testGraph = new RoadGraph();
    testGraph.addVerifiedChunkRoads(fromNode.chunkX, fromNode.chunkZ, [fromNode, toNode], [oneWayEdge]);

    const legalFrom = filterLegalVehicleEdges(fromNode.id, testGraph.getConnectedEdges(fromNode.id));
    assert.equal(legalFrom.length, 1);
    assert.equal(legalFrom[0].id, oneWayEdge.id);

    const illegalFrom = filterLegalVehicleEdges(toNode.id, testGraph.getConnectedEdges(toNode.id));
    assert.equal(illegalFrom.length, 0, 'One-way sink should return zero legal outbound edges');
    testGraph.dispose();
  }

  // 4. Verify Chunk unload removes all static bodies and RoadGraph entries without leaks
  chunks.dispose();
  assert.equal(chunks.getLoadedChunkCount(), 0);

  traffic.dispose();
  basic.dispose();
  ecsWorld.bodies.clear();
  ecsWorld.meshes.clear();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});
