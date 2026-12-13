import type { EntityId } from 'bitecs';
import type { Scene, ShadowGenerator, Vector3 } from '@babylonjs/core';
import type { HudState } from '../ui/HudOverlay.ts';
import type { Game } from '../core/Game.ts';
import type { RoadGraph } from '../data/RoadGraph.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import type { GameWorld } from '../core/ecs.ts';
import type { AmbientVehicleHandle } from '../vehicles/Car.ts';
import type { MixamoCharacterLoader } from '../animation/MixamoCharacterLoader.ts';
import {
  TrafficAI,
  type AmbientVehicleCandidate,
  type TrafficAIConfig,
} from './TrafficAI.ts';

/**
 * Extended HUD state carrying AI traffic telemetry appended by the controller.
 */
export interface TrafficHudState extends HudState {
  trafficInfo?: {
    vehicleCount: number;
    pedestrianCount: number;
    totalEntities: number;
  };
}

export class TrafficAIController {
  private readonly scene: Scene;
  private readonly physics: PhysicsWorld;
  private readonly ecsWorld: GameWorld;
  private readonly roadGraph: RoadGraph;
  private readonly config: TrafficAIConfig = {
    maxVehicles: 12,
    spawnInterval: 1200,
    updateInterval: 100,
    maxSpeed: 14,
    pedestrianDensity: 0.25,
  };

  private readonly sampleGroundY?: (x: number, z: number) => number;
  private readonly shadowGenerator: ShadowGenerator;
  private readonly characterLoader?: MixamoCharacterLoader;

  private aiSystem: TrafficAI | null = null;
  private elapsedMs = 0;

  constructor(
    scene: Scene,
    physics: PhysicsWorld,
    ecsWorld: GameWorld,
    roadGraph: RoadGraph,
    shadowGenerator: ShadowGenerator,
    _game: Game,
    sampleGroundY?: (x: number, z: number) => number,
    characterLoader?: MixamoCharacterLoader,
  ) {
    this.scene = scene;
    this.physics = physics;
    this.ecsWorld = ecsWorld;
    this.roadGraph = roadGraph;
    this.shadowGenerator = shadowGenerator;
    this.sampleGroundY = sampleGroundY;
    this.characterLoader = characterLoader;
  }

  public start(): void {
    if (this.aiSystem && !this.aiSystem.isDisposed()) {
      return;
    }

    this.elapsedMs = 0;
    this.aiSystem = new TrafficAI(
      this.scene,
      this.physics,
      this.ecsWorld,
      this.roadGraph,
      {
        ...this.config,
        sampleGroundY: this.sampleGroundY,
        shadowGenerator: this.shadowGenerator,
        characterLoader: this.characterLoader,
      },
    );
  }

  public update(dt: number, focusPosition: Vector3, currentTimeMs?: number): void {
    if (!this.aiSystem || this.aiSystem.isDisposed()) {
      return;
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    this.elapsedMs += safeDt * 1000;
    const timestampMs =
      currentTimeMs !== undefined && Number.isFinite(currentTimeMs)
        ? currentTimeMs
        : this.elapsedMs;

    this.aiSystem.update(timestampMs, safeDt, focusPosition);
  }

  public getVehicleCount(): number {
    return this.aiSystem?.getVehicleCount() ?? 0;
  }

  public getPedestrianCount(): number {
    return this.aiSystem?.getPedestrianCount() ?? 0;
  }

  public findNearestVehicleInRange(
    position: Vector3,
    maxRadius: number,
  ): AmbientVehicleCandidate | null {
    return this.aiSystem?.findNearestVehicleInRange(position, maxRadius) ?? null;
  }

  public promoteVehicle(entityId: EntityId): AmbientVehicleHandle | null {
    return this.aiSystem?.promoteVehicle(entityId) ?? null;
  }

  public canReturnVehicle(position: Vector3, yaw: number): boolean {
    return this.aiSystem?.canReturnVehicle(position, yaw) ?? false;
  }

  public returnPromotedVehicle(
    handle: AmbientVehicleHandle,
    position: Vector3,
    yaw: number,
  ): boolean {
    return this.aiSystem?.returnPromotedVehicle(handle, position, yaw) ?? false;
  }

  public dispose(): void {
    if (this.aiSystem) {
      this.aiSystem.dispose();
      this.aiSystem = null;
    }
  }

  public updateHUD(hudState: HudState): TrafficHudState {
    const vehicleCount = this.getVehicleCount();
    const pedestrianCount = this.getPedestrianCount();
    return {
      ...hudState,
      trafficInfo: {
        vehicleCount,
        pedestrianCount,
        totalEntities: vehicleCount + pedestrianCount,
      },
    };
  }
}
