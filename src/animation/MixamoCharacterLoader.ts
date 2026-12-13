import {
  AbstractMesh,
  AnimationGroup,
  AssetContainer,
  LoadAssetContainerAsync,
  Node,
  Scene,
  ShadowGenerator,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF/index.js';
import {
  DEFAULT_CHARACTER_MANIFEST_URL,
  areSkeletonSignaturesCompatible,
  type CharacterAssetManifest,
  type CharacterPackId,
  type CharacterPackManifestEntry,
} from './CharacterPackCatalog.ts';
import {
  adaptBabylonAnimationGroup,
  type LocomotionClipKey,
  type LocomotionClipMap,
} from './LocomotionAnimator.ts';

export interface LoadedCharacterVisual {
  readonly packId: CharacterPackId;
  readonly rootNode: TransformNode;
  readonly meshes: AbstractMesh[];
  readonly clips: LocomotionClipMap;
  readonly animationGroups: AnimationGroup[];
  setVisible(visible: boolean): void;
  dispose(): void;
}

export interface MixamoLoadOptions {
  /** Offset from entity physics center down to ground contact (e.g. -Player.TOTAL_HEIGHT * 0.5). */
  groundOffsetY?: number;
  /** Optional uniform scale multiplier applied to the imported GLB root. */
  modelScale?: number;
  /** Additional local yaw offset in radians if the GLB forward axis differs from -Z. */
  facingOffsetYaw?: number;
  shadowGenerator?: ShadowGenerator;
  manifestUrl?: string;
}

interface CachedPackAssets {
  entry: CharacterPackManifestEntry;
  modelContainer: AssetContainer;
  clipContainers: Partial<Record<LocomotionClipKey, { container: AssetContainer; clipName?: string }>>;
}

function normalizeBoneName(name: string): string {
  const colonIdx = name.lastIndexOf(':');
  return (colonIdx >= 0 ? name.slice(colonIdx + 1) : name).trim();
}

/**
 * Retargets all animations inside `sourceGroup` onto matching `TransformNode` / `Bone`
 * targets inside an instantiated character hierarchy using verified bone name matching.
 */
export function retargetAnimationGroupToHierarchy(
  sourceGroup: AnimationGroup,
  targetNodes: ReadonlyArray<Node>,
  instanceNamePrefix: string,
  scene: Scene,
): AnimationGroup | null {
  const byExactName = new Map<string, Node>();
  const byNormalizedName = new Map<string, Node>();
  for (const node of targetNodes) {
    byExactName.set(node.name, node);
    byNormalizedName.set(normalizeBoneName(node.name), node);
  }

  const rigBoneNames = targetNodes.map((n) => normalizeBoneName(n.name));
  const clipBoneNames: string[] = [];
  for (const ta of sourceGroup.targetedAnimations) {
    const targetName = typeof ta.target?.name === 'string' ? ta.target.name : '';
    if (targetName) {
      clipBoneNames.push(normalizeBoneName(targetName));
    }
  }

  if (
    rigBoneNames.length > 0 &&
    clipBoneNames.length > 0 &&
    !areSkeletonSignaturesCompatible(rigBoneNames, clipBoneNames)
  ) {
    return null;
  }

  const retargeted = new AnimationGroup(`${instanceNamePrefix}_${sourceGroup.name}`, scene);
  let boundCount = 0;

  for (const ta of sourceGroup.targetedAnimations) {
    const rawName = typeof ta.target?.name === 'string' ? ta.target.name : '';
    if (!rawName) {
      continue;
    }
    const target =
      byExactName.get(rawName) ?? byNormalizedName.get(normalizeBoneName(rawName));
    if (!target) {
      continue;
    }
    retargeted.addTargetedAnimation(ta.animation.clone(), target);
    boundCount++;
  }

  if (boundCount === 0) {
    retargeted.dispose();
    return null;
  }

  retargeted.normalize(sourceGroup.from, sourceGroup.to);
  return retargeted;
}

/**
 * Fetches `/assets/characters/manifest.json` safely, returning `null` when
 * converted GLB assets are not yet present in `public/assets/characters/`.
 */
export async function fetchCharacterAssetManifest(
  manifestUrl: string = DEFAULT_CHARACTER_MANIFEST_URL,
): Promise<CharacterAssetManifest | null> {
  if (typeof fetch !== 'function') {
    return null;
  }
  try {
    const response = await fetch(manifestUrl);
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as CharacterAssetManifest;
    if (!parsed || typeof parsed !== 'object' || !parsed.packs) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function resolveManifestAssetUrl(assetUrl: string, manifestUrl: string): string {
  if (/^(https?:|file:|blob:|data:)/i.test(assetUrl)) {
    return assetUrl;
  }
  if (/^(https?:|file:)/i.test(manifestUrl)) {
    try {
      return new URL(assetUrl, manifestUrl).toString();
    } catch {
      return assetUrl;
    }
  }
  return assetUrl;
}

/**
 * Caches preloaded GLB `AssetContainer`s per scene so player and ambient NPCs
 * can instantiate rigged Mixamo characters without duplicate network fetches,
 * while failing gracefully if converted GLBs are missing.
 */
export class MixamoCharacterLoader {
  private readonly scene: Scene;
  private readonly packCache = new Map<CharacterPackId, Promise<CachedPackAssets | null>>();
  private manifestPromise: Promise<CharacterAssetManifest | null> | null = null;
  private instanceCounter = 0;
  private disposed = false;

  constructor(scene: Scene) {
    this.scene = scene;
  }

  public getManifest(
    manifestUrl: string = DEFAULT_CHARACTER_MANIFEST_URL,
  ): Promise<CharacterAssetManifest | null> {
    if (!this.manifestPromise) {
      this.manifestPromise = fetchCharacterAssetManifest(manifestUrl);
    }
    return this.manifestPromise;
  }

  public async preloadPack(
    packId: CharacterPackId,
    manifestUrl: string = DEFAULT_CHARACTER_MANIFEST_URL,
  ): Promise<CachedPackAssets | null> {
    if (this.disposed) {
      return null;
    }

    const existing = this.packCache.get(packId);
    if (existing) {
      return existing;
    }

    const promise = (async (): Promise<CachedPackAssets | null> => {
      const manifest = await this.getManifest(manifestUrl);
      const entry = manifest?.packs?.[packId];
      if (!entry || !entry.modelUrl) {
        return null;
      }

      const resolvedModelUrl = resolveManifestAssetUrl(entry.modelUrl, manifestUrl);
      try {
        const modelContainer = await LoadAssetContainerAsync(resolvedModelUrl, this.scene);
        const clipContainers: CachedPackAssets['clipContainers'] = {};

        const clipEntries = Object.entries(entry.clips ?? {}) as Array<
          [LocomotionClipKey, { url: string; clipName?: string }]
        >;

        await Promise.all(
          clipEntries.map(async ([key, clipDef]) => {
            if (!clipDef?.url) {
              return;
            }
            const resolvedClipUrl = resolveManifestAssetUrl(clipDef.url, manifestUrl);
            try {
              const container = await LoadAssetContainerAsync(resolvedClipUrl, this.scene);
              clipContainers[key] = { container, clipName: clipDef.clipName };
            } catch (err) {
              console.warn(
                `[MixamoCharacterLoader] Failed to load clip '${key}' from ${resolvedClipUrl}:`,
                err,
              );
            }
          }),
        );

        return { entry, modelContainer, clipContainers };
      } catch (err) {
        console.warn(
          `[MixamoCharacterLoader] Could not load pack '${packId}' model at ${entry.modelUrl}:`,
          err,
        );
        return null;
      }
    })();

    this.packCache.set(packId, promise);
    return promise;
  }

  /**
   * Instantiates a rigged character + retargeted Mixamo clips parented under `parentNode`.
   * Returns `null` cleanly if converted GLB assets or loaders are unavailable.
   */
  public async instantiateCharacter(
    packId: CharacterPackId,
    parentNode: Node,
    options: MixamoLoadOptions = {},
  ): Promise<LoadedCharacterVisual | null> {
    if (this.disposed) {
      return null;
    }

    const cached = await this.preloadPack(packId, options.manifestUrl);
    if (!cached || this.disposed) {
      return null;
    }

    const instanceIdx = this.instanceCounter++;
    const prefix = `mixamo_${packId}_${instanceIdx}`;

    const instantiated = cached.modelContainer.instantiateModelsToScene(
      (name) => name,
      false,
      { doNotInstantiate: false },
    );

    const rootNode = new TransformNode(`${prefix}_visualRoot`, this.scene);
    rootNode.parent = parentNode;
    rootNode.position = new Vector3(0, options.groundOffsetY ?? 0, 0);

    const scale = options.modelScale ?? 1;
    rootNode.scaling.set(scale, scale, scale);
    if (options.facingOffsetYaw) {
      rootNode.rotation.y = options.facingOffsetYaw;
    }

    const targetNodes: Node[] = [];
    const meshes: AbstractMesh[] = [];
    for (const node of instantiated.rootNodes) {
      node.parent = rootNode;
      targetNodes.push(node, ...node.getDescendants(false));
    }

    for (const node of targetNodes) {
      if (node instanceof AbstractMesh) {
        node.receiveShadows = true;
        meshes.push(node);
        options.shadowGenerator?.addShadowCaster(node, true);
      }
    }

    // Stop any default clips bundled inside the base rig container to prevent conflicts.
    for (const group of instantiated.animationGroups) {
      group.stop(true);
    }

    const animationGroups: AnimationGroup[] = [...instantiated.animationGroups];
    const clips: LocomotionClipMap = {};

    const clipEntries = Object.entries(cached.clipContainers) as Array<
      [LocomotionClipKey, { container: AssetContainer; clipName?: string }]
    >;

    for (const [key, clipEntry] of clipEntries) {
      const sourceGroups = clipEntry.container.animationGroups;
      if (!sourceGroups || sourceGroups.length === 0) {
        continue;
      }

      const sourceGroup =
        (clipEntry.clipName
          ? sourceGroups.find((g) => g.name.toLowerCase() === clipEntry.clipName?.toLowerCase())
          : undefined) ?? sourceGroups[0];

      const retargeted = retargetAnimationGroupToHierarchy(
        sourceGroup,
        targetNodes,
        `${prefix}_${key}`,
        this.scene,
      );
      if (retargeted) {
        animationGroups.push(retargeted);
        clips[key] = adaptBabylonAnimationGroup(retargeted);
      }
    }

    let visualDisposed = false;
    return {
      packId,
      rootNode,
      meshes,
      clips,
      animationGroups,
      setVisible(visible: boolean): void {
        if (visualDisposed) {
          return;
        }
        rootNode.setEnabled(visible);
        for (const m of meshes) {
          m.isVisible = visible;
        }
      },
      dispose: (): void => {
        if (visualDisposed) {
          return;
        }
        visualDisposed = true;
        for (const group of animationGroups) {
          group.stop(true);
          group.dispose();
        }
        for (const mesh of meshes) {
          options.shadowGenerator?.removeShadowCaster(mesh);
        }
        instantiated.dispose();
        if (!rootNode.isDisposed()) {
          rootNode.dispose();
        }
      },
    };
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const promise of this.packCache.values()) {
      const cached = await promise;
      if (!cached) continue;
      cached.modelContainer.dispose();
      for (const clip of Object.values(cached.clipContainers)) {
        clip?.container.dispose();
      }
    }
    this.packCache.clear();
  }
}
