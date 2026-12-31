import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { UP, LOG_TO_PLANKS, itemScore } from '../src/utils.js';
import { isTargetBlocking, computeBallisticAim } from '../src/combat.js';
import { forwardOffsetFromYaw } from '../src/chase.js';

test('UP vector is a real Vec3 instance with scaled()', () => {
  assert.equal(typeof UP.scaled, 'function');
  const half = UP.scaled(0.5);
  assert.equal(half.y, 0.5);
});

test('LOG_TO_PLANKS maps all standard wood logs to valid plank names', () => {
  assert.equal(LOG_TO_PLANKS.oak_log, 'oak_planks');
  assert.equal(LOG_TO_PLANKS.spruce_log, 'spruce_planks');
  assert.equal(LOG_TO_PLANKS.crimson_stem, 'crimson_planks');
});

test('itemScore ranks tool and armor tiers accurately', () => {
  assert.ok(itemScore('netherite_sword') > itemScore('diamond_sword'));
  assert.ok(itemScore('diamond_sword') > itemScore('iron_sword'));
  assert.ok(itemScore('iron_sword') > itemScore('stone_sword'));
  assert.ok(itemScore('stone_sword') > itemScore('wooden_sword'));
});

test('isTargetBlocking detects active shield blocking and ignores non-shield fire metadata', () => {
  const onFireNoShield = { equipment: [{ name: 'iron_sword' }, null], metadata: [1] };
  assert.equal(isTargetBlocking(onFireNoShield), false);

  const blockingShield = { equipment: [{ name: 'iron_sword' }, { name: 'shield' }], metadata: { 8: 1 } };
  assert.equal(isTargetBlocking(blockingShield), true);

  const holdingShieldNotBlocking = { equipment: [{ name: 'iron_sword' }, { name: 'shield' }], metadata: { 8: 0 } };
  assert.equal(isTargetBlocking(holdingShieldNotBlocking), false);
});

test('computeBallisticAim compensates for gravity drop on distant targets', () => {
  const shooter = new Vec3(0, 64, 0);
  const target = { position: new Vec3(20, 64, 0), velocity: new Vec3(0, 0, 0), height: 1.8 };
  const aim = computeBallisticAim(shooter, target);
  assert.ok(aim.y > target.position.y + 1.8, 'Aim point should arc above target head at 20 blocks');
});

test('forwardOffsetFromYaw matches Mineflayer yaw convention (yaw=0 -> -Z, yaw=PI/2 -> -X)', () => {
  const north = forwardOffsetFromYaw(0, 1);
  assert.ok(Math.abs(north.x) < 1e-6);
  assert.ok(Math.abs(north.z + 1) < 1e-6);

  const west = forwardOffsetFromYaw(Math.PI / 2, 1);
  assert.ok(Math.abs(west.x + 1) < 1e-6);
  assert.ok(Math.abs(west.z) < 1e-6);
});
