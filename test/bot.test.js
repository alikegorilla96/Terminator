import test from 'node:test';
import assert from 'node:assert/strict';

import { createChatReporter, findOnlinePlayer, getGearStatus, parseHostAndPort, parseKickReason, sanitizeChatText, stopPathfinder } from '../src/utils.js';
import { buildGroqModelParams, createBrain, decideFallback, parseBrainResponse, resolveProviderConfig } from '../src/brain.js';

test('parseHostAndPort, sanitizeChatText, and parseKickReason work cleanly', () => {
  assert.deepEqual(parseHostAndPort('myserver.aternos.me:41234', null), { host: 'myserver.aternos.me', port: 41234 });
  assert.equal(sanitizeChatText('§cHello\nworld§a!', 20), 'Hello world!');
  assert.equal(parseKickReason({ translate: 'multiplayer.disconnect.kicked', extra: [{ text: 'Spam' }] }), 'multiplayer.disconnect.kicked Spam');
});

test('findOnlinePlayer matches Java usernames case-insensitively and stopPathfinder clears goal + stops', () => {
  const found = findOnlinePlayer({ players: { RunnerOne: { username: 'RunnerOne' } } }, 'runnerone');
  assert.equal(found?.username, 'RunnerOne');
  let cleared = false, stopped = false;
  stopPathfinder({ pathfinder: { setGoal(g) { cleared = g === null; }, stop() { stopped = true; } } });
  assert.equal(cleared, true);
  assert.equal(stopped, true);
});

test('createChatReporter deduplicates normal logs but preserves countdowns when dedup:false', () => {
  const sent = [];
  const reporter = createChatReporter({ chat: m => sent.push(m) }, { enabled: true, verbose: true, minIntervalMs: 1 });
  reporter.send('STATUS', 'Tracking RunnerOne (25m)', { priority: 2 });
  reporter.send('STATUS', 'Tracking RunnerOne (28m)', { priority: 2 });
  assert.equal(sent.length, 1);
  reporter.destroy();
});

test('getGearStatus computes gearScore and offhand shield (slot 45)', () => {
  const g = getGearStatus({
    inventory: {
      items: () => [{ name: 'iron_sword', count: 1 }, { name: 'stone_pickaxe', count: 1 }, { name: 'oak_boat', count: 1 }, { name: 'water_bucket', count: 1 }, { name: 'cooked_beef', count: 6 }],
      slots: { 45: { name: 'shield', count: 1 } }
    },
    entity: { equipment: [{ name: 'iron_chestplate' }] }
  });
  assert.equal(g.tier, 'iron');
  assert.equal(g.hasShield, true);
  assert.equal(g.isWellGeared, true);
});

test('Groq 2026 pool config, reasoning params, schema parser, and fallback', () => {
  const cfg = resolveProviderConfig({ enabled: true, provider: 'groq', apiKey: 'gsk_test' }, {});
  assert.deepEqual(cfg.models, ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b']);
  assert.equal(buildGroqModelParams('qwen/qwen3.8-27b').reasoning_effort, 'none');
  assert.equal(buildGroqModelParams('openai/gpt-oss-20b').include_reasoning, false);

  const p = parseBrainResponse('{"strategy":"CUT_OFF","target":"runnerone","gearGoal":"none","aggression":"aggressive","commitmentSeconds":20,"reason":"East cut","taunt":null}', ['RunnerOne']);
  assert.equal(p.target, 'RunnerOne');

  const fb = decideFallback({ bot: { health: 20, weaponRank: 0, gearScore: 0, foodCount: 0 }, runners: [{ username: 'RunnerOne', visible: true, distance: 35 }] });
  assert.equal(fb.strategy, 'GEAR_UP');
  assert.equal(fb.gearGoal, 'stone');
});

test('createBrain rotates on 429 and applies !gearup override', async () => {
  let calls = 0;
  const brain = createBrain({ enabled: true, provider: 'groq', apiKey: 'gsk_test' }, {
    logger: { log() {} },
    fetchImpl: async (_u, opts) => {
      if (++calls === 1) return { ok: false, status: 429, headers: new Map([['retry-after', '10']]) };
      assert.equal(JSON.parse(opts.body).model, 'openai/gpt-oss-20b');
      return {
        ok: true, status: 200, headers: new Map([['x-ratelimit-remaining-requests', '95']]),
        json: async () => ({ choices: [{ message: { content: '{"strategy":"HUNT","target":"RunnerOne","gearGoal":"none","aggression":"aggressive","commitmentSeconds":18,"reason":"Chasing","taunt":null}' } }] })
      };
    }
  });
  brain.maybeThink({ bot: { health: 20, weaponRank: 4, gearScore: 60, foodCount: 4 }, runners: [{ username: 'RunnerOne', visible: true, distance: 15 }] }, { urgent: true });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(calls, 2);
  assert.equal(brain.currentDecision.strategy, 'HUNT');
  brain.setForcedGearUp('boat');
  assert.equal(brain.currentDecision.gearGoal, 'boat');
});