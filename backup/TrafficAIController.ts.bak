import { Vector3 } from '@babylonjs/core';
import type { Game } from '../core/Game.ts';
import type { RoadGraph } from '../data/RoadGraph.ts';
import type { PhysicsWorld } from '../core/PhysicsWorld.ts';
import type { GameWorld } from '../core/ecs.ts';
import { Scene } from '@babylonjs/core';
import type { ShadowGenerator } from '@babylonjs/core';

import TrafficAI from './TrafficAI.ts';

export class TrafficAIController {
  private aiSystem: TrafficAI | null = null;
  private config = {
    maxVehicles: 20,
    spawnInterval: 3000,
    updateInterval: 150,
    maxSpeed: 15,
    pedestrianDensity: 0.12,
  };

  constructor(
    private readonly scene: Scene,
    private readonly physics: PhysicsWorld,
    private readonly ecsWorld: GameWorld,
    private readonly roadGraph: RoadGraph,
    private readonly shadowGenerator: ShadowGenerator,
    private readonly game: Game,
  ) {}

  public start(): void {
    this.aiSystem = new TrafficAI(
      this.scene,
      this.physics,
      this.ecsWorld,
      this.roadGraph,
      {
        maxVehicles: this.config.maxVehicles,
        spawnInterval: this.config.spawnInterval,
        updateInterval: this.config.updateInterval,
        maxSpeed: this.config.maxSpeed,
        pedestrianDensity: this.config.pedestrianDensity,
      },
    );
  }

  public update(dt: number, playerPosition: Vector3): void {
    if (!this.aiSystem) {
      return;
    }

    const currentTime = performance.now();
    this.aiSystem.update(currentTime, playerPosition);
    this.aiSystem.updatePlayerPosition(playerPosition);
  }

  public getVehicleCount(): number {
    return this.aiSystem?.getVehicleCount() ?? 0;
  }

  public getPedestrianCount(): number {
    return this.aiSystem?.getPedestrianCount() ?? 0;
  }

  public dispose(): void {
    if (this.aiSystem) {
      this.aiSystem.cleanup();
      this.aiSystem = null;
    }
  }

  public updateHUD(hudState: any): void {
    if (this.aiSystem) {
      const vehicleCount = this.aiSystem.getVehicleCount();
      const pedestrianCount = this.aiSystem.getPedestrianCount();
      hudState.trafficInfo = {
        vehicleCount,
        pedestrianCount,
        totalEntities: vehicleCount + pedestrianCount,
      };
    }
  }
}