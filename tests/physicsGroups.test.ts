import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullEngine, Scene, Vector3 } from '@babylonjs/core';
import {
  COLLISION_GROUPS,
  PhysicsGroup,
  SOLVER_GROUPS,
  areInteractionGroupsCompatible,
  getGroupFilter,
  getGroupMembership,
  packInteractionGroups,
} from '../src/core/PhysicsGroups.ts';
import { PhysicsWorld } from '../src/core/PhysicsWorld.ts';
import { createGameWorld } from '../src/core/ecs.ts';
import { Player } from '../src/player/Player.ts';
import { Car } from '../src/vehicles/Car.ts';
import { RoadGraph } from '../src/data/RoadGraph.ts';
import { TrafficAI } from '../src/ai/TrafficAI.ts';

test('PhysicsGroups pack/unpack and pairwise compatibility match documented collision matrix', () => {
  const packed = packInteractionGroups(
    PhysicsGroup.PLAYER,
    PhysicsGroup.WORLD_STATIC | PhysicsGroup.DYNAMIC_PROP,
  );
  assert.equal(getGroupMembership(packed), PhysicsGroup.PLAYER);
  assert.equal(
    getGroupFilter(packed),
    PhysicsGroup.WORLD_STATIC | PhysicsGroup.DYNAMIC_PROP,
  );

  // World static collides with all actors
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.WORLD_STATIC,
      COLLISION_GROUPS.PLAYER,
    ),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.WORLD_STATIC,
      COLLISION_GROUPS.PLAYER_VEHICLE,
    ),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.WORLD_STATIC,
      COLLISION_GROUPS.AI_VEHICLE,
    ),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.WORLD_STATIC,
      COLLISION_GROUPS.PEDESTRIAN,
    ),
    true,
  );

  // Player collides with vehicles & pedestrians; player vehicle collides with AI & pedestrians
  assert.equal(
    areInteractionGroupsCompatible(COLLISION_GROUPS.PLAYER, COLLISION_GROUPS.AI_VEHICLE),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(COLLISION_GROUPS.PLAYER, COLLISION_GROUPS.PEDESTRIAN),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.PLAYER_VEHICLE,
      COLLISION_GROUPS.AI_VEHICLE,
    ),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.PLAYER_VEHICLE,
      COLLISION_GROUPS.PEDESTRIAN,
    ),
    true,
  );

  // Kinematic ambient AI actors do not snag on each other or other pedestrians
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.AI_VEHICLE,
      COLLISION_GROUPS.AI_VEHICLE,
    ),
    false,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.AI_VEHICLE,
      COLLISION_GROUPS.PEDESTRIAN,
    ),
    false,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.PEDESTRIAN,
      COLLISION_GROUPS.PEDESTRIAN,
    ),
    false,
  );

  // Camera raycast ignores player, vehicles, and pedestrians while hitting world static & crates
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.CAMERA_RAY,
      COLLISION_GROUPS.WORLD_STATIC,
    ),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.CAMERA_RAY,
      COLLISION_GROUPS.DYNAMIC_PROP,
    ),
    true,
  );
  assert.equal(
    areInteractionGroupsCompatible(COLLISION_GROUPS.CAMERA_RAY, COLLISION_GROUPS.PLAYER),
    false,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.CAMERA_RAY,
      COLLISION_GROUPS.PLAYER_VEHICLE,
    ),
    false,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.CAMERA_RAY,
      COLLISION_GROUPS.AI_VEHICLE,
    ),
    false,
  );
  assert.equal(
    areInteractionGroupsCompatible(
      COLLISION_GROUPS.CAMERA_RAY,
      COLLISION_GROUPS.PEDESTRIAN,
    ),
    false,
  );
});

test('Rapier castRay honors CAMERA_RAY and VEHICLE_WHEEL_RAY filters in real physics world', async () => {
  const physics = new PhysicsWorld();
  await physics.init();
  const rapier = physics.rapier;

  // Static wall at z = -10, pedestrian at z = -3, AI car at z = -5, player car at z = -7
  const wallBody = physics.createStaticBox(
    { x: 5, y: 3, z: 0.5 },
    { x: 0, y: 1.5, z: -10 },
  );
  const pedBody = physics.createStaticBox(
    { x: 0.5, y: 1.5, z: 0.5 },
    { x: 0, y: 1.5, z: -3 },
    {
      collisionGroups: COLLISION_GROUPS.PEDESTRIAN,
      solverGroups: SOLVER_GROUPS.PEDESTRIAN,
    },
  );
  const aiCarBody = physics.createStaticBox(
    { x: 1, y: 1, z: 2 },
    { x: 0, y: 1.0, z: -5 },
    {
      collisionGroups: COLLISION_GROUPS.AI_VEHICLE,
      solverGroups: SOLVER_GROUPS.AI_VEHICLE,
    },
  );
  const playerCarBody = physics.createStaticBox(
    { x: 1, y: 1, z: 2 },
    { x: 0, y: 1.0, z: -7 },
    {
      collisionGroups: COLLISION_GROUPS.PLAYER_VEHICLE,
      solverGroups: SOLVER_GROUPS.PLAYER_VEHICLE,
    },
  );

  physics.step();

  const ray = new rapier.Ray({ x: 0, y: 1.5, z: 0 }, { x: 0, y: 0, z: -1 });

  // Unfiltered ray hits the closest body (pedestrian at distance ~2.5)
  const unfilteredHit = physics.world.castRay(ray, 15, true);
  assert.ok(unfilteredHit);
  assert.equal(unfilteredHit.collider.handle, pedBody.collider(0).handle);

  // Camera ray ignores pedestrian, AI vehicle, and player vehicle and hits the wall (~9.5m)
  const camHit = physics.world.castRay(
    ray,
    15,
    true,
    undefined,
    COLLISION_GROUPS.CAMERA_RAY,
  );
  assert.ok(camHit);
  assert.equal(camHit.collider.handle, wallBody.collider(0).handle);

  // Wheel ray ignores AI car and hits wall
  const wheelHit = physics.world.castRay(
    ray,
    15,
    true,
    undefined,
    COLLISION_GROUPS.VEHICLE_WHEEL_RAY,
    playerCarBody.collider(0),
  );
  assert.ok(wheelHit);
  assert.notEqual(wheelHit.collider.handle, aiCarBody.collider(0).handle);
  assert.notEqual(wheelHit.collider.handle, pedBody.collider(0).handle);

  physics.dispose();
});

test('Player, Car, and TrafficAI colliders are assigned explicit collision and solver groups', async () => {
  const engine = new NullEngine();
  const scene = new Scene(engine);
  const physics = new PhysicsWorld();
  await physics.init();
  const ecsWorld = createGameWorld();
  const graph = new RoadGraph();

  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      graph.addChunkRoads(x, z, x * 100, z * 100);
    }
  }

  const player = new Player(scene, physics, ecsWorld);
  const car = new Car(scene, physics, ecsWorld);
  const traffic = new TrafficAI(scene, physics, ecsWorld, graph, {
    maxVehicles: 3,
    spawnInterval: 10,
    pedestrianDensity: 1.0,
  });

  const focus = new Vector3(0, 1, 0);
  for (let i = 0; i < 6; i++) {
    traffic.update(i * 20, 1 / 60, focus);
  }

  assert.equal(player.collider.collisionGroups(), COLLISION_GROUPS.PLAYER);
  assert.equal(player.collider.solverGroups(), SOLVER_GROUPS.PLAYER);
  assert.equal(car.chassisCollider.collisionGroups(), COLLISION_GROUPS.PLAYER_VEHICLE);
  assert.equal(car.chassisCollider.solverGroups(), SOLVER_GROUPS.PLAYER_VEHICLE);

  let foundAiVehicle = false;
  let foundPedestrian = false;
  for (const [eid, mesh] of ecsWorld.meshes.entries()) {
    const body = ecsWorld.bodies.get(eid)!;
    const collider = body.collider(0);
    if (mesh.name.startsWith('trafficAI_vehicle_')) {
      foundAiVehicle = true;
      assert.equal(collider.collisionGroups(), COLLISION_GROUPS.AI_VEHICLE);
      assert.equal(collider.solverGroups(), SOLVER_GROUPS.AI_VEHICLE);
    } else if (mesh.name.startsWith('trafficAI_pedestrian_')) {
      foundPedestrian = true;
      assert.equal(collider.collisionGroups(), COLLISION_GROUPS.PEDESTRIAN);
      assert.equal(collider.solverGroups(), SOLVER_GROUPS.PEDESTRIAN);
    }
  }
  assert.equal(foundAiVehicle, true);
  assert.equal(foundPedestrian, true);

  traffic.dispose();
  car.dispose();
  player.dispose();
  graph.dispose();
  physics.dispose();
  scene.dispose();
  engine.dispose();
});
