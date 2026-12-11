import {
  Color3,
  Color4,
  DirectionalLight,
  DynamicTexture,
  HemisphericLight,
  MeshBuilder,
  Quaternion,
  Scene,
  ShadowGenerator,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import { removeEntity, type EntityId } from 'bitecs';
import {
  PreviousTransform,
  Transform,
  spawnDynamicPhysicsEntity,
  type GameWorld,
} from '../core/ecs.ts';
import type { PhysicsWorld, QuatLike, Vec3Like } from '../core/PhysicsWorld.ts';
import {
  WORLD_CENTER_OFFSET,
  WORLD_HALF_SIZE,
  WORLD_MAX_COORD,
  WORLD_MIN_COORD,
  WORLD_SIZE,
} from './worldGeneration.ts';

/**
 * Handle returned by `createBasicScene` exposing test-scene entities and helpers.
 */
export interface BasicSceneHandle {
  testCubeEntity: EntityId;
  shadowGenerator: ShadowGenerator;
  sunLight: DirectionalLight;
  hemiLight: HemisphericLight;
  resetTestCube: () => void;
  dispose: () => void;
}

const CUBE_START_POS = { x: 0, y: 6.5, z: -2 };
const CUBE_START_EULER = { x: 0.35, y: 0.55, z: 0.22 };

/**
 * Builds a clean procedural grid texture for the ground so spatial scale
 * and character movement speed are immediately readable.
 */
function createGroundGridTexture(scene: Scene): DynamicTexture {
  const size = 512;
  const texture = new DynamicTexture('groundGridTex', { width: size, height: size }, scene, true);
  const ctx = texture.getContext();

  ctx.fillStyle = '#2b323c';
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = '#36404d';
  ctx.lineWidth = 2;
  const cells = 4;
  const step = size / cells;
  for (let i = 1; i < cells; i++) {
    const pos = i * step;
    ctx.beginPath();
    ctx.moveTo(pos, 0);
    ctx.lineTo(pos, size);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(size, pos);
    ctx.stroke();
  }

  ctx.strokeStyle = '#4c596b';
  ctx.lineWidth = 4;
  ctx.strokeRect(0, 0, size, size);

  texture.update();
  const tileScale = WORLD_SIZE / 20;
  texture.uScale = tileScale;
  texture.vScale = tileScale;
  texture.anisotropicFilteringLevel = 8;

  return texture;
}

/**
 * Helper to spawn a static box obstacle with both a Babylon mesh and Rapier fixed collider.
 */
function createStaticObstacleBox(
  scene: Scene,
  physics: PhysicsWorld,
  shadowGenerator: ShadowGenerator,
  name: string,
  size: Vec3Like,
  position: Vec3Like,
  material: StandardMaterial,
  staticBodies: RAPIER.RigidBody[],
  rotation?: QuatLike,
): void {
  const mesh = MeshBuilder.CreateBox(
    name,
    { width: size.x, height: size.y, depth: size.z },
    scene,
  );
  mesh.position.set(position.x, position.y, position.z);
  mesh.receiveShadows = true;
  mesh.material = material;

  if (rotation) {
    mesh.rotationQuaternion = new Quaternion(
      rotation.x,
      rotation.y,
      rotation.z,
      rotation.w,
    );
  }

  shadowGenerator.addShadowCaster(mesh);

  const body = physics.createStaticBox(
    { x: size.x * 0.5, y: size.y * 0.5, z: size.z * 0.5 },
    position,
    { friction: 0.85, restitution: 0.08, rotation },
  );
  staticBodies.push(body);
}

/**
 * Helper to spawn a dynamic pushable box tracked in bitECS + Rapier.
 */
function createDynamicCrate(
  scene: Scene,
  physics: PhysicsWorld,
  ecsWorld: GameWorld,
  shadowGenerator: ShadowGenerator,
  name: string,
  size: Vec3Like,
  position: Vec3Like,
  material: StandardMaterial,
  dynamicEntities: EntityId[],
): EntityId {
  const mesh = MeshBuilder.CreateBox(
    name,
    { width: size.x, height: size.y, depth: size.z },
    scene,
  );
  mesh.receiveShadows = true;
  mesh.material = material;
  shadowGenerator.addShadowCaster(mesh);

  const body = physics.createDynamicBox(
    { x: size.x * 0.5, y: size.y * 0.5, z: size.z * 0.5 },
    position,
    { density: 0.8, friction: 0.7, restitution: 0.15 },
  );

  const eid = spawnDynamicPhysicsEntity(ecsWorld, body, mesh);
  dynamicEntities.push(eid);
  return eid;
}

/**
 * Builds test obstacles (stairs, walkable & steep ramps, walls, static & dynamic boxes)
 * so the player character controller and spring-arm camera can be thoroughly tested.
 */
function createTestObstacles(
  scene: Scene,
  physics: PhysicsWorld,
  ecsWorld: GameWorld,
  shadowGenerator: ShadowGenerator,
  staticBodies: RAPIER.RigidBody[],
  dynamicEntities: EntityId[],
): void {
  const concreteMat = new StandardMaterial('concreteMat', scene);
  concreteMat.diffuseColor = new Color3(0.58, 0.61, 0.65);
  concreteMat.specularColor = new Color3(0.12, 0.12, 0.12);

  const wallMat = new StandardMaterial('wallMat', scene);
  wallMat.diffuseColor = new Color3(0.42, 0.46, 0.52);
  wallMat.specularColor = new Color3(0.08, 0.08, 0.08);

  const rampMat = new StandardMaterial('rampMat', scene);
  rampMat.diffuseColor = new Color3(0.28, 0.62, 0.54);
  rampMat.specularColor = new Color3(0.15, 0.15, 0.15);

  const steepMat = new StandardMaterial('steepRampMat', scene);
  steepMat.diffuseColor = new Color3(0.75, 0.28, 0.28);
  steepMat.specularColor = new Color3(0.15, 0.15, 0.15);

  const crateMat = new StandardMaterial('crateMat', scene);
  crateMat.diffuseColor = new Color3(0.76, 0.56, 0.32);
  crateMat.specularColor = new Color3(0.15, 0.15, 0.15);

  // 1. Stairs (10 steps, 0.22m rise x 0.45m tread -> tests Rapier auto-step)
  const stepCount = 10;
  const stepHeight = 0.22;
  const stepDepth = 0.45;
  const stepWidth = 3.2;
  const stairsX = -7.5;
  const stairsStartZ = 1.5;

  for (let i = 0; i < stepCount; i++) {
    const height = (i + 1) * stepHeight;
    const z = stairsStartZ - i * stepDepth;
    createStaticObstacleBox(
      scene,
      physics,
      shadowGenerator,
      `stair_${i}`,
      { x: stepWidth, y: height, z: stepDepth },
      { x: stairsX, y: height * 0.5, z },
      concreteMat,
      staticBodies,
    );
  }

  // Top landing platform at the top of the stairs
  const topHeight = stepCount * stepHeight;
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'stairsLanding',
    { x: stepWidth, y: topHeight, z: 3.2 },
    {
      x: stairsX,
      y: topHeight * 0.5,
      z: stairsStartZ - stepCount * stepDepth - 1.375,
    },
    concreteMat,
    staticBodies,
  );

  // 2. Walkable 22-degree ramp + upper platform (tests slope climbing & snap-to-ground)
  const rampLength = 6.5;
  const rampWidth = 3.2;
  const rampThickness = 0.4;
  const rampAngle = (22 * Math.PI) / 180;
  const rampQuat = Quaternion.RotationAxis(Vector3.Right(), rampAngle);
  const rampCenterY =
    (rampLength * 0.5) * Math.sin(rampAngle) - (rampThickness * 0.5) * Math.cos(rampAngle);
  const rampCenterZ = -3.0;

  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'walkableRamp',
    { x: rampWidth, y: rampThickness, z: rampLength },
    { x: 6.5, y: rampCenterY, z: rampCenterZ },
    rampMat,
    staticBodies,
    { x: rampQuat.x, y: rampQuat.y, z: rampQuat.z, w: rampQuat.w },
  );

  // Upper deck flush with the top of the walkable ramp
  const rampTopY =
    rampCenterY +
    (rampThickness * 0.5) * Math.cos(rampAngle) +
    (rampLength * 0.5) * Math.sin(rampAngle);
  const rampTopZ =
    rampCenterZ +
    (rampThickness * 0.5) * Math.sin(rampAngle) -
    (rampLength * 0.5) * Math.cos(rampAngle);

  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'rampDeck',
    { x: rampWidth, y: rampTopY, z: 3.2 },
    { x: 6.5, y: rampTopY * 0.5, z: rampTopZ - 1.6 },
    concreteMat,
    staticBodies,
  );

  // 3. Steep 56-degree slope (exceeds maxSlopeClimbAngle -> tests slope slide limit)
  const steepAngle = (56 * Math.PI) / 180;
  const steepLen = 4.2;
  const steepThick = 0.4;
  const steepQuat = Quaternion.RotationAxis(Vector3.Right(), steepAngle);
  const steepCenterY =
    (steepLen * 0.5) * Math.sin(steepAngle) - (steepThick * 0.5) * Math.cos(steepAngle);

  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'steepRamp',
    { x: 2.8, y: steepThick, z: steepLen },
    { x: 11.2, y: steepCenterY, z: -2.0 },
    steepMat,
    staticBodies,
    { x: steepQuat.x, y: steepQuat.y, z: steepQuat.z, w: steepQuat.w },
  );

  // 4. Tall L-shaped walls (tests spring-arm camera raycast wall collision)
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'wallBack',
    { x: 10.0, y: 4.0, z: 0.6 },
    { x: 0, y: 2.0, z: -12.0 },
    wallMat,
    staticBodies,
  );
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'wallSide',
    { x: 0.6, y: 4.0, z: 8.0 },
    { x: -13.0, y: 2.0, z: -4.0 },
    wallMat,
    staticBodies,
  );
  // Corridor wall near center-right to easily back the camera against a wall
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'wallRight',
    { x: 0.6, y: 3.6, z: 7.0 },
    { x: 14.5, y: 1.8, z: 2.0 },
    wallMat,
    staticBodies,
  );

  // 5. Static step/jump boxes of varied heights
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'lowStepBox',
    { x: 1.8, y: 0.35, z: 1.8 },
    { x: -3.2, y: 0.175, z: 4.5 },
    crateMat,
    staticBodies,
  );
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'jumpBoxSmall',
    { x: 1.6, y: 0.8, z: 1.6 },
    { x: -3.2, y: 0.4, z: 1.8 },
    crateMat,
    staticBodies,
  );
  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'jumpBoxTall',
    { x: 1.6, y: 1.35, z: 1.6 },
    { x: -3.2, y: 0.675, z: -0.6 },
    crateMat,
    staticBodies,
  );

  // 6. Dynamic pushable crates (tests controller dynamic impulse interaction)
  createDynamicCrate(
    scene,
    physics,
    ecsWorld,
    shadowGenerator,
    'pushCrate1',
    { x: 0.9, y: 0.9, z: 0.9 },
    { x: 2.5, y: 0.45, z: 4.0 },
    crateMat,
    dynamicEntities,
  );
  createDynamicCrate(
    scene,
    physics,
    ecsWorld,
    shadowGenerator,
    'pushCrate2',
    { x: 0.9, y: 0.9, z: 0.9 },
    { x: 3.7, y: 0.45, z: 4.4 },
    crateMat,
    dynamicEntities,
  );
  createDynamicCrate(
    scene,
    physics,
    ecsWorld,
    shadowGenerator,
    'pushCrate3',
    { x: 0.75, y: 0.75, z: 0.75 },
    { x: 3.1, y: 1.3, z: 4.2 },
    crateMat,
    dynamicEntities,
  );

  // 7. Big stunt jump ramp for vehicles (wide, 20-degree launch slope, flush entry at y = 0)
  const stuntMat = new StandardMaterial('stuntRampMat', scene);
  stuntMat.diffuseColor = new Color3(0.92, 0.64, 0.16);
  stuntMat.specularColor = new Color3(0.25, 0.25, 0.25);

  const bigRampLen = 12.0;
  const bigRampWidth = 7.0;
  const bigRampThick = 0.5;
  const bigRampAngle = (20 * Math.PI) / 180;
  const bigRampQuat = Quaternion.RotationAxis(Vector3.Right(), bigRampAngle);
  const bigRampCenterY =
    (bigRampLen * 0.5) * Math.sin(bigRampAngle) -
    (bigRampThick * 0.5) * Math.cos(bigRampAngle);

  createStaticObstacleBox(
    scene,
    physics,
    shadowGenerator,
    'bigStuntRamp',
    { x: bigRampWidth, y: bigRampThick, z: bigRampLen },
    { x: 26.0, y: bigRampCenterY, z: -8.0 },
    stuntMat,
    staticBodies,
    {
      x: bigRampQuat.x,
      y: bigRampQuat.y,
      z: bigRampQuat.z,
      w: bigRampQuat.w,
    },
  );

  // 8. Flat drift pad marker posts surrounding a wide open asphalt drift zone (+Z/+X)
  const pylonMat = new StandardMaterial('pylonMat', scene);
  pylonMat.diffuseColor = new Color3(0.95, 0.42, 0.1);
  pylonMat.emissiveColor = new Color3(0.18, 0.05, 0.0);

  const pylonCorners: Array<[number, number]> = [
    [-22, 24],
    [34, 24],
    [-22, 62],
    [34, 62],
  ];
  for (let i = 0; i < pylonCorners.length; i++) {
    const [px, pz] = pylonCorners[i];
    createStaticObstacleBox(
      scene,
      physics,
      shadowGenerator,
      `driftPylon_${i}`,
      { x: 0.7, y: 1.3, z: 0.7 },
      { x: px, y: 0.65, z: pz },
      pylonMat,
      staticBodies,
    );
  }
}

/**
 * Initializes the world environment: sky, lighting/shadows, static physics ground,
 * test obstacles (stairs, ramps, walls, boxes), and the falling test cube.
 */
export function createBasicScene(
  scene: Scene,
  physics: PhysicsWorld,
  ecsWorld: GameWorld,
): BasicSceneHandle {
  // Align Babylon.js with Rapier's right-handed Y-up coordinate system.
  scene.useRightHandedSystem = true;
  scene.clearColor = new Color4(0.54, 0.71, 0.88, 1.0);
  scene.fogMode = Scene.FOGMODE_EXP2;
  scene.fogColor = new Color3(0.54, 0.71, 0.88);
  scene.fogDensity = 0.0025;

  // Ambient sky/ground fill light
  const hemiLight = new HemisphericLight('hemiLight', new Vector3(0, 1, 0), scene);
  hemiLight.intensity = 0.68;
  hemiLight.diffuse = new Color3(0.95, 0.97, 1.0);
  hemiLight.groundColor = new Color3(0.22, 0.24, 0.28);

  // Key sunlight casting real-time shadows across the obstacle course
  const sunLight = new DirectionalLight(
    'sunLight',
    new Vector3(-0.55, -1.0, -0.4).normalize(),
    scene,
  );
  sunLight.position = new Vector3(16, 28, 12);
  sunLight.intensity = 1.35;
  sunLight.diffuse = new Color3(1.0, 0.96, 0.88);

  const shadowGenerator = new ShadowGenerator(2048, sunLight);
  shadowGenerator.usePercentageCloserFiltering = true;

  // Visual far-horizon fallback slab: sits at top y = -1.2 below per-chunk dry land (y = 0)
  // and sunken Bouregreg/Atlantic water surfaces (y = -0.35) so ChunkManager's streamed
  // land/water surfaces render cleanly without z-fighting. Ground physics colliders are
  // always streamed per 100m chunk by ChunkManager.
  const groundWidth = WORLD_SIZE;
  const groundThickness = 1;
  const groundDepth = WORLD_SIZE;
  const groundY = -1.2 - groundThickness * 0.5;

  const groundMesh = MeshBuilder.CreateBox(
    'ground',
    { width: groundWidth, height: groundThickness, depth: groundDepth },
    scene,
  );
  groundMesh.position.set(WORLD_CENTER_OFFSET, groundY, WORLD_CENTER_OFFSET);
  groundMesh.receiveShadows = true;

  const groundMaterial = new StandardMaterial('groundMat', scene);
  groundMaterial.diffuseTexture = createGroundGridTexture(scene);
  groundMaterial.specularColor = new Color3(0.08, 0.08, 0.08);
  groundMesh.material = groundMaterial;

  const staticBodies: RAPIER.RigidBody[] = [];
  const dynamicEntities: EntityId[] = [];

  // Invisible boundary walls keep the player and vehicles inside [-6550, +6450].
  const boundaryHeight = 12;
  const boundaryThickness = 2;
  const boundaryY = boundaryHeight * 0.5;
  const boundaryHalfHeight = boundaryHeight * 0.5;
  const boundaryHalfThickness = boundaryThickness * 0.5;
  const boundaryWalls: Array<{ half: Vec3Like; position: Vec3Like }> = [
    {
      half: { x: WORLD_HALF_SIZE, y: boundaryHalfHeight, z: boundaryHalfThickness },
      position: { x: WORLD_CENTER_OFFSET, y: boundaryY, z: WORLD_MAX_COORD },
    },
    {
      half: { x: WORLD_HALF_SIZE, y: boundaryHalfHeight, z: boundaryHalfThickness },
      position: { x: WORLD_CENTER_OFFSET, y: boundaryY, z: WORLD_MIN_COORD },
    },
    {
      half: { x: boundaryHalfThickness, y: boundaryHalfHeight, z: WORLD_HALF_SIZE },
      position: { x: WORLD_MAX_COORD, y: boundaryY, z: WORLD_CENTER_OFFSET },
    },
    {
      half: { x: boundaryHalfThickness, y: boundaryHalfHeight, z: WORLD_HALF_SIZE },
      position: { x: WORLD_MIN_COORD, y: boundaryY, z: WORLD_CENTER_OFFSET },
    },
  ];
  for (const wall of boundaryWalls) {
    staticBodies.push(
      physics.createStaticBox(wall.half, wall.position, {
        friction: 0.8,
        restitution: 0.1,
      }),
    );
  }

  // Obstacles: stairs, ramps, walls, and static/dynamic boxes
  createTestObstacles(
    scene,
    physics,
    ecsWorld,
    shadowGenerator,
    staticBodies,
    dynamicEntities,
  );

  // Dynamic falling test cube from Step 1 (press R to re-drop)
  const cubeSize = 1;
  const cubeHalf = cubeSize * 0.5;
  const cubeMesh = MeshBuilder.CreateBox('testCube', { size: cubeSize }, scene);
  cubeMesh.receiveShadows = true;

  const cubeMaterial = new StandardMaterial('testCubeMat', scene);
  cubeMaterial.diffuseColor = new Color3(0.92, 0.36, 0.18);
  cubeMaterial.specularColor = new Color3(0.35, 0.35, 0.35);
  cubeMesh.material = cubeMaterial;

  shadowGenerator.addShadowCaster(cubeMesh);

  const initialQuat = Quaternion.FromEulerAngles(
    CUBE_START_EULER.x,
    CUBE_START_EULER.y,
    CUBE_START_EULER.z,
  );

  const cubeBody = physics.createDynamicBox(
    { x: cubeHalf, y: cubeHalf, z: cubeHalf },
    CUBE_START_POS,
    {
      density: 1.5,
      friction: 0.65,
      restitution: 0.35,
      rotation: {
        x: initialQuat.x,
        y: initialQuat.y,
        z: initialQuat.z,
        w: initialQuat.w,
      },
    },
  );

  const testCubeEntity = spawnDynamicPhysicsEntity(ecsWorld, cubeBody, cubeMesh);
  dynamicEntities.push(testCubeEntity);

  const resetTestCube = (): void => {
    const body = ecsWorld.bodies.get(testCubeEntity);
    if (!body) {
      return;
    }

    body.setTranslation(CUBE_START_POS, true);
    body.setRotation(
      {
        x: initialQuat.x,
        y: initialQuat.y,
        z: initialQuat.z,
        w: initialQuat.w,
      },
      true,
    );
    body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    body.wakeUp();

    Transform.x[testCubeEntity] = CUBE_START_POS.x;
    Transform.y[testCubeEntity] = CUBE_START_POS.y;
    Transform.z[testCubeEntity] = CUBE_START_POS.z;
    Transform.qx[testCubeEntity] = initialQuat.x;
    Transform.qy[testCubeEntity] = initialQuat.y;
    Transform.qz[testCubeEntity] = initialQuat.z;
    Transform.qw[testCubeEntity] = initialQuat.w;

    PreviousTransform.x[testCubeEntity] = CUBE_START_POS.x;
    PreviousTransform.y[testCubeEntity] = CUBE_START_POS.y;
    PreviousTransform.z[testCubeEntity] = CUBE_START_POS.z;
    PreviousTransform.qx[testCubeEntity] = initialQuat.x;
    PreviousTransform.qy[testCubeEntity] = initialQuat.y;
    PreviousTransform.qz[testCubeEntity] = initialQuat.z;
    PreviousTransform.qw[testCubeEntity] = initialQuat.w;
  };

  let disposed = false;
  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;

    for (const eid of dynamicEntities) {
      const body = ecsWorld.bodies.get(eid);
      const mesh = ecsWorld.meshes.get(eid);
      const deletedBody = ecsWorld.bodies.delete(eid);
      const deletedMesh = ecsWorld.meshes.delete(eid);
      if (deletedBody || deletedMesh) {
        removeEntity(ecsWorld, eid);
      }
      if (body && physics.isInitialized && physics.world.getRigidBody(body.handle)) {
        physics.world.removeRigidBody(body);
      }
      if (mesh && !mesh.isDisposed()) {
        mesh.dispose();
      }
    }
    dynamicEntities.length = 0;

    if (physics.isInitialized) {
      for (const body of staticBodies) {
        if (physics.world.getRigidBody(body.handle)) {
          physics.world.removeRigidBody(body);
        }
      }
    }
    staticBodies.length = 0;

    if (!groundMesh.isDisposed()) {
      groundMesh.dispose();
    }
    groundMaterial.dispose();
    cubeMaterial.dispose();
  };

  return {
    testCubeEntity,
    shadowGenerator,
    sunLight,
    hemiLight,
    resetTestCube,
    dispose,
  };
}
