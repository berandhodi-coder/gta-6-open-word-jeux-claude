import { Color3, Engine, Scene, Vector3 } from '@babylonjs/core';
import { RoadGraph } from '../data/RoadGraph.ts';
import { Player } from '../player/Player.ts';
import { ThirdPersonCamera } from '../player/ThirdPersonCamera.ts';
import { HudOverlay } from '../ui/HudOverlay.ts';
import { Minimap } from '../ui/Minimap.ts';
import { Car } from '../vehicles/Car.ts';
import { createBasicScene, type BasicSceneHandle } from '../world/BasicScene.ts';
import { ChunkManager } from '../world/ChunkManager.ts';
import { WorldTime } from '../world/WorldTime.ts';
import {
  capturePreviousTransforms,
  createGameWorld,
  syncEcsToMeshes,
  syncPhysicsToEcs,
  type GameWorld,
} from './ecs.ts';
import { InputManager } from './InputManager.ts';
import { PhysicsWorld } from './PhysicsWorld.ts';
import { computeFrameTiming } from './frameTiming.ts';
import { TrafficAIController } from '../ai/TrafficAIController.ts';
import { createMissionMarker } from '../missions/MissionMarker.ts';
import { MissionManager } from '../missions/MissionManager.ts';

/**
 * Top-level game coordinator owning the Babylon.js renderer, Rapier physics world,
 * bitECS entity world, input manager, player controller, drivable vehicles,
 * third-person camera, road graph, world time day/night cycle, minimap, and fixed-timestep simulation loop.
 */
export class Game {
  public static readonly FIXED_TIMESTEP = 1 / 60;
  public static readonly MAX_FRAME_DT = 0.25;
  public static readonly ENTER_VEHICLE_RADIUS = 4.0;

  public readonly engine: Engine;
  public readonly scene: Scene;
  public readonly physics: PhysicsWorld;
  public readonly input: InputManager;
  public readonly ecsWorld: GameWorld;

  private basicScene: BasicSceneHandle | null = null;
  private chunkManager: ChunkManager | null = null;
  private roadGraph: RoadGraph | null = null;
  private worldTime: WorldTime | null = null;
  private player: Player | null = null;
  private thirdPersonCamera: ThirdPersonCamera | null = null;
  private hud: HudOverlay | null = null;
  private minimap: Minimap | null = null;
  private trafficAIController: TrafficAIController | null = null;
  private missionManager: MissionManager | null = null;

  private readonly cars: Car[] = [];
  private activeCar: Car | null = null;

  private accumulator = 0;
  private lastTimestampMs = 0;
  private running = false;
  private disposed = false;

  // Scratch vectors to avoid per-frame allocations
  private readonly scratchPlayerPos = new Vector3();
  private readonly scratchCarPos = new Vector3();
  private readonly scratchCarForward = new Vector3();

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.engine = new Engine(canvas, true, {
      preserveDrawingBuffer: false,
      stencil: true,
      antialias: true,
    });
    this.scene = new Scene(this.engine);
    this.physics = new PhysicsWorld(Game.FIXED_TIMESTEP);
    this.input = new InputManager();
    this.ecsWorld = createGameWorld();
  }

  /**
   * Initializes async subsystems (Rapier WASM), constructs the scene, player,
   * vehicles, third-person camera, road graph, world time, HUD, minimap, and starts the render/simulation loop.
   */
  public async start(): Promise<void> {
    if (this.running || this.disposed) {
      return;
    }

    await this.physics.init();

    this.input.attach(this.canvas);
    this.roadGraph = new RoadGraph();
    this.basicScene = createBasicScene(this.scene, this.physics, this.ecsWorld);
    this.worldTime = new WorldTime(
      this.scene,
      this.basicScene.sunLight,
      this.basicScene.hemiLight,
    );
    this.chunkManager = new ChunkManager(
      this.scene,
      this.physics,
      this.basicScene.shadowGenerator,
      this.roadGraph,
    );

    this.thirdPersonCamera = new ThirdPersonCamera(
      this.scene,
      this.canvas,
      this.physics,
      this.input,
      { initialYaw: 0, initialPitch: -0.2 },
    );

    this.trafficAIController = new TrafficAIController(
      this.scene,
      this.physics,
      this.ecsWorld,
      this.roadGraph,
      this.basicScene.shadowGenerator,
      this,
    );
    this.trafficAIController.start();

    this.player = new Player(
      this.scene,
      this.physics,
      this.ecsWorld,
      this.basicScene.shadowGenerator,
      { startPosition: { x: 0, y: 1.4, z: 10 } },
    );
    this.thirdPersonCamera.setExcludedCollider(this.player.collider);

    // Spawn 2 drivable cars in the test arena
    this.cars.push(
      new Car(
        this.scene,
        this.physics,
        this.ecsWorld,
        this.basicScene.shadowGenerator,
        {
          name: 'carRed',
          position: { x: -5.5, y: 0.9, z: 13.0 },
          yaw: Math.PI,
          bodyColor: new Color3(0.84, 0.16, 0.16),
        },
      ),
      new Car(
        this.scene,
        this.physics,
        this.ecsWorld,
        this.basicScene.shadowGenerator,
        {
          name: 'carBlue',
          position: { x: 6.5, y: 0.9, z: 14.0 },
          yaw: Math.PI * 0.85,
          bodyColor: new Color3(0.16, 0.42, 0.86),
        },
      ),
    );

    this.hud = new HudOverlay();
    this.missionManager = new MissionManager(createMissionMarker(this.scene));
    this.missionManager.start();
    this.minimap = new Minimap(
      this.roadGraph,
      () => this.thirdPersonCamera?.getYaw() ?? 0,
      () =>
        this.activeCar
          ? this.activeCar.getPosition()
          : this.player
            ? this.player.getPosition()
            : new Vector3(),
      () => this.cars,
      () => this.missionManager?.getTarget() ?? null,
    );

    window.addEventListener('resize', this.handleResize);

    this.running = true;
    this.lastTimestampMs = performance.now();
    this.engine.runRenderLoop(this.tick);
  }

  /**
   * Stops the game loop and releases GPU, WASM, and DOM resources.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }

    this.running = false;
    this.disposed = true;

    this.engine.stopRenderLoop(this.tick);
    window.removeEventListener('resize', this.handleResize);

    this.minimap?.dispose();
    this.minimap = null;

    this.missionManager?.dispose();
    this.missionManager = null;

    this.hud?.dispose();
    this.hud = null;

    this.thirdPersonCamera?.dispose();
    this.thirdPersonCamera = null;

    for (const car of this.cars) {
      car.dispose();
    }
    this.cars.length = 0;
    this.activeCar = null;

    this.player?.dispose();
    this.player = null;

    this.chunkManager?.dispose();
    this.chunkManager = null;

    this.roadGraph?.dispose();
    this.roadGraph = null;

    this.input.detach();
    this.scene.dispose();
    this.engine.dispose();
    this.physics.dispose();
  }

  /**
   * Per-frame callback driven by requestAnimationFrame via Babylon Engine.
   * Advances physics in fixed 60 Hz steps and renders with interpolation.
   */
  private readonly tick = (): void => {
    if (!this.running) {
      return;
    }

    const nowMs = performance.now();
    const rawDt = (nowMs - this.lastTimestampMs) / 1000;
    this.lastTimestampMs = nowMs;

    // Buffer edge-triggered frame inputs before fixed steps so high-FPS frames never drop taps.
    this.player?.captureFrameInput(this.input);

    // Physics stays clamped for stability; mission timers use the unclamped
    // wall-clock delta so low FPS or long hitches do not slow them down.
    const timing = computeFrameTiming(rawDt, Game.MAX_FRAME_DT);
    this.accumulator += timing.simulationDt;

    while (this.accumulator >= Game.FIXED_TIMESTEP) {
      this.fixedUpdate(Game.FIXED_TIMESTEP);
      this.accumulator -= Game.FIXED_TIMESTEP;
    }

    const alpha = this.accumulator / Game.FIXED_TIMESTEP;
    this.update(timing.simulationDt, alpha, timing.missionDt);

    this.scene.render();
    this.input.endFrame();
  };

  /**
   * Fixed-rate simulation step (60 Hz) for deterministic physics, character movement, and vehicles.
   */
  private fixedUpdate(dt: number): void {
    capturePreviousTransforms(this.ecsWorld);

    if (this.player && this.thirdPersonCamera) {
      this.player.fixedUpdate(dt, this.input, this.thirdPersonCamera);
    }

    for (const car of this.cars) {
      car.fixedUpdate(dt, this.input);
    }

    // Advance traffic AI each fixed step using player position as avoidance input.
    this.trafficAIController?.update(dt, this.player?.getPosition(new Vector3()) ?? new Vector3());

    this.worldTime?.update(dt);
    this.physics.step(dt);
    syncPhysicsToEcs(this.ecsWorld);
    this.player?.syncAfterPhysics();
  }

  /**
   * Variable-rate frame update for vehicle enter/exit, interpolated transforms, camera, and HUD.
   */
  private update(dt: number, alpha: number, missionDt: number): void {
    if (this.input.wasKeyPressed('KeyR') && this.basicScene) {
      this.basicScene.resetTestCube();
    }

    const nearbyCar = this.activeCar ? null : this.findNearestCarInRange();

    if (this.input.wasKeyPressed('KeyF')) {
      if (this.activeCar) {
        this.exitActiveCar();
      } else if (nearbyCar) {
        this.enterCar(nearbyCar);
      }
    }

    if (this.input.wasKeyPressed('KeyM')) {
      this.missionManager?.restartOrAdvance();
    }

    if (this.missionManager) {
      const focusPos = this.activeCar
        ? this.activeCar.getInterpolatedPosition(alpha)
        : this.player?.getInterpolatedPosition(alpha);
      if (focusPos) {
        // Timed missions follow real elapsed time; tab suspension counts as
        // elapsed time rather than pausing the mission clock.
        this.missionManager.update(missionDt, {
          playerPosition: { x: focusPos.x, y: focusPos.y, z: focusPos.z },
          isDriving: this.activeCar !== null,
        });
      }
    }

    syncEcsToMeshes(this.ecsWorld, alpha);

    for (const car of this.cars) {
      car.updateVisuals();
    }

    this.minimap?.update();

    if (this.player && this.thirdPersonCamera) {
      if (this.activeCar) {
        const carPos = this.activeCar.getInterpolatedPosition(alpha);
        this.chunkManager?.update(carPos, dt);
        this.activeCar.getForwardXZ(this.scratchCarForward);
        const telemetry = this.activeCar.getTelemetry();
        this.thirdPersonCamera.update(
          dt,
          carPos,
          this.scratchCarForward,
          telemetry.forwardSpeedMs,
        );

        this.hud?.update({
          stamina: this.player.stamina,
          maxStamina: this.player.maxStamina,
          isSprinting: false,
          isGrounded: true,
          isAiming: false,
          isPointerLocked: this.input.isPointerLocked,
          canEnterVehicle: false,
          isDriving: true,
          carTelemetry: telemetry,
          fps: this.engine.getFps(),
          loadedChunks: this.chunkManager?.getLoadedChunkCount() ?? 0,
          timeOfDay: this.worldTime?.getTimeOfDay ?? 12,
          mission: this.missionManager?.getHudState() ?? null,
        });
      } else {
        const playerPos = this.player.getInterpolatedPosition(alpha);
        this.chunkManager?.update(playerPos, dt);
        this.thirdPersonCamera.update(dt, playerPos);

        this.hud?.update({
          stamina: this.player.stamina,
          maxStamina: this.player.maxStamina,
          isSprinting: this.player.isSprinting,
          isGrounded: this.player.isGrounded,
          isAiming: this.thirdPersonCamera.isAiming,
          isPointerLocked: this.input.isPointerLocked,
          canEnterVehicle: nearbyCar !== null,
          isDriving: false,
          carTelemetry: null,
          fps: this.engine.getFps(),
          loadedChunks: this.chunkManager?.getLoadedChunkCount() ?? 0,
          timeOfDay: this.worldTime?.getTimeOfDay ?? 12,
          mission: this.missionManager?.getHudState() ?? null,
        });
      }
      this.trafficAIController?.updateHUD(this.hud?.getState() || {
        stamina: this.player.stamina,
        maxStamina: this.player.maxStamina,
        isSprinting: this.player.isSprinting,
        isGrounded: this.player.isGrounded,
        isAiming: this.thirdPersonCamera.isAiming,
        isPointerLocked: this.input.isPointerLocked,
        canEnterVehicle: nearbyCar !== null,
        isDriving: this.activeCar !== null,
        carTelemetry: this.activeCar?.getTelemetry() ?? null,
        fps: this.engine.getFps(),
        loadedChunks: this.chunkManager?.getLoadedChunkCount() ?? 0,
        timeOfDay: this.worldTime?.getTimeOfDay ?? 12,
      });
    }
  }

  /**
   * Finds the closest vehicle within interaction radius of the on-foot player.
   */
  private findNearestCarInRange(): Car | null {
    if (!this.player) {
      return null;
    }

    this.player.getPosition(this.scratchPlayerPos);
    let closestCar: Car | null = null;
    let closestDistSq = Game.ENTER_VEHICLE_RADIUS * Game.ENTER_VEHICLE_RADIUS;

    for (const car of this.cars) {
      car.getPosition(this.scratchCarPos);
      const dx = this.scratchCarPos.x - this.scratchPlayerPos.x;
      const dy = this.scratchCarPos.y - this.scratchPlayerPos.y;
      const dz = this.scratchCarPos.z - this.scratchPlayerPos.z;
      const distSq = dx * dx + dy * dy + dz * dz;

      if (distSq <= closestDistSq) {
        closestDistSq = distSq;
        closestCar = car;
      }
    }

    return closestCar;
  }

  private enterCar(car: Car): void {
    if (!this.player || !this.thirdPersonCamera) {
      return;
    }

    this.player.enterVehicle();
    car.setOccupied(true);
    this.activeCar = car;
    this.thirdPersonCamera.setDrivingMode(true);
    this.thirdPersonCamera.setExcludedCollider(car.chassisCollider);
  }

  private exitActiveCar(): void {
    if (!this.player || !this.thirdPersonCamera || !this.activeCar) {
      return;
    }

    const exitPos = this.activeCar.getSafeExitPosition();
    this.activeCar.getForwardXZ(this.scratchCarForward);
    const facingYaw = Math.atan2(
      -this.scratchCarForward.x,
      -this.scratchCarForward.z,
    );

    this.activeCar.setOccupied(false);
    this.activeCar = null;

    this.player.exitVehicle(exitPos, facingYaw);
    this.thirdPersonCamera.setDrivingMode(false);
    this.thirdPersonCamera.setExcludedCollider(this.player.collider);
  }

  private readonly handleResize = (): void => {
    this.engine.resize();
  };
}
