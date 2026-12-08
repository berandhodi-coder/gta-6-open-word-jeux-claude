import { test } from 'node:test';
import assert from 'node:assert/strict';

import { clampToCircle, worldToMap } from '../src/ui/minimapMath.ts';

const CX = 90;
const CY = 90;

test('worldToMap keeps the center point at the minimap center', () => {
  const point = worldToMap(12, -7, 12, -7, 0.8, CX, CY);
  assert.equal(point.x, CX);
  assert.equal(point.y, CY);
});

test('worldToMap maps world +X to the right when yaw is zero', () => {
  const point = worldToMap(10, 0, 0, 0, 0, CX, CY);
  assert.equal(point.x, CX + 10);
  assert.equal(point.y, CY);
});

test('worldToMap maps world +Z downward when yaw is zero', () => {
  const point = worldToMap(0, 10, 0, 0, 0, CX, CY);
  assert.equal(point.x, CX);
  assert.equal(point.y, CY + 10);
});

test('worldToMap rotates world +X to the top when facing +X', () => {
  const point = worldToMap(10, 0, 0, 0, Math.PI / 2, CX, CY);
  assert.ok(Math.abs(point.x - CX) < 1e-9);
  assert.ok(Math.abs(point.y - (CY - 10)) < 1e-9);
});

test('worldToMap applies a uniform scale', () => {
  const point = worldToMap(10, 0, 0, 0, 0, CX, CY, 0.5);
  assert.equal(point.x, CX + 5);
  assert.equal(point.y, CY);
});

test('clampToCircle leaves interior points untouched', () => {
  const point = clampToCircle(CX + 3, CY + 4, CX, CY, 10);
  assert.deepEqual(point, { x: CX + 3, y: CY + 4 });
});

test('clampToCircle projects exterior points onto the edge', () => {
  const point = clampToCircle(CX + 30, CY, CX, CY, 10);
  assert.deepEqual(point, { x: CX + 10, y: CY });
});

test('clampToCircle preserves direction when clamping', () => {
  const point = clampToCircle(CX + 30, CY + 40, CX, CY, 10);
  assert.ok(Math.abs(point.x - (CX + 6)) < 1e-9);
  assert.ok(Math.abs(point.y - (CY + 8)) < 1e-9);
});
