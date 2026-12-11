import RAPIER from '@dimforge/rapier3d-compat';
import { COLLISION_GROUPS, SOLVER_GROUPS } from './PhysicsGroups.ts';

/**
 * Simple 3D vector shape compatible with Rapier math types.
 */
export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/**
 * Simple quaternion shape compatible with Rapier rotation types.
 */
export interface QuatLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

/**
 * Options for creating a static physics box collider/body.
 */
export interface StaticBoxOptions {
  friction?: number;
  restitution?: number;
  rotation?: QuatLike;
  collisionGroups?: number;
  solverGroups?: number;
}

/**
 * Options for creating a dynamic physics box rigid body.
 */
export interface DynamicBoxOptions {
  friction?: number;
  restitution?: number;
  density?: number;
  linearDamping?: number;
  angularDamping?: number;
  rotation?: QuatLike;
  collisionGroups?: number;
  solverGroups?: number;
}

/**
 * Manages the Rapier 3D WASM physics simulation world and provides
 * helper constructors for rigid bodies and colliders.
 */
export class PhysicsWorld {
  public readonly fixedTimestep: number;
  private readonly gravity: Vec3Like;
  private _world: RAPIER.World | null = null;
  private _initialized = false;

  /**
   * @param fixedTimestep Simulation step duration in seconds (defaults to 1/60s).
   * @param gravity World gravity vector in m/s^2 (defaults to Earth gravity).
   */
  constructor(
    fixedTimestep: number = 1 / 60,
    gravity: Vec3Like = { x: 0, y: -9.81, z: 0 },
  ) {
    this.fixedTimestep = fixedTimestep;
    this.gravity = gravity;
  }

  /**
   * Initializes the Rapier WASM module and constructs the underlying RAPIER.World.
   * Must be awaited before accessing `world` or stepping the simulation.
   */
  public async init(): Promise<void> {
    if (this._initialized) {
      return;
    }

    await RAPIER.init();
    this._world = new RAPIER.World(this.gravity);
    this._world.timestep = this.fixedTimestep;
    this._initialized = true;
  }

  /**
   * Returns true once Rapier WASM is initialized and the world is ready.
   */
  public get isInitialized(): boolean {
    return this._initialized;
  }

  /**
   * Exposes the active Rapier World instance.
   */
  public get world(): RAPIER.World {
    if (!this._world) {
      throw new Error('PhysicsWorld accessed before init() completed.');
    }
    return this._world;
  }

  /**
   * Exposes the initialized RAPIER namespace for advanced queries and descriptors.
   */
  public get rapier(): typeof RAPIER {
    if (!this._initialized) {
      throw new Error('RAPIER namespace accessed before PhysicsWorld.init() completed.');
    }
    return RAPIER;
  }

  /**
   * Advances the physics simulation by one fixed step.
   */
  public step(dt: number = this.fixedTimestep): void {
    const world = this.world;
    if (world.timestep !== dt) {
      world.timestep = dt;
    }
    world.step();
  }

  /**
   * Creates a fixed (non-moving) box rigid body and attaches a cuboid collider.
   */
  public createStaticBox(
    halfExtents: Vec3Like,
    position: Vec3Like,
    options: StaticBoxOptions = {},
  ): RAPIER.RigidBody {
    const world = this.world;

    const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(
      position.x,
      position.y,
      position.z,
    );
    if (options.rotation) {
      bodyDesc.setRotation(options.rotation);
    }
    const body = world.createRigidBody(bodyDesc);

    const collisionGroups = options.collisionGroups ?? COLLISION_GROUPS.WORLD_STATIC;
    const solverGroups = options.solverGroups ?? SOLVER_GROUPS.WORLD_STATIC;
    const colliderDesc = RAPIER.ColliderDesc.cuboid(
      halfExtents.x,
      halfExtents.y,
      halfExtents.z,
    )
      .setFriction(options.friction ?? 0.8)
      .setRestitution(options.restitution ?? 0.1)
      .setCollisionGroups(collisionGroups)
      .setSolverGroups(solverGroups);

    world.createCollider(colliderDesc, body);
    return body;
  }

  /**
   * Creates a fixed heightfield ground body centered at `position`.
   */
  public createStaticHeightfield(
    nrows: number,
    ncols: number,
    heights: Float32Array,
    scale: Vec3Like,
    position: Vec3Like = { x: 0, y: 0, z: 0 },
    options: Pick<StaticBoxOptions, 'friction' | 'restitution' | 'collisionGroups' | 'solverGroups'> = {},
  ): RAPIER.RigidBody {
    const world = this.world;

    const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(
      position.x,
      position.y,
      position.z,
    );
    const body = world.createRigidBody(bodyDesc);

    const collisionGroups = options.collisionGroups ?? COLLISION_GROUPS.WORLD_STATIC;
    const solverGroups = options.solverGroups ?? SOLVER_GROUPS.WORLD_STATIC;
    const colliderDesc = RAPIER.ColliderDesc.heightfield(nrows, ncols, heights, scale)
      .setFriction(options.friction ?? 0.85)
      .setRestitution(options.restitution ?? 0.15)
      .setCollisionGroups(collisionGroups)
      .setSolverGroups(solverGroups);

    world.createCollider(colliderDesc, body);
    return body;
  }

  /**
   * Creates a fixed triangle-mesh collider (used by sloped terrain-conforming roads)
   * positioned at `position`.
   */
  public createStaticTrimesh(
    vertices: Float32Array,
    indices: Uint32Array,
    position: Vec3Like = { x: 0, y: 0, z: 0 },
    options: Pick<
      StaticBoxOptions,
      'friction' | 'restitution' | 'collisionGroups' | 'solverGroups'
    > = {},
  ): RAPIER.RigidBody {
    const world = this.world;

    const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(
      position.x,
      position.y,
      position.z,
    );
    const body = world.createRigidBody(bodyDesc);

    const collisionGroups = options.collisionGroups ?? COLLISION_GROUPS.WORLD_STATIC;
    const solverGroups = options.solverGroups ?? SOLVER_GROUPS.WORLD_STATIC;
    const colliderDesc = RAPIER.ColliderDesc.trimesh(vertices, indices)
      .setFriction(options.friction ?? 0.85)
      .setRestitution(options.restitution ?? 0.1)
      .setCollisionGroups(collisionGroups)
      .setSolverGroups(solverGroups);

    world.createCollider(colliderDesc, body);
    return body;
  }

  /**
   * Creates a dynamic box rigid body affected by gravity and collisions.
   */
  public createDynamicBox(
    halfExtents: Vec3Like,
    position: Vec3Like,
    options: DynamicBoxOptions = {},
  ): RAPIER.RigidBody {
    const world = this.world;

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(position.x, position.y, position.z)
      .setLinearDamping(options.linearDamping ?? 0.05)
      .setAngularDamping(options.angularDamping ?? 0.05);

    if (options.rotation) {
      bodyDesc.setRotation(options.rotation);
    }

    const body = world.createRigidBody(bodyDesc);

    const collisionGroups = options.collisionGroups ?? COLLISION_GROUPS.DYNAMIC_PROP;
    const solverGroups = options.solverGroups ?? SOLVER_GROUPS.DYNAMIC_PROP;
    const colliderDesc = RAPIER.ColliderDesc.cuboid(
      halfExtents.x,
      halfExtents.y,
      halfExtents.z,
    )
      .setDensity(options.density ?? 1.0)
      .setFriction(options.friction ?? 0.6)
      .setRestitution(options.restitution ?? 0.25)
      .setCollisionGroups(collisionGroups)
      .setSolverGroups(solverGroups);

    world.createCollider(colliderDesc, body);
    return body;
  }

  /**
   * Releases the WASM memory allocated for this Rapier physics world.
   */
  public dispose(): void {
    if (this._world) {
      this._world.free();
      this._world = null;
    }
    this._initialized = false;
  }
}
