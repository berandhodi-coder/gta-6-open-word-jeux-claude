/**
 * Centralized Rapier 32-bit InteractionGroups definitions.
 *
 * Rapier encodes collision and solver filtering as:
 *   bits 16..31: group membership mask
 *   bits  0..15: filter mask (allowed partner groups)
 *
 * Two colliders interact iff:
 *   ((a >>> 16) & (b & 0xffff)) !== 0 && ((b >>> 16) & (a & 0xffff)) !== 0
 */
export const PhysicsGroup = {
  NONE: 0,
  WORLD_STATIC: 1 << 0,
  PLAYER: 1 << 1,
  PLAYER_VEHICLE: 1 << 2,
  AI_VEHICLE: 1 << 3,
  PEDESTRIAN: 1 << 4,
  DYNAMIC_PROP: 1 << 5,
  ALL: 0xffff,
} as const;

export type PhysicsGroupMask = number;

/**
 * Packs a 16-bit membership mask and a 16-bit filter mask into a 32-bit Rapier InteractionGroups integer.
 */
export function packInteractionGroups(membership: number, filter: number): number {
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}

/**
 * Extracts the 16-bit membership mask from a packed InteractionGroups integer.
 */
export function getGroupMembership(groups: number): number {
  return (groups >>> 16) & 0xffff;
}

/**
 * Extracts the 16-bit filter mask from a packed InteractionGroups integer.
 */
export function getGroupFilter(groups: number): number {
  return groups & 0xffff;
}

/**
 * Mirrors Rapier's pairwise compatibility test for collision/solver/raycast group bitmasks.
 */
export function areInteractionGroupsCompatible(a: number, b: number): boolean {
  const aMember = getGroupMembership(a);
  const aFilter = getGroupFilter(a);
  const bMember = getGroupMembership(b);
  const bFilter = getGroupFilter(b);
  return (aMember & bFilter) !== 0 && (bMember & aFilter) !== 0;
}

/**
 * Broad-phase collision and query filter groups.
 *
 * Matrix summary:
 * - WORLD_STATIC collides with PLAYER, PLAYER_VEHICLE, AI_VEHICLE, PEDESTRIAN, DYNAMIC_PROP
 * - PLAYER collides with WORLD_STATIC, PLAYER_VEHICLE, AI_VEHICLE, PEDESTRIAN, DYNAMIC_PROP
 * - PLAYER_VEHICLE collides with WORLD_STATIC, PLAYER, PLAYER_VEHICLE, AI_VEHICLE, PEDESTRIAN, DYNAMIC_PROP
 * - AI_VEHICLE collides with WORLD_STATIC, PLAYER, PLAYER_VEHICLE, DYNAMIC_PROP (avoids AI-on-AI/pedestrian kinematic snagging)
 * - PEDESTRIAN collides with WORLD_STATIC, PLAYER, PLAYER_VEHICLE (avoids pedestrian-on-pedestrian/AI-car kinematic snagging)
 * - DYNAMIC_PROP collides with WORLD_STATIC, PLAYER, PLAYER_VEHICLE, AI_VEHICLE, DYNAMIC_PROP
 * - CAMERA_RAY queries hit WORLD_STATIC and DYNAMIC_PROP only (ignoring player, vehicles, and pedestrians)
 * - VEHICLE_WHEEL_RAY queries hit WORLD_STATIC and DYNAMIC_PROP only
 * - EXIT_DOOR_RAY queries hit WORLD_STATIC, PLAYER_VEHICLE, AI_VEHICLE, and DYNAMIC_PROP
 */
export const COLLISION_GROUPS = {
  WORLD_STATIC: packInteractionGroups(
    PhysicsGroup.WORLD_STATIC,
    PhysicsGroup.PLAYER |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.AI_VEHICLE |
      PhysicsGroup.PEDESTRIAN |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  PLAYER: packInteractionGroups(
    PhysicsGroup.PLAYER,
    PhysicsGroup.WORLD_STATIC |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.AI_VEHICLE |
      PhysicsGroup.PEDESTRIAN |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  PLAYER_VEHICLE: packInteractionGroups(
    PhysicsGroup.PLAYER_VEHICLE,
    PhysicsGroup.WORLD_STATIC |
      PhysicsGroup.PLAYER |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.AI_VEHICLE |
      PhysicsGroup.PEDESTRIAN |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  AI_VEHICLE: packInteractionGroups(
    PhysicsGroup.AI_VEHICLE,
    PhysicsGroup.WORLD_STATIC |
      PhysicsGroup.PLAYER |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  PEDESTRIAN: packInteractionGroups(
    PhysicsGroup.PEDESTRIAN,
    PhysicsGroup.WORLD_STATIC | PhysicsGroup.PLAYER | PhysicsGroup.PLAYER_VEHICLE,
  ),
  DYNAMIC_PROP: packInteractionGroups(
    PhysicsGroup.DYNAMIC_PROP,
    PhysicsGroup.WORLD_STATIC |
      PhysicsGroup.PLAYER |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.AI_VEHICLE |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  CAMERA_RAY: packInteractionGroups(
    PhysicsGroup.ALL,
    PhysicsGroup.WORLD_STATIC | PhysicsGroup.DYNAMIC_PROP,
  ),
  VEHICLE_WHEEL_RAY: packInteractionGroups(
    PhysicsGroup.PLAYER_VEHICLE,
    PhysicsGroup.WORLD_STATIC | PhysicsGroup.DYNAMIC_PROP,
  ),
  EXIT_DOOR_RAY: packInteractionGroups(
    PhysicsGroup.PLAYER,
    PhysicsGroup.WORLD_STATIC |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.AI_VEHICLE |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  AI_VEHICLE_OBSTACLE_CAST: packInteractionGroups(
    PhysicsGroup.AI_VEHICLE,
    PhysicsGroup.WORLD_STATIC |
      PhysicsGroup.PLAYER |
      PhysicsGroup.PLAYER_VEHICLE |
      PhysicsGroup.DYNAMIC_PROP,
  ),
  PEDESTRIAN_OBSTACLE_CAST: packInteractionGroups(
    PhysicsGroup.PEDESTRIAN,
    PhysicsGroup.WORLD_STATIC | PhysicsGroup.PLAYER_VEHICLE,
  ),
} as const;

/**
 * Contact solver groups matching physical collision filters.
 */
export const SOLVER_GROUPS = {
  WORLD_STATIC: COLLISION_GROUPS.WORLD_STATIC,
  PLAYER: COLLISION_GROUPS.PLAYER,
  PLAYER_VEHICLE: COLLISION_GROUPS.PLAYER_VEHICLE,
  AI_VEHICLE: COLLISION_GROUPS.AI_VEHICLE,
  PEDESTRIAN: COLLISION_GROUPS.PEDESTRIAN,
  DYNAMIC_PROP: COLLISION_GROUPS.DYNAMIC_PROP,
} as const;
