import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { UP, LOG_TO_PLANKS, itemScore, safeClearControl } from '../src/utils.js';
import { isTargetBlocking, computeBallisticAim, selectBestTarget } from '../src/combat.js';
import { forwardOffsetFromYaw, headingToCompass, canSafelySprintJump } from '../src/chase.js';
import { resolveProviderConfig, parseBrainResponse, decideFallback } from '../src/brain.js';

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

test('safeClearControl never releases jump while bot is in water', () => {
  const calls = [];
  const waterBot = {
    entity: { isInWater: true },
    setControlState: (ctrl, val) => calls.push([ctrl, val])
  };
  safeClearControl(waterBot, 'jump');
  safeClearControl(waterBot, 'sprint');
  assert.deepEqual(calls, [['sprint', false]]);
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

test('selectBestTarget respects LLM preference and avoids ping-ponging between 2 runners', () => {
  const mockBot = { entity: { position: new Vec3(0, 64, 0) } };
  const r1 = { id: 1, username: 'Alice', position: new Vec3(10, 64, 0), equipment: [] };
  const r2 = { id: 2, username: 'Bob', position: new Vec3(14, 64, 0), equipment: [] };

  const pickedPref = selectBestTarget(mockBot, [r1, r2], { preferredName: 'Bob' });
  assert.equal(pickedPref.username, 'Bob');

  const pickedSticky = selectBestTarget(mockBot, [r1, r2], { currentTargetId: 2 });
  assert.equal(pickedSticky.username, 'Alice'); // 10 vs (14 - 3.5 = 10.5)
});

test('forwardOffsetFromYaw matches Mineflayer yaw convention (yaw=0 -> -Z, yaw=PI/2 -> -X)', () => {
  const north = forwardOffsetFromYaw(0, 1);
  assert.ok(Math.abs(north.x) < 1e-6);
  assert.ok(Math.abs(north.z + 1) < 1e-6);

  const west = forwardOffsetFromYaw(Math.PI / 2, 1);
  assert.ok(Math.abs(west.x + 1) < 1e-6);
  assert.ok(Math.abs(west.z) < 1e-6);
});

test('headingToCompass maps Minecraft XZ vectors to cardinal directions', () => {
  assert.equal(headingToCompass(0, -1), 'N');
  assert.equal(headingToCompass(1, 0), 'E');
  assert.equal(headingToCompass(0, 1), 'S');
  assert.equal(headingToCompass(-1, 0), 'W');
  assert.equal(headingToCompass(1, -1), 'NE');
});

test('canSafelySprintJump blocks jumping into lava or low ceilings', () => {
  const baseBot = {
    food: 20,
    targetDigBlock: null,
    entity: { position: new Vec3(0, 64, 0), yaw: 0, onGround: true, isInWater: false, isInLava: false },
    blockAt: pos => {
      if (pos.y <= 63) return { name: 'grass_block', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    }
  };
  assert.equal(canSafelySprintJump(baseBot), true);

  const lavaAheadBot = {
    ...baseBot,
    blockAt: pos => {
      if (pos.z < 0 && pos.y <= 64) return { name: 'lava', boundingBox: 'empty' };
      return { name: 'air', boundingBox: 'empty' };
    }
  };
  assert.equal(canSafelySprintJump(lavaAheadBot), false);
});

test('LLM brain resolves free providers, parses JSON responses, and falls back cleanly', () => {
  const ollama = resolveProviderConfig({ enabled: true, provider: 'ollama' }, {});
  assert.equal(ollama.ready, true);
  assert.equal(ollama.model, 'llama3.2:3b');

  const groqMissingKey = resolveProviderConfig({ enabled: true, provider: 'groq' }, {});
  assert.equal(groqMissingKey.ready, false);

  const parsed = parseBrainResponse(
    '```json\n{"strategy":"CUT_OFF","target":"runner2","gearGoal":"none","aggression":"aggressive","reason":"Closer and unshielded","taunt":"Found you!"}\n```',
    ['Runner1', 'Runner2']
  );
  assert.equal(parsed.strategy, 'CUT_OFF');
  assert.equal(parsed.aggression, 'aggressive');
  assert.equal(parsed.target, 'Runner2');
  assert.equal(parsed.taunt, 'Found you!');

  const fallback = decideFallback({
    bot: { health: 20, foodCount: 5, weaponRank: 3, secondsSinceStart: 45 },
    runners: [{ username: 'Runner1', visible: false, lastPortal: false, lastKnownSecAgo: 10, heading: 'NE' }]
  });
  assert.equal(fallback.strategy, 'SEARCH_AREA');
  assert.equal(fallback.target, 'Runner1');
});
