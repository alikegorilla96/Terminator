import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createChatReporter,
  getGearStatus,
  parseHostAndPort,
  sanitizeChatText
} from '../src/utils.js';
import {
  buildGroqModelParams,
  createBrain,
  decideFallback,
  parseBrainResponse,
  resolveProviderConfig
} from '../src/brain.js';

test('parseHostAndPort splits host:port cleanly', () => {
  assert.deepEqual(parseHostAndPort('myserver.aternos.me:41234', null), {
    host: 'myserver.aternos.me',
    port: 41234
  });
  assert.deepEqual(parseHostAndPort('play.example.com', 25565), {
    host: 'play.example.com',
    port: 25565
  });
});

test('sanitizeChatText strips section symbols, newlines, and caps length', () => {
  const out = sanitizeChatText('§cHello\nworld\t§a123', 20);
  assert.equal(out, 'Hello world 123');
});

test('createChatReporter enforces Paper-safe rate limit and dedup', () => {
  const sent = [];
  const fakeBot = { chat: (m) => sent.push(m) };
  const reporter = createChatReporter(fakeBot, { enabled: true, verbose: true, minIntervalMs: 2200 });
  reporter.send('STATUS', 'Tracking RunnerOne (25m)', { priority: 2 });
  reporter.send('STATUS', 'Tracking RunnerOne (28m)', { priority: 2 }); // duplicate pattern
  assert.equal(sent.length, 1);
  reporter.destroy();
});

test('getGearStatus calculates deterministic gearScore and offhand shield', () => {
  const fakeBot = {
    inventory: {
      items: () => [
        { name: 'iron_sword', count: 1 },
        { name: 'stone_pickaxe', count: 1 },
        { name: 'oak_boat', count: 1 },
        { name: 'water_bucket', count: 1 },
        { name: 'cooked_beef', count: 6 }
      ],
      slots: { 45: { name: 'shield', count: 1 } }
    },
    entity: {
      equipment: [{ name: 'iron_chestplate' }]
    }
  };
  const g = getGearStatus(fakeBot);
  assert.equal(g.tier, 'iron');
  assert.equal(g.hasShield, true);
  assert.equal(g.hasBoat, true);
  assert.equal(g.hasWater, true);
  assert.equal(g.isWellGeared, true);
  assert.ok(g.gearScore >= 55);
});

test('Groq 2026 model pool & reasoning params resolve properly', () => {
  const cfg = resolveProviderConfig({
    enabled: true,
    provider: 'groq',
    apiKey: 'gsk_test_key'
  }, {});
  assert.equal(cfg.ready, true);
  assert.equal(cfg.model, 'qwen/qwen3.8-27b');
  assert.deepEqual(cfg.models, ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b']);

  assert.equal(buildGroqModelParams('qwen/qwen3.8-27b').reasoning_effort, 'none');
  const ossParams = buildGroqModelParams('openai/gpt-oss-20b');
  assert.equal(ossParams.reasoning_effort, 'low');
  assert.equal(ossParams.include_reasoning, false);
  assert.equal('reasoning_format' in ossParams, false);
});

test('parseBrainResponse validates schema and normalizes target case', () => {
  const parsed = parseBrainResponse(
    JSON.stringify({
      strategy: 'CUT_OFF',
      target: 'runnerone',
      gearGoal: 'none',
      aggression: 'aggressive',
      commitmentSeconds: 20,
      reason: 'Intercepting eastbound runner.',
      taunt: null
    }),
    ['RunnerOne', 'RunnerTwo']
  );
  assert.equal(parsed.strategy, 'CUT_OFF');
  assert.equal(parsed.target, 'RunnerOne');
  assert.equal(parsed.commitmentSeconds, 20);
});

test('decideFallback enforces starter gear gate and close-range combat priority', () => {
  const starter = decideFallback({
    bot: { health: 20, weaponRank: 0, gearScore: 0, foodCount: 0, rawIron: 0, ironIngots: 0 },
    runners: [{ username: 'RunnerOne', visible: true, distance: 35, hasShield: false }]
  });
  assert.equal(starter.strategy, 'GEAR_UP');
  assert.equal(starter.gearGoal, 'stone');

  const closeFight = decideFallback({
    bot: { health: 18, weaponRank: 4, gearScore: 65, foodCount: 5, rawIron: 0, ironIngots: 0 },
    runners: [{ username: 'RunnerOne', visible: true, distance: 8, hasShield: false }]
  });
  assert.equal(closeFight.strategy, 'FOCUS_TARGET');
  assert.equal(closeFight.target, 'RunnerOne');
});

test('createBrain rotates models on 429 and supports !gearup override', async () => {
  let calls = 0;
  const mockFetch = async (_url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    if (calls === 1) {
      return { ok: false, status: 429, headers: new Map([['retry-after', '15']]) };
    }
    assert.equal(body.model, 'openai/gpt-oss-20b');
    return {
      ok: true,
      status: 200,
      headers: new Map([['x-ratelimit-remaining-requests', '95'], ['x-ratelimit-remaining-tokens', '7500']]),
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              strategy: 'HUNT',
              target: 'RunnerOne',
              gearGoal: 'none',
              aggression: 'aggressive',
              commitmentSeconds: 18,
              reason: 'Chasing RunnerOne directly.',
              taunt: null
            })
          }
        }]
      })
    };
  };

  const brain = createBrain(
    { enabled: true, provider: 'groq', apiKey: 'gsk_test_key' },
    { logger: { log() {} }, fetchImpl: mockFetch }
  );

  brain.maybeThink({
    bot: { health: 20, weaponRank: 4, gearScore: 60, foodCount: 4 },
    runners: [{ username: 'RunnerOne', visible: true, distance: 15 }]
  }, { urgent: true });

  await new Promise(r => setTimeout(r, 80));
  assert.equal(calls, 2);
  assert.equal(brain.currentDecision.strategy, 'HUNT');
  assert.match(brain.currentDecision.source, /openai\/gpt-oss-20b/);

  brain.setForcedGearUp('boat');
  assert.equal(brain.currentDecision.strategy, 'GEAR_UP');
  assert.equal(brain.currentDecision.gearGoal, 'boat');
});