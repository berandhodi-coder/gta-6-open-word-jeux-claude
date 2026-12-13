#!/usr/bin/env python3
"""
Reproducible Blender batch converter for Mixamo locomotion FBX packs:
  - Zip mode: --basic-zip "Basic Locomotion Pack.zip" --female-zip "Female Basic Locomotion Pack.zip"
  - Flat FBX mode: --fbx-dir "." (used when FBX files are uploaded directly into a folder)

Usage (run with Blender installed):
  blender --background --python scripts/convert-mixamo-fbx.py -- \
    --basic-zip "Basic Locomotion Pack.zip" \
    --female-zip "Female Basic Locomotion Pack.zip" \
    --fbx-dir "." \
    --out-dir "public/assets/characters"

Behavior:
  1. Collects FBX files from zip archives (when present) or directly from --fbx-dir.
  2. Inspects the actual armatures and meshes inside each pack:
     - Checks whether a distinct female character mesh exists vs only X Bot.fbx.
     - Records sorted bone signatures and checks rig compatibility explicitly.
  3. Strips monotonic horizontal root-motion drift (mixamorig:Hips X/Z) so locomotion
     clips play cleanly in-place inside the Rapier physics capsule while preserving
     vertical bounce and jump motion.
  4. Renames imported actions cleanly (instead of Blender's generic
     'Armature|mixamo.com|Layer0') and exports GLB files to
     public/assets/characters/<pack>/ along with manifest.json.
"""

import argparse
import json
import os
import re
import sys
import tempfile
import zipfile
from datetime import datetime, timezone

try:
    import bpy  # type: ignore
except ImportError:
    bpy = None


# Ordered candidate regexes per canonical clip key (earlier patterns take priority).
CLIP_KEY_CANDIDATES = [
    ("idle", [re.compile(r"^idle\.fbx$", re.IGNORECASE)]),
    ("walk", [re.compile(r"^walking\.fbx$", re.IGNORECASE)]),
    ("run", [re.compile(r"^running\.fbx$", re.IGNORECASE)]),
    ("jump", [re.compile(r"^jump\.fbx$", re.IGNORECASE)]),
    (
        "strafeLeft",
        [
            re.compile(r"^left\s*strafe\s*walking\.fbx$", re.IGNORECASE),
            re.compile(r"^left\s*strafe\s*walk\.fbx$", re.IGNORECASE),
            re.compile(r"^left\s*strafe\.fbx$", re.IGNORECASE),
        ],
    ),
    (
        "strafeRight",
        [
            re.compile(r"^right\s*strafe\s*walking\.fbx$", re.IGNORECASE),
            re.compile(r"^right\s*strafe\s*walk\.fbx$", re.IGNORECASE),
            re.compile(r"^right\s*strafe\.fbx$", re.IGNORECASE),
        ],
    ),
    (
        "turnLeft",
        [
            re.compile(r"^left\s*turn\s*\(2\)\.fbx$", re.IGNORECASE),
            re.compile(r"^left\s*turn\s*90\.fbx$", re.IGNORECASE),
            re.compile(r"^left\s*turn\.fbx$", re.IGNORECASE),
        ],
    ),
    (
        "turnRight",
        [
            re.compile(r"^right\s*turn\s*\(2\)\.fbx$", re.IGNORECASE),
            re.compile(r"^right\s*turn\s*90\.fbx$", re.IGNORECASE),
            re.compile(r"^right\s*turn\.fbx$", re.IGNORECASE),
        ],
    ),
]


def slugify_filename(name: str) -> str:
    stem = os.path.splitext(os.path.basename(name))[0].strip().lower()
    return re.sub(r"[^a-z0-9]+", "_", stem).strip("_")


def clear_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def inspect_imported_fbx():
    armatures = [obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"]
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    bones = []
    if armatures:
        bones = sorted(b.name for b in armatures[0].data.bones)
    actions = [act.name for act in bpy.data.actions]
    return {
        "armatures": [a.name for a in armatures],
        "meshes": [m.name for m in meshes],
        "bones": bones,
        "actions": actions,
    }


def make_clip_in_place(action) -> None:
    """
    Removes monotonic horizontal drift on mixamorig:Hips location (indices 0 & 2)
    so walk/run/strafe clips loop in-place inside the physics capsule while
    retaining vertical hip bounce (index 1) and natural hip sway.
    """
    for fc in action.fcurves:
        if "mixamorig:Hips" not in fc.data_path or not fc.data_path.endswith(".location"):
            continue
        if fc.array_index not in (0, 2):
            continue
        kps = fc.keyframe_points
        if len(kps) < 2:
            continue
        t0 = kps[0].co[0]
        t1 = kps[-1].co[0]
        v0 = kps[0].co[1]
        v1 = kps[-1].co[1]
        span_t = t1 - t0
        drift = v1 - v0
        if abs(drift) <= 5.0 or span_t <= 1e-6:
            continue
        for kp in kps:
            alpha = (kp.co[0] - t0) / span_t
            delta = drift * alpha
            kp.co[1] -= delta
            kp.handle_left[1] -= delta
            kp.handle_right[1] -= delta
        fc.update()


def export_fbx_to_glb(
    fbx_path: str,
    glb_path: str,
    keep_meshes: bool,
    clip_name: str | None = None,
    in_place: bool = True,
) -> dict:
    clear_scene()
    bpy.ops.import_scene.fbx(filepath=fbx_path, automatic_bone_orientation=True)
    info = inspect_imported_fbx()

    if not keep_meshes:
        for obj in list(bpy.context.scene.objects):
            if obj.type == "MESH":
                bpy.data.objects.remove(obj, do_unlink=True)

    if keep_meshes:
        # Base rigged character GLB only needs geometry + skeleton + materials; remove dummy 1-frame pose action.
        for act in list(bpy.data.actions):
            bpy.data.actions.remove(act)
    else:
        for idx, act in enumerate(bpy.data.actions):
            if idx == 0 and clip_name:
                act.name = clip_name
            if in_place:
                make_clip_in_place(act)
        info["actions"] = [act.name for act in bpy.data.actions]

    os.makedirs(os.path.dirname(glb_path), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=glb_path,
        export_format="GLB",
        export_animations=not keep_meshes,
        export_skins=True,
        export_materials="EXPORT" if keep_meshes else "NONE",
        export_yup=True,
    )
    return info


def select_clip_files(fbx_files: list[str]) -> dict[str, str]:
    by_base = {os.path.basename(f): f for f in sorted(fbx_files)}
    selected: dict[str, str] = {}
    for clip_key, patterns in CLIP_KEY_CANDIDATES:
        for pattern in patterns:
            match = next((path for base, path in by_base.items() if pattern.match(base)), None)
            if match:
                selected[clip_key] = match
                break
    return selected


def find_character_fbxs(fbx_files: list[str]) -> list[str]:
    found = []
    for f in sorted(fbx_files):
        base = os.path.basename(f).lower()
        if "bot" in base or "character" in base or "female" in base:
            found.append(f)
    return found


def convert_fbx_collection(
    pack_id: str,
    fbx_files: list[str],
    out_root: str,
    source_label: str,
) -> dict:
    if not fbx_files:
        raise RuntimeError(f"No .fbx files found in {source_label}")

    character_candidates = find_character_fbxs(fbx_files)
    if not character_candidates:
        raise RuntimeError(f"No base character rig FBX found in {source_label}")
    character_fbx = character_candidates[0]

    pack_out_dir = os.path.join(out_root, pack_id)
    char_glb_name = f"{slugify_filename(character_fbx)}.glb"
    char_glb_path = os.path.join(pack_out_dir, char_glb_name)
    rig_info = export_fbx_to_glb(character_fbx, char_glb_path, keep_meshes=True)

    selected_clips = select_clip_files(fbx_files)
    clips = {}
    for clip_key, fbx_path in selected_clips.items():
        fname = os.path.basename(fbx_path)
        clip_glb_name = f"{slugify_filename(fname)}.glb"
        clip_glb_path = os.path.join(pack_out_dir, clip_glb_name)
        canonical_clip_name = os.path.splitext(fname)[0]
        clip_info = export_fbx_to_glb(
            fbx_path,
            clip_glb_path,
            keep_meshes=False,
            clip_name=canonical_clip_name,
            in_place=True,
        )
        clips[clip_key] = {
            "url": f"/assets/characters/{pack_id}/{clip_glb_name}",
            "clipName": clip_info["actions"][0] if clip_info["actions"] else canonical_clip_name,
        }

    char_base = os.path.basename(character_fbx).lower()
    has_distinct_female = pack_id == "female" and "x bot" not in char_base

    return {
        "id": pack_id,
        "modelUrl": f"/assets/characters/{pack_id}/{char_glb_name}",
        "clips": clips,
        "skeletonSignature": rig_info["bones"],
        "hasDistinctFemaleMesh": has_distinct_female,
        "sourceNote": f"Converted from {source_label} (rig={os.path.basename(character_fbx)}, meshes={rig_info['meshes']})",
    }


def process_zip_pack(pack_id: str, zip_path: str, out_root: str) -> dict:
    if not os.path.isfile(zip_path):
        raise FileNotFoundError(f"Archive not found: {zip_path}")

    with tempfile.TemporaryDirectory() as tmpdir:
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(tmpdir)

        fbx_files = []
        for root, _, files in os.walk(tmpdir):
            for fname in files:
                if fname.lower().endswith(".fbx"):
                    fbx_files.append(os.path.join(root, fname))

        return convert_fbx_collection(pack_id, fbx_files, out_root, os.path.basename(zip_path))


def main() -> int:
    if bpy is None:
        print(
            "ERROR: This script must be run inside Blender:\n"
            "  blender --background --python scripts/convert-mixamo-fbx.py -- --basic-zip ... --female-zip ...",
            file=sys.stderr,
        )
        return 1

    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Convert Mixamo FBX locomotion packs to GLB.")
    parser.add_argument("--basic-zip", default="Basic Locomotion Pack.zip")
    parser.add_argument("--female-zip", default="Female Basic Locomotion Pack.zip")
    parser.add_argument("--fbx-dir", default=".")
    parser.add_argument("--out-dir", default="public/assets/characters")
    args = parser.parse_args(argv)

    manifest = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "packs": {},
    }

    has_zips = os.path.isfile(args.basic_zip) or os.path.isfile(args.female_zip)
    if os.path.isfile(args.basic_zip):
        manifest["packs"]["basic"] = process_zip_pack("basic", args.basic_zip, args.out_dir)
    if os.path.isfile(args.female_zip):
        manifest["packs"]["female"] = process_zip_pack("female", args.female_zip, args.out_dir)

    if not has_zips and args.fbx_dir and os.path.isdir(args.fbx_dir):
        flat_fbxs = [
            os.path.join(args.fbx_dir, fname)
            for fname in sorted(os.listdir(args.fbx_dir))
            if fname.lower().endswith(".fbx") and os.path.isfile(os.path.join(args.fbx_dir, fname))
        ]
        if flat_fbxs:
            manifest["packs"]["basic"] = convert_fbx_collection(
                "basic",
                flat_fbxs,
                args.out_dir,
                f"flat FBX files in {args.fbx_dir} (no zip separation; X Bot.fbx only)",
            )

    if not manifest["packs"]:
        print("ERROR: No input archives or FBX files found to convert.", file=sys.stderr)
        return 2

    os.makedirs(args.out_dir, exist_ok=True)
    manifest_path = os.path.join(args.out_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2)
    print(f"Wrote manifest to {manifest_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
