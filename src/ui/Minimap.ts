import type { RoadGraph } from '../data/RoadGraph.ts';
import type { Vector3 } from '@babylonjs/core';
import type { Car } from '../vehicles/Car.ts';
import { clampToCircle, worldToMap } from './minimapMath.ts';

export interface MinimapMissionTarget {
  x: number;
  z: number;
}

/**
 * Clean, readable minimap rendered onto a canvas overlay.
 * Shows roads, player position, and available vehicles, rotated relative to camera heading.
 */
export class Minimap {
  private readonly container: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  private readonly width = 180;
  private readonly height = 180;

  constructor(
    _roadGraph: RoadGraph,
    private readonly getCameraYaw: () => number,
    private readonly getTargetPosition: () => Vector3,
    private readonly getCars: () => Car[],
    private readonly getMissionTarget: () => MinimapMissionTarget | null = () => null,
  ) {
    this.container = document.createElement('div');
    this.container.style.position = 'absolute';
    this.container.style.bottom = '20px';
    this.container.style.left = '20px';
    this.container.style.width = `${this.width}px`;
    this.container.style.height = `${this.height}px`;
    this.container.style.borderRadius = '50%';
    this.container.style.overflow = 'hidden';
    this.container.style.background = 'rgba(12, 16, 23, 0.88)';
    this.container.style.border = '2px solid rgba(255, 255, 255, 0.28)';
    this.container.style.boxShadow = '0 8px 32px rgba(0, 0, 0, 0.6)';
    this.container.style.pointerEvents = 'none';

    this.canvas = document.createElement('canvas');
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';

    this.ctx = this.canvas.getContext('2d')!;
    this.container.appendChild(this.canvas);
    document.body.appendChild(this.container);
  }

  public update(): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const cx = w * 0.5;
    const cy = h * 0.5;

    ctx.clearRect(0, 0, w, h);

    // Radar background
    ctx.fillStyle = '#111620';
    ctx.fillRect(0, 0, w, h);

    const targetPos = this.getTargetPosition();
    const yaw = this.getCameraYaw();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-yaw);
    ctx.translate(-targetPos.x, -targetPos.z);

    // Draw local grid roads
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 5;

    const gridSize = 100;
    const startX = Math.floor((targetPos.x - 200) / gridSize) * gridSize;
    const endX = Math.floor((targetPos.x + 200) / gridSize) * gridSize;
    const startZ = Math.floor((targetPos.z - 200) / gridSize) * gridSize;
    const endZ = Math.floor((targetPos.z + 200) / gridSize) * gridSize;

    for (let x = startX; x <= endX; x += gridSize) {
      ctx.beginPath();
      ctx.moveTo(x, startZ);
      ctx.lineTo(x, endZ);
      ctx.stroke();
    }
    for (let z = startZ; z <= endZ; z += gridSize) {
      ctx.beginPath();
      ctx.moveTo(startX, z);
      ctx.lineTo(endX, z);
      ctx.stroke();
    }

    // Draw vehicles as orange dots
    const cars = this.getCars();
    for (const car of cars) {
      const carPos = car.getPosition();
      ctx.fillStyle = '#f97316';
      ctx.beginPath();
      ctx.arc(carPos.x, carPos.z, 5, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();

    // Player indicator at center pointing up
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -7);
    ctx.lineTo(6, 7);
    ctx.lineTo(0, 3.5);
    ctx.lineTo(-6, 7);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    this.drawMissionTarget(targetPos, yaw, cx, cy);
  }

  private drawMissionTarget(
    targetPos: Vector3,
    yaw: number,
    cx: number,
    cy: number,
  ): void {
    const target = this.getMissionTarget();
    if (!target) {
      return;
    }

    const projected = worldToMap(
      target.x,
      target.z,
      targetPos.x,
      targetPos.z,
      yaw,
      cx,
      cy,
    );
    const point = clampToCircle(projected.x, projected.y, cx, cy, cx - 10);
    const pulse = 0.7 + 0.3 * Math.sin(performance.now() * 0.006);

    const ctx = this.ctx;
    ctx.save();
    ctx.translate(point.x, point.y);
    ctx.globalAlpha = pulse;
    ctx.fillStyle = '#facc15';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -7);
    ctx.lineTo(7, 0);
    ctx.lineTo(0, 7);
    ctx.lineTo(-7, 0);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
    ctx.restore();
  }

  public dispose(): void {
    this.container.remove();
  }
}
