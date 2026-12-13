# Project memory

## Product intent & audience

- Existing GTA-style open-world game (repo: `github.com/berandhodi-coder/gta-6-open-word-jeux-claude`), developed incrementally via milestones.
- Current focus: Milestone 6 — traffic AI (vehicle road-following) and pedestrian navigation. Milestone 7 follows only if documented.
- User works via explicit milestone plans with strict rules: inspection before edits, incremental changes, no unverified claims, no commit/push/PR/merge without explicit permission, no touching `main`, preserve all existing work.

## Brand personality & voice

- (Not applicable — game project; no brand/voice context inferred.)

## Visual design & UX direction

- Rendered with Babylon.js; gameplay systems use bitECS entities + Rapier physics.
- Existing player-facing systems that must be preserved: player controls, vehicle physics, HUD, minimap, world streaming, day/night cycle.
- AI vehicles are currently spawned as dynamic physics bodies but moved kinematically — an inconsistency to resolve (prefer kinematic movement for road-following AI).

## Decisions, constraints & rationale

- **Environment limitation:** this workspace has no Git repo and no GitHub remote; Git is fully blocked. Bolt auto-saves files. Branch checks/commits/PRs must happen outside the workspace; report this clearly to the user.
- Build tooling: `dev` (Vite), `build` (`tsc && vite build`), `lint` (`tsc --noEmit` — lint is just the type-check). No test framework exists.
- No Supabase; game state is purely in-memory — leave it that way.
- **Key architecture findings:**
  - `src/ai/TrafficAI.ts` is corrupted (bad merge): contains a full duplicate of ChunkManager (missing `DistrictType` enum), loose sidewalk-waypoint helpers accessing RoadGraph private `nodes` map, and a broken `TrafficAI` class (missing `calculateEdgePosition`, `createVehicleMesh`, `cleanupPedestrian`; undefined `currentTime` and bitecs imports; assignment to a constant; `cleanupVehicle` called with wrong key). ~90 type errors, all in the two AI files.
  - Real ChunkManager lives in `src/world/ChunkManager.ts`.
  - `Game.ts` is clean; AI already wired into fixed 60 Hz update loop. Prior `MEMORY_REPORT.md` syntax-error claim is stale.
  - `RoadGraph.ts` healthy; public API: `addChunkRoads`, `removeChunkRoads`, `getNearestIntersection`, `getConnectedEdges`. No public node enumeration — planned minimal public accessor (first API addition).
  - `TrafficAIController.ts`: wrong import style (expects nonexistent default export) + unused params.
  - **Stale-entity bug:** chunk unload does not dispose nearby AI vehicles/pedestrians — no link between chunk unloading and AI cleanup.
- **Agreed repair plan (proposed, pending user approval):** rewrite `TrafficAI.ts` as one clean class (drop duplicate ChunkManager/dead helpers; vehicles follow edges via public RoadGraph API; pedestrians walk sidewalk offsets of road edges — no separate pedestrian graph); add chunk-unload AI cleanup with full mesh/body/ECS disposal; fix controller imports; add public node accessor to RoadGraph.
- No Milestone 7 documentation exists anywhere — do not start it; ask the user instead.
- Pedestrian navigation scope: world data supports sidewalk offsets along road edges only; no dedicated pedestrian graph.

## Open questions & assumptions

- Unverified until repairs land: whether kinematic movement for AI vehicles is acceptable to the user (vs. dynamic bodies steered by physics).
- Milestone 7 scope undefined — awaiting documentation or user direction.
- Whether user will sync the repaired workspace back to the GitHub repo externally, since Git is blocked here.