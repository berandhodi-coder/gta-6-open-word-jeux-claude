import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullEngine, Scene, Vector3 } from '@babylonjs/core';
import { hasComponent } from 'bitecs';
import { TrafficAI } from '../src/ai/TrafficAI.ts';
import { AI_VEHICLE_CENTER_Y } from '../src/ai/trafficNavigation.ts';
import { InputManager } from '../src/core/InputManager.ts';
import { COLLISION_GROUPS, SOLVER_GROUPS } from '../src/core/PhysicsGroups.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import {
  DynamicBodyTag,
  KinematicCharacterTag,
  capturePreviousTransforms,
  createGameWorld,
  syncEcsToMeshes,
  syncPhysicsToEcs,
} from '../src/core/ecs.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { Player } from '../src/player/Player.ts';
import { Car } from '../src/vehicles/Car.ts';

test('ambient vehicle promotes without duplicating mesh, rigid body, collider, or ECS entity and returns safely on exit', async () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld();
  await physics.init();
  const ecsWorld = createGameWorld();
  const graph = new RoadGraph();

  // Ground plane so dynamic Car stays supported when promoted
  physics.createStaticBox({ x: 250, y: 0.5, z: 250 }, { x: 0, y: -0.5, z: 0 });

  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      graph.addChunkRoads(x, z, x * 100, z * 100);
    }
  }

  const traffic = new TrafficAI(scene, physics, ecsWorld, graph, {
    maxVehicles: 2,
    spawnInterval: 10,
    pedestrianDensity: 0,
  });

  const focus = new Vector3(0, 1, 0);
  for (let i = 0; i < 6; i++) {
    traffic.update(i * 20, 1 / 60, focus);
    physics.step();
  }

  assert.ok(traffic.getVehicleCount() >= 1);
  // Find exact spawned vehicle entity and position
  let targetEntityId = -1;
  let vehiclePos = new Vector3();
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    if (mesh.name.startsWith('trafficAI_vehicle_')) {
      targetEntityId = eid;
      const pos = ecsWorld.bodies.get(eid)!.translation();
      vehiclePos.set(pos.x, pos.y, pos.z);
      break;
    }
  }
  assert.notEqual(targetEntityId, -1);

  const candidate = traffic.findNearestVehicleInRange(vehiclePos, 4.0);
  assert.ok(candidate);
  assert.equal(candidate.entityId, targetEntityId);

  const bodiesBefore = physics.world.bodies.len();
  const collidersBefore = physics.world.colliders.len();
  const meshesBefore = scene.meshes.length;
  const ecsBodiesBefore = ecsWorld.bodies.size;
  const ecsMeshesBefore = ecsWorld.meshes.size;
  const aiCountBefore = traffic.getVehicleCount();

  const handle = traffic.promoteVehicle(candidate.entityId);
  assert.ok(handle);
  assert.equal(traffic.getVehicleCount(), aiCountBefore - 1);

  // Duplicate promotion must be rejected cleanly
  assert.equal(traffic.promoteVehicle(candidate.entityId), null);

  const promotedCar = Car.fromAmbientVehicle(scene, physics, ecsWorld, handle);
  assert.equal(promotedCar.isPromotedFromAmbient, true);
  assert.equal(promotedCar.entityId, handle.entityId);
  assert.equal(promotedCar.chassisBody, handle.body);
  assert.equal(promotedCar.chassisCollider, handle.collider);
  assert.equal(promotedCar.chassisMesh, handle.mesh);

  // Zero duplication across Rapier, Babylon, and bitECS
  assert.equal(physics.world.bodies.len(), bodiesBefore);
  assert.equal(physics.world.colliders.len(), collidersBefore);
  assert.equal(scene.meshes.length, meshesBefore);
  assert.equal(ecsWorld.bodies.size, ecsBodiesBefore);
  assert.equal(ecsWorld.meshes.size, ecsMeshesBefore);

  assert.equal(
    promotedCar.chassisBody.bodyType(),
    physics.rapier.RigidBodyType.Dynamic,
  );
  assert.equal(
    promotedCar.chassisCollider.collisionGroups(),
    COLLISION_GROUPS.PLAYER_VEHICLE,
  );
  assert.equal(
    promotedCar.chassisCollider.solverGroups(),
    SOLVER_GROUPS.PLAYER_VEHICLE,
  );
  assert.equal(hasComponent(ecsWorld, promotedCar.entityId, DynamicBodyTag), true);
  assert.equal(
    hasComponent(ecsWorld, promotedCar.entityId, KinematicCharacterTag),
    false,
  );

  // Unloading unrelated chunks while driving does not dispose or break the promoted vehicle
  graph.removeChunkRoads(-1, -1);
  traffic.update(1000, 1 / 60, vehiclePos);
  assert.equal(promotedCar.isDisposed(), false);
  assert.equal(promotedCar.chassisBody.isValid(), true);

  // Player enters and exits safely
  const player = new Player(scene, physics, ecsWorld, undefined, {
    startPosition: { x: vehiclePos.x + 1.5, y: 1.4, z: vehiclePos.z },
  });
  player.enterVehicle();
  promotedCar.setOccupied(true);
  assert.equal(player.isInVehicle, true);
  assert.equal(player.collider.isEnabled(), false);

  const input = new InputManager();
  for (let i = 0; i < 5; i++) {
    capturePreviousTransforms(ecsWorld);
    promotedCar.fixedUpdate(1 / 60, input);
    physics.step();
    syncPhysicsToEcs(ecsWorld);
  }
  syncEcsToMeshes(ecsWorld, 1);

  const exitPos = promotedCar.getSafeExitPosition();
  promotedCar.setOccupied(false);
  player.exitVehicle(exitPos, 0);
  assert.equal(player.isInVehicle, false);
  assert.equal(player.collider.isEnabled(), true);

  // Stopped & near road lane -> safely returns to ambient AI without duplicating resources
  assert.equal(promotedCar.canSafelyReturnToAmbient(), true);
  const posAfter = promotedCar.getPosition();
  const fwd = promotedCar.getForwardXZ();
  const yaw = Math.atan2(fwd.x, fwd.z);
  assert.equal(traffic.canReturnVehicle(posAfter, yaw), true);

  const aiCountBeforeReturn = traffic.getVehicleCount();
  const returnHandle = promotedCar.releaseForAmbientReturn();
  assert.ok(returnHandle);
  assert.equal(traffic.returnPromotedVehicle(returnHandle, posAfter, yaw), true);
  assert.equal(traffic.getVehicleCount(), aiCountBeforeReturn + 1);
  assert.equal(
    handle.body.bodyType(),
    physics.rapier.RigidBodyType.KinematicPositionBased,
  );
  assert.equal(handle.collider.collisionGroups(), COLLISION_GROUPS.AI_VEHICLE);
  assert.equal(hasComponent(ecsWorld, handle.entityId, KinematicCharacterTag), true);
  assert.equal(hasComponent(ecsWorld, handle.entityId, DynamicBodyTag), false);

  // Calling dispose on released Car wrapper must be a no-op and NOT kill the returned AI car
  promotedCar.dispose();
  assert.equal(handle.body.isValid(), true);
  assert.equal(handle.mesh.isDisposed(), false);

  // Advancing AI steps returned vehicle at road elevation
  const prevPos = { ...handle.body.translation() };
  traffic.update(1200, 0.25, vehiclePos);
  physics.step();
  const steppedPos = handle.body.translation();
  assert.ok(Math.abs(steppedPos.y - AI_VEHICLE_CENTER_Y) < 0.05);
  assert.ok(
    Math.hypot(steppedPos.x - prevPos.x, steppedPos.z - prevPos.z) > 0.2,
    'returned vehicle should resume AI driving',
  );

  player.dispose();
  traffic.dispose();
  graph.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('disposed, unregistered, fast, or off-road vehicles cannot be promoted or unsafe-returned', async () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld();
  await physics.init();
  const ecsWorld = createGameWorld();
  const graph = new RoadGraph();

  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);

  const traffic = new TrafficAI(scene, physics, ecsWorld, graph, {
    maxVehicles: 2,
    spawnInterval: 10,
    pedestrianDensity: 0,
  });

  traffic.update(20, 1 / 60, new Vector3(0, 1, 0));
  assert.equal(traffic.getVehicleCount(), 1);
  const entityId = ecsWorld.meshes.keys().next().value as number;

  // Unregistered ID rejected
  assert.equal(traffic.promoteVehicle(999999), null);

  // Unload chunks and update so ambient vehicle becomes invalidated & disposed
  graph.removeChunkRoads(0, 0);
  graph.removeChunkRoads(1, 0);
  traffic.update(40, 1 / 60, new Vector3(0, 1, 0));
  assert.equal(traffic.getVehicleCount(), 0);
  assert.equal(traffic.promoteVehicle(entityId), null);

  // Re-add roads and promote a vehicle cleanly
  graph.addChunkRoads(0, 0, 0, 0);
  graph.addChunkRoads(1, 0, 100, 0);
  traffic.update(2000, 1 / 60, new Vector3(0, 1, 0));
  assert.equal(traffic.getVehicleCount(), 1);
  const liveId = ecsWorld.meshes.keys().next().value as number;
  const handle = traffic.promoteVehicle(liveId)!;
  const promotedCar = Car.fromAmbientVehicle(scene, physics, ecsWorld, handle);

  // Moving too fast must block return to AI
  promotedCar.chassisBody.setLinvel({ x: 18, y: 0, z: 0 }, true);
  assert.equal(promotedCar.canSafelyReturnToAmbient(), false);

  // Slow down but place far off-road -> traffic.canReturnVehicle must block return
  promotedCar.chassisBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
  promotedCar.chassisBody.setTranslation({ x: 50, y: 0.72, z: 45 }, true);
  assert.equal(promotedCar.canSafelyReturnToAmbient(), true);
  assert.equal(traffic.canReturnVehicle(promotedCar.getPosition(), 0), false);

  // Shutdown order: TrafficAI disposes first, then active promotedCar disposes cleanly without double-free
  traffic.dispose();
  assert.equal(promotedCar.isDisposed(), false);
  promotedCar.dispose();
  promotedCar.dispose(); // idempotent

  assert.equal(physics.world.bodies.len(), 0);
  assert.equal(ecsWorld.bodies.size, 0);
  assert.equal(ecsWorld.meshes.size, 0);

  graph.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});

test('Player and Car disposal are idempotent and clean up all Rapier, ECS, and Babylon resources', async () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld();
  await physics.init();
  const ecsWorld = createGameWorld();

  const player = new Player(scene, physics, ecsWorld);
  const car = new Car(scene, physics, ecsWorld, undefined, { name: 'testCar' });

  assert.equal(physics.world.bodies.len(), 2);
  assert.equal(ecsWorld.bodies.size, 2);
  assert.equal(ecsWorld.meshes.size, 2);

  player.dispose();
  player.dispose();
  assert.equal(player.isDisposed(), true);
  assert.equal(physics.world.bodies.len(), 1);
  assert.equal(ecsWorld.bodies.size, 1);
  assert.equal(ecsWorld.meshes.size, 1);

  car.dispose();
  car.dispose();
  assert.equal(car.isDisposed(), true);
  assert.equal(physics.world.bodies.len(), 0);
  assert.equal(ecsWorld.bodies.size, 0);
  assert.equal(ecsWorld.meshes.size, 0);

  // Calling dispose on objects created before physics.dispose() after physics.dispose() is also safe
  await physics.init();
  const latePlayer = new Player(scene, physics, ecsWorld);
  const lateCar = new Car(scene, physics, ecsWorld, undefined, { name: 'lateCar' });
  physics.dispose();
  latePlayer.dispose();
  lateCar.dispose();
  assert.equal(ecsWorld.bodies.size, 0);
  assert.equal(ecsWorld.meshes.size, 0);

  scene.dispose();
  engine.dispose();
});
