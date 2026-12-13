/**
 * Georeferencing, world-scale constants, and scalable district metadata for a
 * Rabat-inspired 13 km x 13 km (169 km^2) open-world map.
 *
 * Geographic provenance is explicitly separated so future milestones can swap
 * approximate district envelopes and procedural infill with verified GIS/OSM
 * road and parcel datasets without breaking world coordinates or gameplay.
 */

export const CHUNK_SIZE = 100;
export const WORLD_CHUNKS = 130; // 130 x 130 logical chunks = 16,900 chunks
export const TOTAL_LOGICAL_CHUNKS = WORLD_CHUNKS * WORLD_CHUNKS;
export const WORLD_SIZE = WORLD_CHUNKS * CHUNK_SIZE; // 13,000 m x 13,000 m
export const WORLD_HALF_SIZE = WORLD_SIZE / 2; // 6,500 m
export const STREAM_RADIUS = 1; // 3x3 active streaming window (max 9 resident chunks)

/**
 * Chunk (0, 0) stays centered on world origin (0, 0) covering [-50, +50] so
 * the central plaza, obstacles, missions, and spawn coordinates remain invariant.
 * Across 130 chunks per axis, valid chunk indices span [-65, +64] -> [-6550, +6450] m.
 */
export const MIN_CHUNK = -Math.floor(WORLD_CHUNKS / 2); // -65
export const MAX_CHUNK = WORLD_CHUNKS + MIN_CHUNK - 1; // 64
export const WORLD_MIN_COORD = MIN_CHUNK * CHUNK_SIZE - CHUNK_SIZE * 0.5; // -6550
export const WORLD_MAX_COORD = MAX_CHUNK * CHUNK_SIZE + CHUNK_SIZE * 0.5; // 6450
export const WORLD_CENTER_OFFSET = (WORLD_MIN_COORD + WORLD_MAX_COORD) * 0.5; // -50

export const DistrictType = {
  Downtown: 'Downtown',
  Residential: 'Residential',
  Industrial: 'Industrial',
  Parks: 'Parks',
} as const;

export type DistrictType = (typeof DistrictType)[keyof typeof DistrictType];

/**
 * Distinguishes verified landmark reference coordinates from coarse
 * directional district approximations and generic procedural infill.
 */
export type SpatialProvenance =
  | 'reference-anchor'
  | 'approximate-zone'
  | 'procedural-filler';

export interface GeoCoord {
  lat: number;
  lon: number;
}

export interface WorldXZ {
  x: number;
  z: number;
}

export interface RabatReferenceAnchor {
  id: string;
  name: string;
  provenance: 'reference-anchor';
  geo: GeoCoord;
  note: string;
}

export type RabatZoneId =
  | 'central-plaza'
  | 'hassan-historic'
  | 'bouregreg-waterfront'
  | 'agdal'
  | 'hay-riad'
  | 'outer-greenbelt'
  | 'outer-urban-infill';

export interface RabatZoneMetadata {
  id: RabatZoneId;
  displayName: string;
  districtType: DistrictType;
  provenance: SpatialProvenance;
  description: string;
}

const EARTH_RADIUS_M = 6_378_137;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Coarse WGS84 landmark anchor near central Rabat (Hassan plateau), mapped to
 * local game origin (0, 0). Game axes follow +X = East, -Z = North (matching
 * camera yaw = 0 and minimap up).
 */
export const RABAT_ORIGIN: RabatReferenceAnchor = {
  id: 'rabat-origin',
  name: 'Rabat Central Plateau Anchor',
  provenance: 'reference-anchor',
  geo: { lat: 34.0225, lon: -6.826 },
  note: 'Coarse landmark centroid anchoring local game origin (0,0); not surveyed street-level CAD/GIS data.',
};

/**
 * Coarse landmark-level WGS84 reference points establishing true compass
 * orientation and metric scale across the 13 km x 13 km Rabat playspace.
 */
export const RABAT_REFERENCE_ANCHORS: ReadonlyArray<RabatReferenceAnchor> = [
  RABAT_ORIGIN,
  {
    id: 'hassan-tower',
    name: 'Hassan Tower / Historic Plateau',
    provenance: 'reference-anchor',
    geo: { lat: 34.0242, lon: -6.8228 },
    note: 'Approximate landmark centroid near northeast edge of central plateau.',
  },
  {
    id: 'bouregreg-valley',
    name: 'Bouregreg Waterfront Corridor',
    provenance: 'reference-anchor',
    geo: { lat: 34.0265, lon: -6.812 },
    note: 'Approximate riverside corridor centroid northeast of Hassan Tower.',
  },
  {
    id: 'agdal-core',
    name: 'Agdal Urban District',
    provenance: 'reference-anchor',
    geo: { lat: 33.9985, lon: -6.849 },
    note: 'Approximate district centroid southwest of city center.',
  },
  {
    id: 'hay-riad-core',
    name: 'Hay Riad Modern District',
    provenance: 'reference-anchor',
    geo: { lat: 33.973, lon: -6.866 },
    note: 'Approximate district centroid (Mahaj Riad / central Hay Riad, ~5.5 km SSW of origin).',
  },
];

const ORIGIN_COS_LAT = Math.cos(RABAT_ORIGIN.geo.lat * DEG_TO_RAD);

/**
 * Converts a WGS84 latitude/longitude into local game world XZ meters relative
 * to `RABAT_ORIGIN` (+X East, -Z North).
 */
export function geoToWorld(lat: number, lon: number): WorldXZ {
  const dLatRad = (lat - RABAT_ORIGIN.geo.lat) * DEG_TO_RAD;
  const dLonRad = (lon - RABAT_ORIGIN.geo.lon) * DEG_TO_RAD;
  return {
    x: dLonRad * EARTH_RADIUS_M * ORIGIN_COS_LAT || 0,
    z: -dLatRad * EARTH_RADIUS_M || 0,
  };
}

/**
 * Inverse tangent-plane projection from local game world XZ meters back to
 * approximate WGS84 latitude/longitude around `RABAT_ORIGIN`.
 */
export function worldToGeo(worldX: number, worldZ: number): GeoCoord {
  const dLatRad = -worldZ / EARTH_RADIUS_M;
  const dLonRad = worldX / (EARTH_RADIUS_M * ORIGIN_COS_LAT);
  return {
    lat: RABAT_ORIGIN.geo.lat + dLatRad * RAD_TO_DEG,
    lon: RABAT_ORIGIN.geo.lon + dLonRad * RAD_TO_DEG,
  };
}

export function isWithinWorldBounds(worldX: number, worldZ: number): boolean {
  return (
    worldX >= WORLD_MIN_COORD &&
    worldX <= WORLD_MAX_COORD &&
    worldZ >= WORLD_MIN_COORD &&
    worldZ <= WORLD_MAX_COORD
  );
}

export const RABAT_ZONES: Record<RabatZoneId, RabatZoneMetadata> = {
  'central-plaza': {
    id: 'central-plaza',
    displayName: 'Central Civic Plaza',
    districtType: DistrictType.Downtown,
    provenance: 'approximate-zone',
    description:
      'Preserved open obstacle & mission plaza at origin chunks (0,0) and (0,1).',
  },
  'hassan-historic': {
    id: 'hassan-historic',
    displayName: 'Hassan / Historic Center',
    districtType: DistrictType.Downtown,
    provenance: 'approximate-zone',
    description:
      'Approximate central Rabat historic plateau zone; awaiting detailed road & medina footprint milestone.',
  },
  'bouregreg-waterfront': {
    id: 'bouregreg-waterfront',
    displayName: 'Bouregreg Waterfront',
    districtType: DistrictType.Parks,
    provenance: 'approximate-zone',
    description:
      'Approximate northeast river corridor and waterfront promenade zone; placeholder layout until river geometry milestone.',
  },
  agdal: {
    id: 'agdal',
    displayName: 'Agdal',
    districtType: DistrictType.Residential,
    provenance: 'approximate-zone',
    description:
      'Approximate southwest-central dense mixed-use and avenue zone; placeholder blocks until OSM road import.',
  },
  'hay-riad': {
    id: 'hay-riad',
    displayName: 'Hay Riad',
    districtType: DistrictType.Downtown,
    provenance: 'approximate-zone',
    description:
      'Approximate southern modern administrative and residential boulevard zone.',
  },
  'outer-greenbelt': {
    id: 'outer-greenbelt',
    displayName: 'Rabat Greenbelt & Periphery',
    districtType: DistrictType.Parks,
    provenance: 'procedural-filler',
    description:
      'Procedural greenbelt and low-density outer perimeter filling the 13 km x 13 km boundary.',
  },
  'outer-urban-infill': {
    id: 'outer-urban-infill',
    displayName: 'Greater Rabat Urban Infill',
    districtType: DistrictType.Industrial,
    provenance: 'procedural-filler',
    description:
      'Generic deterministic procedural blocks outside named core zones.',
  },
};

/**
 * Maps any chunk coordinate inside [-65, 64] to a Rabat zone descriptor in O(1)
 * time with zero pre-allocated grid storage.
 *
 * Orientation matches `geoToWorld`: +X = East, -Z = North, +Z = South, -X = West.
 */
export function getRabatZoneForChunk(
  chunkX: number,
  chunkZ: number,
): RabatZoneMetadata {
  if (chunkX === 0 && (chunkZ === 0 || chunkZ === 1)) {
    return RABAT_ZONES['central-plaza'];
  }

  // Keep immediate 3x3 origin core downtown (preserves existing core skyline & tests).
  const maxAbs = Math.max(Math.abs(chunkX), Math.abs(chunkZ));
  if (maxAbs <= 1) {
    return RABAT_ZONES['hassan-historic'];
  }

  // Bouregreg river valley & waterfront corridor stretching ENE from Hassan plateau.
  if (chunkX >= 4 && chunkX <= 30 && chunkZ >= -18 && chunkZ <= 2) {
    return RABAT_ZONES['bouregreg-waterfront'];
  }

  // Hassan / historic urban plateau around origin (excluding river corridor above).
  if (maxAbs <= 10) {
    return RABAT_ZONES['hassan-historic'];
  }

  // Agdal urban grid: ~1.2 km to ~3.6 km SSW of central plateau.
  if (chunkX >= -32 && chunkX <= 4 && chunkZ >= 12 && chunkZ <= 38) {
    return RABAT_ZONES.agdal;
  }

  // Hay Riad modern district: ~4.2 km to ~6.2 km SSW of origin.
  if (chunkX >= -52 && chunkX <= -10 && chunkZ >= 40 && chunkZ <= 60) {
    return RABAT_ZONES['hay-riad'];
  }

  // Outer greenbelt ring near 13 km city perimeter.
  if (maxAbs >= 52) {
    return RABAT_ZONES['outer-greenbelt'];
  }

  // Remaining intermediate periphery alternates cleanly between residential & light-industrial filler.
  const sector = (Math.abs(chunkX * 3 + chunkZ * 5) % 4);
  if (sector <= 1) {
    return {
      ...RABAT_ZONES['outer-urban-infill'],
      districtType: DistrictType.Residential,
    };
  }
  return RABAT_ZONES['outer-urban-infill'];
}
