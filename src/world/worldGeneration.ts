/**
 * Deterministic world layout for the expanded city.
 *
 * The world is a square grid of 100m chunks. Only a 3x3 window is streamed at
 * runtime; the full grid is generated lazily and deterministically from chunk
 * coordinates so revisiting a chunk always produces identical geometry.
 */

export const CHUNK_SIZE = 100;
export const WORLD_CHUNKS = 13; // 13 x 13 chunks = 1300m x 1300m
export const WORLD_HALF_SIZE = (WORLD_CHUNKS * CHUNK_SIZE) / 2; // 650m
export const MIN_CHUNK = -(WORLD_CHUNKS - 1) / 2; // -6
export const MAX_CHUNK = (WORLD_CHUNKS - 1) / 2; // 6
export const STREAM_RADIUS = 1; // 3x3 active render/graph window

export const DistrictType = {
  Downtown: 'Downtown',
  Residential: 'Residential',
  Industrial: 'Industrial',
  Parks: 'Parks',
} as const;

export type DistrictType = (typeof DistrictType)[keyof typeof DistrictType];

export interface WorldBuildingConfig {
  xOffset: number;
  zOffset: number;
  width: number;
  height: number;
  depth: number;
  /** Adds a small rooftop detail to make the building read as a landmark. */
  landmark?: boolean;
}

export interface TreeOffset {
  x: number;
  z: number;
}

/**
 * Stable 2D hash in [0, 1). Uses only integer math so the same chunk always
 * yields the same layout across reloads and platforms.
 */
export function hash2D(x: number, z: number, salt = 0): number {
  let h =
    Math.imul(x | 0, 374761393) ^
    Math.imul(z | 0, 668265263) ^
    Math.imul(salt | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function getChunkCoord(
  worldX: number,
  worldZ: number,
): { x: number; z: number } {
  return {
    x: Math.floor((worldX + CHUNK_SIZE * 0.5) / CHUNK_SIZE),
    z: Math.floor((worldZ + CHUNK_SIZE * 0.5) / CHUNK_SIZE),
  };
}

export function isChunkInWorld(chunkX: number, chunkZ: number): boolean {
  return (
    chunkX >= MIN_CHUNK &&
    chunkX <= MAX_CHUNK &&
    chunkZ >= MIN_CHUNK &&
    chunkZ <= MAX_CHUNK
  );
}

export function clampChunkCoord(value: number): number {
  return Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, Math.trunc(value)));
}

/**
 * Four concentric districts: a 3x3 downtown core, then residential,
 * industrial, and outer parks/suburbs rings.
 */
export function getDistrictForChunk(
  chunkX: number,
  chunkZ: number,
): DistrictType {
  const maxCoord = Math.max(Math.abs(chunkX), Math.abs(chunkZ));
  if (maxCoord <= 1) {
    return DistrictType.Downtown;
  }
  if (maxCoord <= 3) {
    return DistrictType.Residential;
  }
  if (maxCoord <= 5) {
    return DistrictType.Industrial;
  }
  return DistrictType.Parks;
}

/**
 * The existing test obstacle course and mission targets live in the central
 * chunks. Keep them building-free so missions remain reachable.
 */
export function isCentralPlazaChunk(chunkX: number, chunkZ: number): boolean {
  return chunkX === 0 && (chunkZ === 0 || chunkZ === 1);
}

function scaled(hash: number, min: number, max: number): number {
  return min + (max - min) * hash;
}

function baseSlotConfigs(
  chunkX: number,
  chunkZ: number,
  saltBase: number,
  minWidth: number,
  maxWidth: number,
  minHeight: number,
  maxHeight: number,
): WorldBuildingConfig[] {
  const slots: Array<[number, number]> = [
    [-23, -23],
    [23, -23],
    [-23, 23],
    [23, 23],
  ];

  return slots.map(([xOffset, zOffset], index) => {
    const width = scaled(
      hash2D(chunkX, chunkZ, saltBase + index * 3),
      minWidth,
      maxWidth,
    );
    const depth = scaled(
      hash2D(chunkX, chunkZ, saltBase + index * 3 + 1),
      minWidth,
      maxWidth,
    );
    const height = scaled(
      hash2D(chunkX, chunkZ, saltBase + index * 3 + 2),
      minHeight,
      maxHeight,
    );
    return {
      xOffset,
      zOffset,
      width,
      depth,
      height,
      landmark: chunkX === 1 && chunkZ === 0 && index === 0,
    };
  });
}

function extraSlotConfigs(
  chunkX: number,
  chunkZ: number,
  saltBase: number,
  minWidth: number,
  maxWidth: number,
  minHeight: number,
  maxHeight: number,
): WorldBuildingConfig[] {
  const vertical = hash2D(chunkX, chunkZ, saltBase) < 0.5;
  const slots: Array<[number, number]> = vertical
    ? [
        [38, 23],
        [-38, -23],
      ]
    : [
        [23, 38],
        [-23, -38],
      ];

  return slots.map(([xOffset, zOffset], index) => ({
    xOffset,
    zOffset,
    width: scaled(
      hash2D(chunkX, chunkZ, saltBase + 10 + index * 3),
      minWidth,
      maxWidth,
    ),
    depth: scaled(
      hash2D(chunkX, chunkZ, saltBase + 11 + index * 3),
      minWidth,
      maxWidth,
    ),
    height: scaled(
      hash2D(chunkX, chunkZ, saltBase + 12 + index * 3),
      minHeight,
      maxHeight,
    ),
  }));
}

/**
 * Deterministic building placement for one chunk. The central plaza is kept
 * empty; all other districts place 4-6 buildings in the quadrants around the
 * road cross. Footprints stay clear of the 14m roads and sidewalks.
 */
export function getBuildingConfigsForChunk(
  district: DistrictType,
  chunkX: number,
  chunkZ: number,
): WorldBuildingConfig[] {
  if (isCentralPlazaChunk(chunkX, chunkZ)) {
    return [];
  }

  switch (district) {
    case DistrictType.Downtown:
      return [
        ...baseSlotConfigs(chunkX, chunkZ, 100, 12, 16, 30, 60),
        ...extraSlotConfigs(chunkX, chunkZ, 140, 8, 12, 18, 30),
      ];
    case DistrictType.Residential:
      return [
        ...baseSlotConfigs(chunkX, chunkZ, 200, 10, 14, 6, 12),
        ...extraSlotConfigs(chunkX, chunkZ, 240, 8, 10, 5, 9),
      ];
    case DistrictType.Industrial:
      return baseSlotConfigs(chunkX, chunkZ, 300, 20, 26, 10, 18);
    case DistrictType.Parks:
      return hash2D(chunkX, chunkZ, 400) > 0.4
        ? [
            {
              xOffset: 23,
              zOffset: 23,
              width: scaled(hash2D(chunkX, chunkZ, 401), 8, 12),
              depth: scaled(hash2D(chunkX, chunkZ, 402), 8, 12),
              height: scaled(hash2D(chunkX, chunkZ, 403), 4, 6),
            },
          ]
        : [];
    default:
      return [];
  }
}

const PARK_TREE_SLOTS: TreeOffset[] = [
  { x: -35, z: -35 },
  { x: -20, z: -35 },
  { x: 20, z: -35 },
  { x: 35, z: -35 },
  { x: -35, z: -20 },
  { x: 35, z: -20 },
  { x: -35, z: 20 },
  { x: 35, z: 20 },
  { x: -35, z: 35 },
  { x: -20, z: 35 },
  { x: 20, z: 35 },
  { x: 35, z: 35 },
];

function isTreeClearOfBuildings(
  tree: TreeOffset,
  buildings: WorldBuildingConfig[],
): boolean {
  return buildings.every((building) => {
    const insideX =
      Math.abs(tree.x - building.xOffset) < building.width * 0.5 + 2;
    const insideZ =
      Math.abs(tree.z - building.zOffset) < building.depth * 0.5 + 2;
    return !(insideX && insideZ);
  });
}

/**
 * Deterministic decorative tree placement. Trees have no colliders, but offsets
 * avoid the road cross and building footprints so they never visually intersect
 * traffic or structures.
 */
export function getTreeOffsetsForChunk(
  district: DistrictType,
  chunkX: number,
  chunkZ: number,
): TreeOffset[] {
  if (isCentralPlazaChunk(chunkX, chunkZ)) {
    // Preserve a few plaza trees, but keep the Z road and mission target clear.
    return chunkZ === 0
      ? [
          { x: -25, z: -25 },
          { x: 25, z: -25 },
          { x: -25, z: 25 },
          { x: 25, z: 25 },
        ]
      : [];
  }

  const buildings = getBuildingConfigsForChunk(district, chunkX, chunkZ);

  if (district === DistrictType.Parks) {
    const count = 6 + Math.floor(hash2D(chunkX, chunkZ, 500) * 3);
    return PARK_TREE_SLOTS.filter(
      (tree, index) =>
        hash2D(chunkX, chunkZ, 510 + index) > 0.25 &&
        isTreeClearOfBuildings(tree, buildings),
    ).slice(0, count);
  }

  if (district === DistrictType.Residential) {
    const count = 2 + Math.floor(hash2D(chunkX, chunkZ, 520) * 3);
    return PARK_TREE_SLOTS.filter(
      (tree, index) =>
        hash2D(chunkX, chunkZ, 530 + index) > 0.55 &&
        isTreeClearOfBuildings(tree, buildings),
    ).slice(0, count);
  }

  if (district === DistrictType.Industrial) {
    const tree = { x: 47, z: 47 };
    return hash2D(chunkX, chunkZ, 540) > 0.6 &&
      isTreeClearOfBuildings(tree, buildings)
      ? [tree]
      : [];
  }

  const tree = { x: 47, z: 47 };
  return hash2D(chunkX, chunkZ, 550) > 0.7 &&
    isTreeClearOfBuildings(tree, buildings)
    ? [tree]
    : [];
}
