import { AbstractMesh, Quaternion, Vector3 } from '@babylonjs/core';
import type RAPIER from '@dimforge/rapier3d-compat';
import {
  addComponent,
  addComponents,
  addEntity,
  createWorld,
  query,
  removeComponent,
  soa,
  type EntityId,
  type World,
} from 'bitecs';

/**
 * Maximum number of entities supported by static SoA component buffers.
 */
export const MAX_ENTITIES = 10_000;

/**
 * Current world-space position and orientation (quaternion) per entity.
 */
export const Transform = soa({
  x: new Float32Array(MAX_ENTITIES),
  y: new Float32Array(MAX_ENTITIES),
  z: new Float32Array(MAX_ENTITIES),
  qx: new Float32Array(MAX_ENTITIES),
  qy: new Float32Array(MAX_ENTITIES),
  qz: new Float32Array(MAX_ENTITIES),
  qw: new Float32Array(MAX_ENTITIES),
});

/**
 * Previous fixed-step transform used for smooth render interpolation.
 */
export const PreviousTransform = soa({
  x: new Float32Array(MAX_ENTITIES),
  y: new Float32Array(MAX_ENTITIES),
  z: new Float32Array(MAX_ENTITIES),
  qx: new Float32Array(MAX_ENTITIES),
  qy: new Float32Array(MAX_ENTITIES),
  qz: new Float32Array(MAX_ENTITIES),
  qw: new Float32Array(MAX_ENTITIES),
});

/**
 * Marker component for entities driven by a dynamic Rapier rigid body.
 */
export const DynamicBodyTag = {};

/**
 * Marker component for entities driven by a kinematic character controller.
 */
export const KinematicCharacterTag = {};

/**
 * Extended bitECS World carrying runtime lookup tables for Rapier bodies and Babylon meshes.
 */
export interface GameWorldContext {
  bodies: Map<EntityId, RAPIER.RigidBody>;
  meshes: Map<EntityId, AbstractMesh>;
}

export type GameWorld = World<GameWorldContext>;

// Reusable scratch objects to avoid per-frame allocations during mesh sync.
const scratchPrevPos = new Vector3();
const scratchCurrPos = new Vector3();
const scratchInterpPos = new Vector3();
const scratchPrevRot = new Quaternion();
const scratchCurrRot = new Quaternion();
const scratchInterpRot = new Quaternion();

/**
 * Creates a fresh bitECS world with engine resource registries.
 */
export function createGameWorld(): GameWorld {
  return createWorld<GameWorldContext>({
    bodies: new Map<EntityId, RAPIER.RigidBody>(),
    meshes: new Map<EntityId, AbstractMesh>(),
  });
}

/**
 * Registers a dynamic rigid-body + render-mesh entity inside the bitECS world.
 */
export function spawnDynamicPhysicsEntity(
  world: GameWorld,
  body: RAPIER.RigidBody,
  mesh: AbstractMesh,
): EntityId {
  const eid = addEntity(world);
  addComponents(world, eid, Transform, PreviousTransform, DynamicBodyTag);

  const pos = body.translation();
  const rot = body.rotation();

  Transform.x[eid] = pos.x;
  Transform.y[eid] = pos.y;
  Transform.z[eid] = pos.z;
  Transform.qx[eid] = rot.x;
  Transform.qy[eid] = rot.y;
  Transform.qz[eid] = rot.z;
  Transform.qw[eid] = rot.w;

  PreviousTransform.x[eid] = pos.x;
  PreviousTransform.y[eid] = pos.y;
  PreviousTransform.z[eid] = pos.z;
  PreviousTransform.qx[eid] = rot.x;
  PreviousTransform.qy[eid] = rot.y;
  PreviousTransform.qz[eid] = rot.z;
  PreviousTransform.qw[eid] = rot.w;

  if (!mesh.rotationQuaternion) {
    mesh.rotationQuaternion = new Quaternion();
  }
  mesh.position.set(pos.x, pos.y, pos.z);
  mesh.rotationQuaternion.set(rot.x, rot.y, rot.z, rot.w);

  world.bodies.set(eid, body);
  world.meshes.set(eid, mesh);

  return eid;
}

/**
 * Registers a kinematic character entity inside the bitECS world.
 * Unlike dynamic bodies, its visual rotation is controlled independently of the upright physics collider.
 */
export function spawnKinematicEntity(
  world: GameWorld,
  body: RAPIER.RigidBody,
  mesh: AbstractMesh,
): EntityId {
  const eid = addEntity(world);
  addComponents(world, eid, Transform, PreviousTransform, KinematicCharacterTag);

  const pos = body.translation();
  const rot = body.rotation();

  Transform.x[eid] = pos.x;
  Transform.y[eid] = pos.y;
  Transform.z[eid] = pos.z;
  Transform.qx[eid] = rot.x;
  Transform.qy[eid] = rot.y;
  Transform.qz[eid] = rot.z;
  Transform.qw[eid] = rot.w;

  PreviousTransform.x[eid] = pos.x;
  PreviousTransform.y[eid] = pos.y;
  PreviousTransform.z[eid] = pos.z;
  PreviousTransform.qx[eid] = rot.x;
  PreviousTransform.qy[eid] = rot.y;
  PreviousTransform.qz[eid] = rot.z;
  PreviousTransform.qw[eid] = rot.w;

  if (!mesh.rotationQuaternion) {
    mesh.rotationQuaternion = new Quaternion();
  }
  mesh.position.set(pos.x, pos.y, pos.z);
  mesh.rotationQuaternion.set(rot.x, rot.y, rot.z, rot.w);

  world.bodies.set(eid, body);
  world.meshes.set(eid, mesh);

  return eid;
}

/**
 * Transitions an existing entity from kinematic AI/character updates to dynamic Rapier physics sync.
 */
export function promoteKinematicToDynamicEntity(world: GameWorld, eid: EntityId): void {
  removeComponent(world, eid, KinematicCharacterTag);
  addComponent(world, eid, DynamicBodyTag);
}

/**
 * Transitions an existing entity from dynamic Rapier physics sync back to kinematic updates.
 */
export function demoteDynamicToKinematicEntity(world: GameWorld, eid: EntityId): void {
  removeComponent(world, eid, DynamicBodyTag);
  addComponent(world, eid, KinematicCharacterTag);
}

/**
 * Snapshots current Transform values into PreviousTransform before a physics step.
 */
export function capturePreviousTransforms(world: GameWorld): void {
  const entities = query(world, [Transform, PreviousTransform]);
  for (let i = 0; i < entities.length; i++) {
    const eid = entities[i];
    PreviousTransform.x[eid] = Transform.x[eid];
    PreviousTransform.y[eid] = Transform.y[eid];
    PreviousTransform.z[eid] = Transform.z[eid];
    PreviousTransform.qx[eid] = Transform.qx[eid];
    PreviousTransform.qy[eid] = Transform.qy[eid];
    PreviousTransform.qz[eid] = Transform.qz[eid];
    PreviousTransform.qw[eid] = Transform.qw[eid];
  }
}

/**
 * Copies simulated Rapier rigid body transforms into the bitECS Transform component.
 */
export function syncPhysicsToEcs(world: GameWorld): void {
  const entities = query(world, [Transform, DynamicBodyTag]);
  for (let i = 0; i < entities.length; i++) {
    const eid = entities[i];
    const body = world.bodies.get(eid);
    if (!body) {
      continue;
    }

    const pos = body.translation();
    const rot = body.rotation();

    Transform.x[eid] = pos.x;
    Transform.y[eid] = pos.y;
    Transform.z[eid] = pos.z;
    Transform.qx[eid] = rot.x;
    Transform.qy[eid] = rot.y;
    Transform.qz[eid] = rot.z;
    Transform.qw[eid] = rot.w;
  }
}

/**
 * Interpolates between PreviousTransform and Transform using `alpha` in [0, 1]
 * and writes the result to the linked Babylon.js mesh.
 */
export function syncEcsToMeshes(world: GameWorld, alpha: number): void {
  const entities = query(world, [Transform, PreviousTransform]);
  for (let i = 0; i < entities.length; i++) {
    const eid = entities[i];
    const mesh = world.meshes.get(eid);
    if (!mesh) {
      continue;
    }

    scratchPrevPos.set(
      PreviousTransform.x[eid],
      PreviousTransform.y[eid],
      PreviousTransform.z[eid],
    );
    scratchCurrPos.set(Transform.x[eid], Transform.y[eid], Transform.z[eid]);
    Vector3.LerpToRef(scratchPrevPos, scratchCurrPos, alpha, scratchInterpPos);
    mesh.position.copyFrom(scratchInterpPos);

    scratchPrevRot.set(
      PreviousTransform.qx[eid],
      PreviousTransform.qy[eid],
      PreviousTransform.qz[eid],
      PreviousTransform.qw[eid],
    );
    scratchCurrRot.set(
      Transform.qx[eid],
      Transform.qy[eid],
      Transform.qz[eid],
      Transform.qw[eid],
    );
    Quaternion.SlerpToRef(scratchPrevRot, scratchCurrRot, alpha, scratchInterpRot);

    if (!mesh.rotationQuaternion) {
      mesh.rotationQuaternion = new Quaternion();
    }
    mesh.rotationQuaternion.copyFrom(scratchInterpRot);
  }
}
