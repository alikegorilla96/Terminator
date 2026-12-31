/**
 * Strategic LLM Brain for Manhunt Terminator (v4 — 2026 Groq Free-Tier Native).
 *
 * Verified active Groq Free-Tier models (post Aug-2026 llama-3.x shutdown):
 *   1. qwen/qwen3.8-27b      (10 RPM, 100 RPD, 8K TPM, strict json_schema, reasoning_effort: "none")
 *   2. openai/gpt-oss-20b    (10 RPM, 100 RPD, 8K TPM, strict json_schema, ~1000 tok/s, reasoning_effort: "low", include_reasoning: false)
 *   3. openai/gpt-oss-120b   (10 RPM, 100 RPD, 8K TPM, strict json_schema, smartest macro brain)
 *
 * Rotating across all 3 models gives 300 RPD combined, strict constrained JSON
 * decoding (0 parse errors), header-aware rate limiting, commitmentSeconds
 * hysteresis (no flip-flopping), and instant heuristic fallback when offline.
 */

export const VALID_STRATEGIES = new Set([
  'HUNT',
  'FOCUS_TARGET',
  'CUT_OFF',
  'GEAR_UP',
  'SEARCH_AREA',
  'AMBUSH_PORTAL',
  'RETREAT_AND_REGROUP'
]);

export const VALID_GEAR_GOALS = new Set([
  'none',
  'stone',
  'iron',
  'shield',
  'boat',
  'food',
  'blocks'
]);

export const VALID_AGGRESSION = new Set([
  'aggressive',
  'balanced',
  'cautious'
]);

const DECISION_JSON_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'manhunt_decision',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        strategy: {
          type: 'string',
          enum: [...VALID_STRATEGIES]
        },
        target: { type: ['string', 'null'] },
        gearGoal: {
          type: 'string',
          enum: [...VALID_GEAR_GOALS]
        },
        aggression: {
          type: 'string',
          enum: [...VALID_AGGRESSION]
        },
        commitmentSeconds: { type: 'integer' },
        reason: { type: 'string' },
        taunt: { type: ['string', 'null'] }
      },
      required: [
        'strategy',
        'target',
        'gearGoal',
        'aggression',
        'commitmentSeconds',
        'reason',
        'taunt'
      ],
      additionalProperties: false
    }
  }
};

const PROVIDER_DEFAULTS = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'qwen/qwen3.8-27b',
    fallbackModels: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
    envKey: 'GROQ_API_KEY',
    supportsStrictSchema: true
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-2.5-flash-lite',
    fallbackModels: [],
    envKey: 'GEMINI_API_KEY',
    supportsStrictSchema: false
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'meta-llama/llama-3.2-3b-instruct:free',
    fallbackModels: [],
    envKey: 'OPENROUTER_API_KEY',
    supportsStrictSchema: false
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'llama3.2:3b',
    fallbackModels: [],
    envKey: null,
    supportsStrictSchema: false
  }
};

export function resolveProviderConfig(llmConfig = {}, env = process.env) {
  const provider = String(llmConfig.provider || 'groq').toLowerCase();
  const preset = PROVIDER_DEFAULTS[provider] || {};
  const baseUrl = (llmConfig.baseUrl || preset.baseUrl || '').trim();
  const model = (env?.GROQ_MODEL_PRIMARY || llmConfig.model || preset.model || 'qwen/qwen3.8-27b').trim();

  const rawFallbacks = Array.isArray(llmConfig.fallbackModels)
    ? llmConfig.fallbackModels
    : (llmConfig.fallbackModel ? [llmConfig.fallbackModel] : (preset.fallbackModels || []));
  const models = [model, ...rawFallbacks.filter(m => m && m !== model)];

  const apiKey = (
    llmConfig.apiKey ||
    (preset.envKey ? env?.[preset.envKey] : '') ||
    env?.LLM_API_KEY ||
    ''
  ).trim();

  const needsKey = provider !== 'ollama' && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(baseUrl);
  const ready = Boolean(llmConfig.enabled && baseUrl && (!needsKey || apiKey));

  return {
    provider,
    baseUrl,
    model,
    models,
    apiKey,
    needsKey,
    supportsStrictSchema: Boolean(preset.supportsStrictSchema),
    ready
  };
}

export function buildGroqModelParams(modelName) {
  // Exact per-model reasoning controls per Groq 2026 docs (mutually exclusive flags!)
  if (/^openai\/gpt-oss/i.test(modelName)) {
    return {
      reasoning_effort: 'low',
      include_reasoning: false,
      max_completion_tokens: 340
    };
  }
  if (/^qwen\/qwen3/i.test(modelName)) {
    return {
      reasoning_effort: 'none',
      max_completion_tokens: 200
    };
  }
  return { max_completion_tokens: 220 };
}

export function parseBrainResponse(rawText, runnerNames = []) {
  if (!rawText || typeof rawText !== 'string') return null;

  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;

  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }

  let strategy = parsed.strategy === 'HUNT_NEAREST' ? 'HUNT' : parsed.strategy;
  if (!VALID_STRATEGIES.has(strategy)) return null;

  const gearGoal = VALID_GEAR_GOALS.has(parsed.gearGoal) ? parsed.gearGoal : 'none';
  const aggression = VALID_AGGRESSION.has(parsed.aggression) ? parsed.aggression : 'balanced';
  const rawCommit = Number(parsed.commitmentSeconds);
  const commitmentSeconds = Number.isFinite(rawCommit)
    ? Math.max(8, Math.min(45, Math.round(rawCommit)))
    : 18;

  let target = typeof parsed.target === 'string' && parsed.target.trim() ? parsed.target.trim() : null;
  if (target && runnerNames.length > 0) {
    const matched = runnerNames.find(n => n.toLowerCase() === target.toLowerCase());
    target = matched || null;
  }

  const reason = typeof parsed.reason === 'string'
    ? parsed.reason.replace(/[\r\n§]+/g, ' ').trim().slice(0, 110)
    : 'Tactical update';

  let taunt = typeof parsed.taunt === 'string' ? parsed.taunt.trim() : null;
  if (!taunt || taunt.toLowerCase() === 'null' || taunt.toLowerCase() === 'none') {
    taunt = null;
  } else {
    taunt = taunt.replace(/[\r\n§]+/g, ' ').trim().slice(0, 75);
  }

  return { strategy, target, gearGoal, aggression, commitmentSeconds, reason, taunt };
}

/**
 * Deterministic tactical fallback (<1ms) when LLM is disabled, cooling down, or unreachable.
 */
export function decideFallback(snapshot) {
  const { bot: b, runners = [] } = snapshot;
  const visible = runners.filter(r => r.visible).sort((a, c) => a.distance - c.distance);
  const tracked = runners.filter(r => !r.visible && (r.lastPortal || r.lastKnownSecAgo !== null))
    .sort((a, c) => (a.lastKnownSecAgo ?? 9999) - (c.lastKnownSecAgo ?? 9999));

  const nearestDist = visible[0]?.distance ?? Infinity;

  if (b.health <= 8 && b.foodCount > 0 && nearestDist < 18) {
    return {
      strategy: 'RETREAT_AND_REGROUP',
      target: visible[0]?.username || null,
      gearGoal: 'food',
      aggression: 'cautious',
      commitmentSeconds: 10,
      reason: 'Low HP near runners; kiting to heal.',
      taunt: null
    };
  }

  // Starter kit gate: never chase 2 runners bare-handed unless right in our face
  if (b.weaponRank < 3 && nearestDist > 10) {
    return {
      strategy: 'GEAR_UP',
      target: visible[0]?.username || tracked[0]?.username || null,
      gearGoal: 'stone',
      aggression: 'balanced',
      commitmentSeconds: 22,
      reason: 'Finishing starter stone tools & weapon before pushing.',
      taunt: null
    };
  }

  // Smelt/craft or upgrade gear when carrying raw iron or under-geared while runners are far
  const hasIronToProcess = (b.rawIron || 0) >= 3 || (b.ironIngots || 0) >= 2;
  if ((hasIronToProcess || (b.gearScore ?? 0) < 55) && nearestDist > 26) {
    const goal = !b.hasShield && (b.ironIngots || 0) >= 1 ? 'shield'
      : !b.hasBoat && b.inWater ? 'boat'
      : b.foodCount < 2 ? 'food'
      : 'iron';
    return {
      strategy: 'GEAR_UP',
      target: visible[0]?.username || tracked[0]?.username || null,
      gearGoal: goal,
      aggression: 'balanced',
      commitmentSeconds: 25,
      reason: hasIronToProcess ? 'Smelting & crafting iron gear.' : 'Runners far; upgrading iron/shield/boat.',
      taunt: null
    };
  }

  if (visible.length > 0) {
    let chosen = visible[0];
    if (visible.length >= 2) {
      const [r1, r2] = visible;
      if (r2.distance - r1.distance < 6 && r1.hasShield && !r2.hasShield) {
        chosen = r2;
      }
    }
    const useCutoff = chosen.distance >= 10 && chosen.distance <= 36 && Boolean(chosen.heading);
    return {
      strategy: useCutoff ? 'CUT_OFF' : 'FOCUS_TARGET',
      target: chosen.username,
      gearGoal: 'none',
      aggression: b.health >= 14 ? 'aggressive' : 'balanced',
      commitmentSeconds: 16,
      reason: useCutoff
        ? `Cutting off ${chosen.username} heading ${chosen.heading} (${Math.round(chosen.distance)}m).`
        : `Focusing ${chosen.username} at ${Math.round(chosen.distance)}m.`,
      taunt: null
    };
  }

  const portalRunner = tracked.find(r => r.lastPortal);
  if (portalRunner) {
    return {
      strategy: 'AMBUSH_PORTAL',
      target: portalRunner.username,
      gearGoal: 'none',
      aggression: 'aggressive',
      commitmentSeconds: 20,
      reason: `${portalRunner.username} entered portal; following.`,
      taunt: null
    };
  }

  return {
    strategy: 'SEARCH_AREA',
    target: tracked[0]?.username || null,
    gearGoal: !b.hasBoat ? 'boat' : 'none',
    aggression: 'aggressive',
    commitmentSeconds: 20,
    reason: tracked[0]
      ? `Tracking ${tracked[0].username}'s trail (${tracked[0].heading || 'last seen'}).`
      : 'Sweeping frontier for runners & clues.',
    taunt: null
  };
}

// Strictly immutable system prompt so Groq prompt caching absorbs ~100% of system tokens (0 TPM cost)
const SYSTEM_PROMPT = `You are the tactical macro-brain of a Minecraft Manhunt Terminator bot hunting 2 human runners.
Input: compact JSON snapshot (bot hp/food/gearScore/boat/water, 2 runners' distances/headings/shields, recent sound/block clues, and last 3 memory outcomes).
Output ONLY a valid JSON object matching the strict schema:
- strategy: HUNT | FOCUS_TARGET | CUT_OFF | GEAR_UP | SEARCH_AREA | AMBUSH_PORTAL | RETREAT_AND_REGROUP
- target: runner username or null
- gearGoal: none | stone | iron | shield | boat | food | blocks
- aggression: aggressive | balanced | cautious
- commitmentSeconds: integer 10-40 (how long to stick with this plan before re-planning)
- reason: short <=12 word tactical explanation
- taunt: optional playful <=8 word trash-talk on big moments, or null most of the time

Tactical Principles:
1. Gear balance: Never chase 2 runners bare-handed (weaponRank < 3 -> GEAR_UP stone if nearest runner > 10m). If gearScore < 55 or rawIron >= 3 and runners are > 26m or hidden, GEAR_UP (iron/shield/boat/food). Once geared or when a runner is < 16m, HUNT or CUT_OFF!
2. 2v1 isolation: Pick FOCUS_TARGET on the closer, unshielded, or split-off runner. If HP <= 8 with food while runners are close, pick RETREAT_AND_REGROUP.
3. Intercepting: Use CUT_OFF when a runner is 10-36m away and moving in a heading so we cut ahead of them.
4. Portals & Clues: Use AMBUSH_PORTAL if a runner entered a portal; use SEARCH_AREA to follow trails/sounds/clues when hidden.
5. Stability: Respect activePlan unless a major change occurred; check mem so you never repeat failed loops.`;

export function createBrain(llmConfig = {}, { logger = console, onDecision = null, fetchImpl = globalThis.fetch } = {}) {
  const providerCfg = resolveProviderConfig(llmConfig);
  const baselineIntervalMs = Math.max(8000, Number(llmConfig.decisionIntervalMs) || 22000);
  const urgentCooldownMs = Math.max(4000, Number(llmConfig.urgentCooldownMs) || 8000);
  const timeoutMs = Math.max(1500, Number(llmConfig.timeoutMs) || 3500);
  const enableTaunts = llmConfig.enableTaunts !== false;

  // Per-model rate-limit & circuit-breaker state
  const modelState = new Map();
  for (const m of providerCfg.models) {
    modelState.set(m, { cooldownUntil: 0, remReq: 100, remTok: 8000, lastLatencyMs: 0 });
  }

  let lastDecision = {
    strategy: 'GEAR_UP',
    target: null,
    gearGoal: 'stone',
    aggression: 'balanced',
    commitmentSeconds: 15,
    reason: 'Initial starter gear-up.',
    taunt: null,
    source: 'fallback',
    latencyMs: 0,
    updatedAt: 0
  };
  let lockUntil = 0;
  let lastCallAt = 0;
  let lastTauntAt = 0;
  let inFlight = false;
  let forcedTarget = null;
  let forcedStrategy = null;
  let forcedGearGoal = null;
  const recentMemory = []; // capped at 3 concise outcomes

  function recordMemory(note) {
    if (!note) return;
    recentMemory.push({ at: Date.now(), note: String(note).slice(0, 80) });
    if (recentMemory.length > 3) recentMemory.shift();
  }

  if (llmConfig.enabled && !providerCfg.ready) {
    logger.log(`[brain] LLM enabled (${providerCfg.provider}) but missing API key; using heuristic fallback.`);
  } else if (providerCfg.ready) {
    logger.log(`[brain] Groq brain ready: pool=[${providerCfg.models.join(', ')}]`);
  }

  function pickAvailableModel(preferSmart = false) {
    const now = Date.now();
    const candidates = [...providerCfg.models];
    if (preferSmart && candidates.includes('openai/gpt-oss-120b')) {
      candidates.sort((a, b) => (a === 'openai/gpt-oss-120b' ? -1 : b === 'openai/gpt-oss-120b' ? 1 : 0));
    }
    for (const m of candidates) {
      const st = modelState.get(m);
      if (!st) continue;
      if (now < st.cooldownUntil) continue;
      if (st.remReq <= 2 || st.remTok < 900) continue;
      return m;
    }
    return null;
  }

  function updateHeaders(modelName, headers) {
    const st = modelState.get(modelName);
    if (!st || !headers?.get) return;
    const remReq = Number(headers.get('x-ratelimit-remaining-requests'));
    const remTok = Number(headers.get('x-ratelimit-remaining-tokens'));
    if (Number.isFinite(remReq) && remReq >= 0) st.remReq = remReq;
    if (Number.isFinite(remTok) && remTok >= 0) st.remTok = remTok;
  }

  async function requestModel(modelName, payloadSnapshot) {
    const headers = { 'Content-Type': 'application/json' };
    if (providerCfg.apiKey) {
      headers.Authorization = `Bearer ${providerCfg.apiKey}`;
    }
    if (providerCfg.provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://github.com/minecraft-manhunt-terminator';
      headers['X-Title'] = 'Minecraft Manhunt Terminator';
    }

    const modelParams = providerCfg.provider === 'groq'
      ? buildGroqModelParams(modelName)
      : { max_tokens: 200 };

    const body = {
      model: modelName,
      temperature: 0.25,
      ...modelParams,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(payloadSnapshot) }
      ]
    };

    if (providerCfg.supportsStrictSchema) {
      body.response_format = DECISION_JSON_SCHEMA;
    }

    const started = Date.now();
    const controller = new AbortController();
    const modelTimeout = /120b/i.test(modelName) ? Math.max(timeoutMs, 4200) : timeoutMs;
    const timer = setTimeout(() => controller.abort(), modelTimeout);
    try {
      const res = await fetchImpl(providerCfg.baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      updateHeaders(modelName, res.headers);
      if (!res.ok) {
        const retryAfter = Number(res.headers?.get?.('retry-after')) || 12;
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        err.retryAfter = retryAfter;
        throw err;
      }
      const data = await res.json();
      const latencyMs = Date.now() - started;
      const st = modelState.get(modelName);
      if (st) st.lastLatencyMs = latencyMs;
      const text = data?.choices?.[0]?.message?.content || '';
      const runnerNames = (payloadSnapshot.runners || []).map(r => r.username);
      const parsed = parseBrainResponse(text, runnerNames);
      if (!parsed) throw new Error('Unparseable JSON');
      return { parsed, modelUsed: modelName, latencyMs };
    } finally {
      clearTimeout(timer);
    }
  }

  async function callPool(snapshot, preferSmart) {
    const now = Date.now();
    const enriched = {
      ...snapshot,
      activePlan: lastDecision.strategy,
      lockLeftSec: Math.max(0, Math.round((lockUntil - now) / 1000)),
      mem: recentMemory.map(m => `t-${Math.round((now - m.at) / 1000)}s:${m.note}`)
    };

    const tried = new Set();
    for (let attempt = 0; attempt < 2; attempt++) {
      const model = pickAvailableModel(preferSmart && attempt === 0);
      if (!model || tried.has(model)) break;
      tried.add(model);
      try {
        return await requestModel(model, enriched);
      } catch (err) {
        const st = modelState.get(model);
        if (st) {
          const coolMs = err.status === 429
            ? (err.retryAfter * 1000) + 300
            : (err.status === 404 || err.status === 400 ? 300000 : 25000);
          st.cooldownUntil = Date.now() + coolMs;
        }
        logger.log(`[brain] ${model} failed (${err.message}); rotating...`);
      }
    }
    throw new Error('All LLM models cooling or unavailable');
  }

  function applyOverrides(decision) {
    let out = { ...decision };
    if (forcedStrategy) {
      out.strategy = forcedStrategy;
      if (forcedGearGoal) out.gearGoal = forcedGearGoal;
      out.reason = `Owner command: ${forcedStrategy}${forcedGearGoal ? ` (${forcedGearGoal})` : ''}`;
    }
    if (forcedTarget) {
      if (out.strategy !== 'RETREAT_AND_REGROUP' && out.strategy !== 'GEAR_UP') {
        out.strategy = 'FOCUS_TARGET';
      }
      out.target = forcedTarget;
      out.reason = `Owner target lock: ${forcedTarget}`;
    }
    return out;
  }

  function maybeThink(snapshot, { urgent = false, preferSmart = false, onTaunt = null } = {}) {
    const now = Date.now();
    if (snapshot.event) {
      recordMemory(snapshot.event);
    }

    if (!providerCfg.ready) {
      if (urgent || now >= lockUntil) {
        const prevStrat = lastDecision.strategy;
        const fb = applyOverrides(decideFallback(snapshot));
        lastDecision = { ...fb, source: 'fallback', latencyMs: 0, updatedAt: now };
        lockUntil = now + Math.min(12000, fb.commitmentSeconds * 1000);
        if (prevStrat !== lastDecision.strategy && onDecision) {
          onDecision(lastDecision);
        }
      }
      return lastDecision;
    }

    if (inFlight) return lastDecision;
    // Hysteresis lock: non-urgent calls wait for lockUntil AND baselineIntervalMs
    if (urgent) {
      if (now - lastCallAt < urgentCooldownMs) return lastDecision;
    } else {
      if (now < lockUntil || now - lastCallAt < baselineIntervalMs) return lastDecision;
    }

    inFlight = true;
    lastCallAt = now;

    callPool(snapshot, preferSmart)
      .then(({ parsed, modelUsed, latencyMs }) => {
        const next = applyOverrides(parsed);
        const prevStrat = lastDecision.strategy;
        lastDecision = { ...next, source: `groq:${modelUsed}`, latencyMs, updatedAt: Date.now() };
        lockUntil = Date.now() + next.commitmentSeconds * 1000;
        recordMemory(`${next.strategy}(${next.target || 'any'})->${next.gearGoal}`);

        if (onDecision && (prevStrat !== next.strategy || urgent)) {
          onDecision(lastDecision);
        } else {
          logger.log(
            `[brain:${modelUsed} ${latencyMs}ms] ${next.strategy} (${next.aggression}, ${next.commitmentSeconds}s) -> ${next.target || 'auto'} | ${next.reason}`
          );
        }

        if (enableTaunts && next.taunt && onTaunt && Date.now() - lastTauntAt > 45000) {
          lastTauntAt = Date.now();
          onTaunt(next.taunt);
        }
      })
      .catch(() => {
        const fb = applyOverrides(decideFallback(snapshot));
        lastDecision = { ...fb, source: 'fallback', latencyMs: 0, updatedAt: Date.now() };
        lockUntil = Date.now() + 10000;
      })
      .finally(() => {
        inFlight = false;
      });

    return lastDecision;
  }

  function setForcedTarget(username) {
    forcedTarget = username || null;
    forcedStrategy = null;
    forcedGearGoal = null;
    if (forcedTarget) {
      lastDecision = applyOverrides(lastDecision);
      lockUntil = Date.now() + 25000;
      recordMemory(`Locked ${forcedTarget}`);
    }
  }

  function setForcedGearUp(goal = 'iron') {
    forcedStrategy = 'GEAR_UP';
    forcedGearGoal = VALID_GEAR_GOALS.has(goal) ? goal : 'iron';
    lastDecision = applyOverrides(lastDecision);
    lockUntil = Date.now() + 30000;
    recordMemory(`Forced GEAR_UP:${forcedGearGoal}`);
  }

  function clearOverrides() {
    forcedTarget = null;
    forcedStrategy = null;
    forcedGearGoal = null;
    lockUntil = 0;
  }

  function getSummary() {
    const lockLeft = Math.max(0, Math.round((lockUntil - Date.now()) / 1000));
    const activeModel = providerCfg.models.find(m => lastDecision.source.includes(m)) || providerCfg.model;
    const st = modelState.get(activeModel);
    const quota = st && providerCfg.ready ? ` | rem:${st.remReq}RPD` : '';
    return `${lastDecision.source} (${lastDecision.latencyMs || 0}ms${quota}) | ${lastDecision.strategy} (${lastDecision.aggression}, lock:${lockLeft}s) -> ${lastDecision.target || 'auto'} | ${lastDecision.reason}`;
  }

  return {
    maybeThink,
    setForcedTarget,
    setForcedGearUp,
    clearOverrides,
    recordMemory,
    getSummary,
    get currentDecision() { return lastDecision; },
    get isLlmReady() { return providerCfg.ready; }
  };
}