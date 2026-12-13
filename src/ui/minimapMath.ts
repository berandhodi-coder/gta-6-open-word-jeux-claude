/**
 * Pure minimap projection helpers shared by the renderer and tests.
 *
 * The minimap is a top-down radar centered on the player and rotated so the
 * camera's forward direction points up. This mirrors the canvas transform used
 * for roads and vehicles: translate to the center, rotate by -yaw, then
 * translate by -center. Projecting a world point directly produces the same
 * result while letting fixed-size icons stay upright.
 */

export interface MapPoint {
  x: number;
  y: number;
}

/**
 * Projects a world XZ point into minimap pixel space.
 *
 * @param worldX World-space X.
 * @param worldZ World-space Z.
 * @param centerX Player/world X at the minimap center.
 * @param centerZ Player/world Z at the minimap center.
 * @param yaw Camera yaw in radians (0 = looking along -Z).
 * @param centerPx Canvas X of the minimap center.
 * @param centerPy Canvas Y of the minimap center.
 * @param scale Pixels per world unit (default 1).
 */
export function worldToMap(
  worldX: number,
  worldZ: number,
  centerX: number,
  centerZ: number,
  yaw: number,
  centerPx: number,
  centerPy: number,
  scale: number = 1,
): MapPoint {
  const dx = (worldX - centerX) * scale;
  const dz = (worldZ - centerZ) * scale;
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);

  return {
    x: centerPx + dx * cos + dz * sin,
    y: centerPy - dx * sin + dz * cos,
  };
}

/**
 * Clamps a point to a circle so off-screen objective markers remain visible at
 * the minimap edge.
 */
export function clampToCircle(
  x: number,
  y: number,
  centerX: number,
  centerY: number,
  radius: number,
): MapPoint {
  const dx = x - centerX;
  const dy = y - centerY;
  const distance = Math.hypot(dx, dy);

  if (distance <= radius || distance === 0) {
    return { x, y };
  }

  const factor = radius / distance;
  return { x: centerX + dx * factor, y: centerY + dy * factor };
}
