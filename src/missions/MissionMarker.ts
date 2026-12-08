import {
  Color3,
  MeshBuilder,
  Scene,
  StandardMaterial,
  TransformNode,
} from '@babylonjs/core';
import type {
  MissionMarkerHandle,
  MissionMarkerTarget,
  MissionStatus,
} from './MissionTypes.ts';

const STATUS_COLORS: Record<MissionStatus, Color3> = {
  Inactive: new Color3(0.62, 0.65, 0.7),
  Active: new Color3(0.98, 0.82, 0.2),
  Completed: new Color3(0.13, 0.77, 0.37),
  Failed: new Color3(0.94, 0.27, 0.27),
};

/**
 * Creates the world-space objective marker: a ground ring plus a soft vertical
 * light beam. A single reusable marker avoids churn when the active target
 * changes between checkpoints; it is hidden when no target exists.
 */
export function createMissionMarker(scene: Scene): MissionMarkerHandle {
  const root = new TransformNode('missionMarkerRoot', scene);

  const ringMaterial = new StandardMaterial('missionMarkerRingMat', scene);
  ringMaterial.diffuseColor = new Color3(0, 0, 0);
  ringMaterial.emissiveColor = STATUS_COLORS.Active.clone();
  ringMaterial.disableLighting = true;
  ringMaterial.backFaceCulling = false;

  const beamMaterial = new StandardMaterial('missionMarkerBeamMat', scene);
  beamMaterial.diffuseColor = new Color3(0, 0, 0);
  beamMaterial.emissiveColor = STATUS_COLORS.Active.clone();
  beamMaterial.disableLighting = true;
  beamMaterial.backFaceCulling = false;
  beamMaterial.alpha = 0.22;

  const ring = MeshBuilder.CreateTorus(
    'missionMarkerRing',
    { diameter: 6, thickness: 0.35, tessellation: 40 },
    scene,
  );
  ring.parent = root;
  ring.position.y = 0.2;
  ring.material = ringMaterial;
  ring.isPickable = false;
  ring.visibility = 0.9;

  const beam = MeshBuilder.CreateCylinder(
    'missionMarkerBeam',
    { height: 14, diameterTop: 0.3, diameterBottom: 1.6, tessellation: 18 },
    scene,
  );
  beam.parent = root;
  beam.position.y = 7;
  beam.material = beamMaterial;
  beam.isPickable = false;

  let target: MissionMarkerTarget | null = null;
  let elapsed = 0;
  let disposed = false;

  root.setEnabled(false);

  const applyStatusColor = (status: MissionStatus): void => {
    const color = STATUS_COLORS[status];
    ringMaterial.emissiveColor.copyFrom(color);
    beamMaterial.emissiveColor.copyFrom(color);
  };

  return {
    setTarget(next: MissionMarkerTarget | null): void {
      target = next;
      if (!next) {
        root.setEnabled(false);
        return;
      }

      root.setEnabled(true);
      root.position.set(next.x, 0, next.z);
      const scale = Math.max(0.5, next.radius / 3);
      ring.scaling.set(scale, 1, scale);
    },

    setStatus(status: MissionStatus): void {
      applyStatusColor(status);
    },

    update(dt: number): void {
      if (disposed || !target) {
        return;
      }
      elapsed += Math.max(0, dt);
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 4);
      beamMaterial.alpha = 0.14 + pulse * 0.12;
      ring.visibility = 0.72 + pulse * 0.28;
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      target = null;
      ring.dispose();
      beam.dispose();
      ringMaterial.dispose();
      beamMaterial.dispose();
      root.dispose();
    },
  };
}
