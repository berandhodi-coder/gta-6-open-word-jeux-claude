import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_SIZE,
  MAX_CHUNK,
  MIN_CHUNK,
  WORLD_CHUNKS,
  WORLD_HALF_SIZE,
  DistrictType,
  clampChunkCoord,
  getBuildingConfigsForChunk,
  getChunkCoord,
  getDistrictForChunk,
  getTreeOffsetsForChunk,
  hash2D,
  isCentralPlazaChunk,
  isChunkInWorld,
} from '../src/world/worldGeneration.ts';
import { DEFAULT_MISSIONS, type Vec3 } from '../src/missions/MissionTypes.ts';

function missionTargets(): Vec3[] {
  const targets: Vec3[] = [];
  for (const mission of DEFAULT_MISSIONS) {
    if (mission.completion.kind === 'checkpoints') {
      for (const checkpoint of mission.completion.checkpoints) {
        targets.push(checkpoint.position);
      }
    } else {
      targets.push(mission.completion.position);
    }
  }
  return targets;
}

test('world constants describe a 13x13, 1300m world', () => {
  assert.equal(WORLD_CHUNKS, 13);
  assert.equal(CHUNK_SIZE, 100);
  assert.equal(WORLD_HALF_SIZE, 650);
  assert.equal(MIN_CHUNK, -6);
  assert.equal(MAX_CHUNK, 6);
});

test('chunk bounds and coordinate clamping', () => {
  assert.equal(isChunkInWorld(-6, -6), true);
  assert.equal(isChunkInWorld(6, 6), true);
  assert.equal(isChunkInWorld(-7, 0), false);
  assert.equal(isChunkInWorld(0, 7), false);
  assert.equal(clampChunkCoord(-99), -6);
  assert.equal(clampChunkCoord(99), 6);
  assert.equal(clampChunkCoord(2.9), 2);

  assert.deepEqual(getChunkCoord(0, 0), { x: 0, z: 0 });
  assert.deepEqual(getChunkCoord(649, 649), { x: 6, z: 6 });
  assert.deepEqual(getChunkCoord(-649, -649), { x: -6, z: -6 });
});

test('districts form a downtown core and three outer rings', () => {
  assert.equal(getDistrictForChunk(0, 0), DistrictType.Downtown);
  assert.equal(getDistrictForChunk(1, 1), DistrictType.Downtown);
  assert.equal(getDistrictForChunk(2, 0), DistrictType.Residential);
  assert.equal(getDistrictForChunk(3, 3), DistrictType.Residential);
  assert.equal(getDistrictForChunk(4, 0), DistrictType.Industrial);
  assert.equal(getDistrictForChunk(5, 5), DistrictType.Industrial);
  assert.equal(getDistrictForChunk(6, 0), DistrictType.Parks);
  assert.equal(getDistrictForChunk(-6, 6), DistrictType.Parks);
});

test('central plaza chunks remain building-free', () => {
  assert.equal(isCentralPlazaChunk(0, 0), true);
  assert.equal(isCentralPlazaChunk(0, 1), true);
  assert.equal(isCentralPlazaChunk(1, 0), false);
  assert.deepEqual(
    getBuildingConfigsForChunk(DistrictType.Downtown, 0, 0),
    [],
  );
  assert.deepEqual(
    getBuildingConfigsForChunk(DistrictType.Downtown, 0, 1),
    [],
  );
});

test('hash2D is stable and bounded', () => {
  const a = hash2D(3, -4, 7);
  assert.equal(a, hash2D(3, -4, 7));
  assert.notEqual(a, hash2D(4, -4, 7));
  assert.ok(a >= 0 && a < 1);
});

test('building generation is deterministic and district-sized', () => {
  const downtownA = getBuildingConfigsForChunk(DistrictType.Downtown, 1, 0);
  const downtownB = getBuildingConfigsForChunk(DistrictType.Downtown, 1, 0);
  assert.deepEqual(downtownA, downtownB);
  assert.equal(downtownA.length, 6);

  assert.equal(
    getBuildingConfigsForChunk(DistrictType.Residential, 2, 0).length,
    6,
  );
  assert.equal(
    getBuildingConfigsForChunk(DistrictType.Industrial, 4, 0).length,
    4,
  );
  assert.ok(
    getBuildingConfigsForChunk(DistrictType.Parks, 6, 0).length <= 1,
  );
  assert.notDeepEqual(
    getBuildingConfigsForChunk(DistrictType.Downtown, 1, 0),
    getBuildingConfigsForChunk(DistrictType.Downtown, 1, 1),
  );
});

test('buildings stay inside their chunk and clear of the road cross', () => {
  for (let chunkX = MIN_CHUNK; chunkX <= MAX_CHUNK; chunkX++) {
    for (let chunkZ = MIN_CHUNK; chunkZ <= MAX_CHUNK; chunkZ++) {
      const district = getDistrictForChunk(chunkX, chunkZ);
      for (const cfg of getBuildingConfigsForChunk(district, chunkX, chunkZ)) {
        assert.ok(
          Math.abs(cfg.xOffset) + cfg.width * 0.5 <= CHUNK_SIZE * 0.5,
          `x bounds for ${chunkX},${chunkZ}`,
        );
        assert.ok(
          Math.abs(cfg.zOffset) + cfg.depth * 0.5 <= CHUNK_SIZE * 0.5,
          `z bounds for ${chunkX},${chunkZ}`,
        );
        const overlapsRoadX = Math.abs(cfg.xOffset) - cfg.width * 0.5 < 10;
        const overlapsRoadZ = Math.abs(cfg.zOffset) - cfg.depth * 0.5 < 10;
        assert.ok(
          !(overlapsRoadX && overlapsRoadZ),
          `road clearance for ${chunkX},${chunkZ}`,
        );
      }
    }
  }
});

test('default mission targets are inside the world and outside buildings', () => {
  const targets = missionTargets();
  for (const target of targets) {
    assert.ok(Math.abs(target.x) <= WORLD_HALF_SIZE);
    assert.ok(Math.abs(target.z) <= WORLD_HALF_SIZE);
  }

  for (let chunkX = MIN_CHUNK; chunkX <= MAX_CHUNK; chunkX++) {
    for (let chunkZ = MIN_CHUNK; chunkZ <= MAX_CHUNK; chunkZ++) {
      const district = getDistrictForChunk(chunkX, chunkZ);
      for (const cfg of getBuildingConfigsForChunk(district, chunkX, chunkZ)) {
        const buildingX = chunkX * CHUNK_SIZE + cfg.xOffset;
        const buildingZ = chunkZ * CHUNK_SIZE + cfg.zOffset;
        for (const target of targets) {
          const insideX = Math.abs(target.x - buildingX) < cfg.width * 0.5;
          const insideZ = Math.abs(target.z - buildingZ) < cfg.depth * 0.5;
          assert.ok(
            !(insideX && insideZ),
            `mission target ${target.x},${target.z} blocked by building ${chunkX},${chunkZ}`,
          );
        }
      }
    }
  }
});

test('tree offsets are deterministic and avoid roads and buildings', () => {
  for (let chunkX = MIN_CHUNK; chunkX <= MAX_CHUNK; chunkX++) {
    for (let chunkZ = MIN_CHUNK; chunkZ <= MAX_CHUNK; chunkZ++) {
      const district = getDistrictForChunk(chunkX, chunkZ);
      const first = getTreeOffsetsForChunk(district, chunkX, chunkZ);
      assert.deepEqual(first, getTreeOffsetsForChunk(district, chunkX, chunkZ));
      const buildings = getBuildingConfigsForChunk(district, chunkX, chunkZ);
      for (const tree of first) {
        assert.ok(
          Math.abs(tree.x) > 10 || Math.abs(tree.z) > 10,
          `tree on road at ${chunkX},${chunkZ}`,
        );
        for (const building of buildings) {
          const insideX =
            Math.abs(tree.x - building.xOffset) < building.width * 0.5 + 2;
          const insideZ =
            Math.abs(tree.z - building.zOffset) < building.depth * 0.5 + 2;
          assert.ok(
            !(insideX && insideZ),
            `tree inside building at ${chunkX},${chunkZ}`,
          );
        }
      }
    }
  }
});
