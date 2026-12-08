import { Vector3 } from '@babylonjs/core';
import { Scene, type ShadowGenerator } from '@babylonjs/core';
import type { HudState } from '../ui/HudOverlay.ts';
import type { Game } from '../core/Game.ts';
import type { RoadGraph } from '../data/RoadGraph.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import type { GameWorld } from '../core/ecs.ts';
import { TrafficAI, type TrafficAIConfig } from './TrafficAI.ts';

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
  private aiSystem: TrafficAI | null = null;
  private readonly config: TrafficAIConfig = {
    maxVehicles: 12,
    spawnInterval: 1200,
    updateInterval: 100,
    maxSpeed: 14,
    pedestrianDensity: 0.25,
  };

  constructor(
    private readonly scene: Scene,
    private readonly physics: PhysicsWorld,
    private readonly ecsWorld: GameWorld,
    private readonly roadGraph: RoadGraph,
    _shadowGenerator: ShadowGenerator,
    _game: Game,
  ) {}

  public start(): void {
    this.aiSystem = new TrafficAI(
      this.scene,
      this.physics,
      this.ecsWorld,
      this.roadGraph,
      this.config,
    );
  }

  public update(_dt: number, playerPosition: Vector3): void {
    if (!this.aiSystem) {
      return;
    }

    const currentTime = performance.now();
    this.aiSystem.update(currentTime, _dt, playerPosition);
  }

  public getVehicleCount(): number {
    return this.aiSystem?.getVehicleCount() ?? 0;
  }

  public getPedestrianCount(): number {
    return this.aiSystem?.getPedestrianCount() ?? 0;
  }

  public dispose(): void {
    if (this.aiSystem) {
      this.aiSystem.dispose();
      this.aiSystem = null;
    }
  }

  public updateHUD(hudState: HudState): TrafficHudState {
    const trafficInfo = this.aiSystem
      ? {
          vehicleCount: this.aiSystem.getVehicleCount(),
          pedestrianCount: this.aiSystem.getPedestrianCount(),
        }
      : { vehicleCount: 0, pedestrianCount: 0 };
    return {
      ...hudState,
      trafficInfo: {
        ...trafficInfo,
        totalEntities: trafficInfo.vehicleCount + trafficInfo.pedestrianCount,
      },
    };
  }
}
