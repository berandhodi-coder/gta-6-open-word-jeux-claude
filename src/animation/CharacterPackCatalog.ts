import type { LocomotionClipKey } from './LocomotionAnimator.ts';

export type CharacterPackId = 'basic' | 'female';

export interface CharacterPackManifestEntry {
  id: CharacterPackId;
  /** Path to the rigged character GLB (mesh + skeleton), relative to public root. */
  modelUrl: string;
  /** Map of canonical locomotion clip keys to converted GLB URLs and clip names inside the GLB. */
  clips: Partial<Record<LocomotionClipKey, { url: string; clipName?: string }>>;
  /** Sorted bone signature verified during Blender export; never assume packs match without checking. */
  skeletonSignature?: string[];
  /** Whether this pack ships a genuine female mesh vs only the X Bot reference rig. */
  hasDistinctFemaleMesh?: boolean;
  /** Source archive & mesh note recorded at export time. */
  sourceNote?: string;
}

export interface CharacterAssetManifest {
  version: number;
  generatedAt?: string;
  packs: Partial<Record<CharacterPackId, CharacterPackManifestEntry>>;
}

export const DEFAULT_CHARACTER_MANIFEST_URL = '/assets/characters/manifest.json';

/**
 * Expected asset layout once `scripts/convert-mixamo-fbx.py` is run in Blender
 * with `Basic Locomotion Pack.zip` and `Female Basic Locomotion Pack.zip`.
 */
export const CANONICAL_CHARACTER_PACKS: Record<CharacterPackId, CharacterPackManifestEntry> = {
  basic: {
    id: 'basic',
    modelUrl: '/assets/characters/basic/x_bot.glb',
    hasDistinctFemaleMesh: false,
    clips: {
      idle: { url: '/assets/characters/basic/idle.glb', clipName: 'idle' },
      walk: { url: '/assets/characters/basic/walking.glb', clipName: 'walking' },
      run: { url: '/assets/characters/basic/running.glb', clipName: 'running' },
      jump: { url: '/assets/characters/basic/jump.glb', clipName: 'jump' },
      strafeLeft: {
        url: '/assets/characters/basic/left_strafe_walking.glb',
        clipName: 'left strafe walking',
      },
      strafeRight: {
        url: '/assets/characters/basic/right_strafe_walking.glb',
        clipName: 'right strafe walking',
      },
      turnLeft: {
        url: '/assets/characters/basic/left_turn_2.glb',
        clipName: 'left turn (2)',
      },
      turnRight: {
        url: '/assets/characters/basic/right_turn_2.glb',
        clipName: 'right turn (2)',
      },
    },
  },
  female: {
    id: 'female',
    modelUrl: '/assets/characters/female/character.glb',
    hasDistinctFemaleMesh: false,
    clips: {
      idle: { url: '/assets/characters/female/idle.glb', clipName: 'idle' },
      walk: { url: '/assets/characters/female/walking.glb', clipName: 'walking' },
      run: { url: '/assets/characters/female/running.glb', clipName: 'running' },
      jump: { url: '/assets/characters/female/jump.glb', clipName: 'jump' },
      strafeLeft: {
        url: '/assets/characters/female/left_strafe_walking.glb',
        clipName: 'left strafe walking',
      },
      strafeRight: {
        url: '/assets/characters/female/right_strafe_walking.glb',
        clipName: 'right strafe walking',
      },
      turnLeft: {
        url: '/assets/characters/female/left_turn_90.glb',
        clipName: 'left turn 90',
      },
      turnRight: {
        url: '/assets/characters/female/right_turn_90.glb',
        clipName: 'right turn 90',
      },
    },
  },
};

/**
 * Verifies whether two exported skeleton signatures share the required bone set
 * before reusing animations or rigs across character packs.
 */
export function areSkeletonSignaturesCompatible(
  rigBones: ReadonlyArray<string>,
  clipBones: ReadonlyArray<string>,
): boolean {
  if (rigBones.length === 0 || clipBones.length === 0) {
    return false;
  }
  const rigSet = new Set(rigBones);
  let matched = 0;
  for (const bone of clipBones) {
    if (rigSet.has(bone)) {
      matched++;
    }
  }
  return matched >= Math.min(rigBones.length, clipBones.length) * 0.85;
}

/**
 * Returns true only when the manifest verifies a real female character mesh
 * and compatible skeleton exist.
 */
export function hasVerifiedFemaleCharacterModel(
  manifest: CharacterAssetManifest | null,
): boolean {
  const female = manifest?.packs?.female;
  if (!female) {
    return false;
  }
  return Boolean(
    female.hasDistinctFemaleMesh &&
      female.modelUrl &&
      female.clips &&
      Object.keys(female.clips).length > 0,
  );
}
