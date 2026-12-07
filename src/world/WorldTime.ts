import {
  Color3,
  Color4,
  DirectionalLight,
  HemisphericLight,
  Scene,
  Vector3,
} from '@babylonjs/core';

/**
 * Manages the continuous day/night cycle (1 real second = 1 in-game minute),
 * updating lighting, sky colors, sun direction, and streetlights efficiently.
 */
export class WorldTime {
  private timeOfDay = 10.0; // Starts at 10:00 AM
  private readonly sunDirection = new Vector3();
  private isNightState = false;

  constructor(
    private readonly scene: Scene,
    private readonly sunLight: DirectionalLight,
    private readonly hemiLight: HemisphericLight,
    private readonly onNightStateChange?: (isNight: boolean) => void,
  ) {}

  public get getTimeOfDay(): number {
    return this.timeOfDay;
  }

  public get isNight(): boolean {
    return this.isNightState;
  }

  /**
   * Advances time (1 real second = 1 in-game minute -> 1 hour per 60 real seconds)
   * and updates sun rotation and lighting.
   */
  public update(dt: number): void {
    // dt is in seconds. 1 real second = 1 in-game minute = 1/60th of an hour.
    this.timeOfDay = (this.timeOfDay + dt / 60) % 24;

    const hour = this.timeOfDay;
    const night = hour < 6 || hour > 19;

    if (night !== this.isNightState) {
      this.isNightState = night;
      this.onNightStateChange?.(this.isNightState);
    }

    // Sun angle calculation (0 to 24 hours -> 0 to 2*PI angle)
    const sunAngle = ((hour - 6) / 24) * Math.PI * 2;
    const sunY = Math.sin(sunAngle);
    const sunX = Math.cos(sunAngle);

    this.sunDirection.set(-sunX * 0.6, -sunY, -0.4).normalize();
    this.sunLight.direction.copyFrom(this.sunDirection);

    // Dynamic lighting intensities based on time of day
    if (hour >= 6 && hour < 8) {
      // Dawn transition
      const t = (hour - 6) / 2;
      this.sunLight.intensity = t * 1.35;
      this.hemiLight.intensity = 0.4 + t * 0.28;
      this.scene.clearColor = new Color4(
        0.54 + t * 0.1,
        0.5 + t * 0.21,
        0.65 + t * 0.23,
        1.0,
      );
    } else if (hour >= 8 && hour <= 18) {
      // Day
      this.sunLight.intensity = 1.35;
      this.hemiLight.intensity = 0.68;
      this.scene.clearColor = new Color4(0.54, 0.71, 0.88, 1.0);
    } else if (hour > 18 && hour <= 20) {
      // Dusk transition
      const t = (20 - hour) / 2;
      this.sunLight.intensity = t * 1.35;
      this.hemiLight.intensity = 0.4 + t * 0.28;
      this.scene.clearColor = new Color4(
        0.2 + t * 0.34,
        0.25 + t * 0.46,
        0.4 + t * 0.48,
        1.0,
      );
    } else {
      // Night
      this.sunLight.intensity = 0.08;
      this.hemiLight.intensity = 0.18;
      this.scene.clearColor = new Color4(0.04, 0.06, 0.1, 1.0);
    }

    if (this.scene.fogColor) {
      this.scene.fogColor.copyFrom(
        new Color3(
          this.scene.clearColor.r,
          this.scene.clearColor.g,
          this.scene.clearColor.b,
        ),
      );
    }
  }
}
