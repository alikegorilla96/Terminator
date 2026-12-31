/**
 * Strategic LLM Brain for Manhunt Terminator (v2.1 — Groq-optimized).
 *
 * Runs asynchronously in the background for high-level tactical decisions
 * (2-runner target isolation, intercept/cut-off, gear-up vs. rush, portal
 * ambush, retreat/regroup, aggression tuning, and short in-character taunts).
 * Never blocks real-time combat, MLG clutches, swimming, or sprint-jumping.
 *
 * Features:
 *   - Native JSON mode (response_format: json_object) for reliable parsing
 *   - Short-term tactical memory (last 6 decisions & events) so the bot adapts
 *   - Automatic model fallback (e.g. llama-3.3-70b-versatile -> llama-3.1-8b-instant on 429)
 *   - Zero extra npm dependencies (uses Node built-in fetch)
 *   - Built-in deterministic tactical fallback if offline or unconfigured
 */

export const VALID_STRATEGIES = new Set([
  'HUNT_NEAREST',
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
  'food',
  'blocks'
]);

export const VALID_AGGRESSION = new Set([
  'aggressive',
  'balanced',
  'cautious'
]);

const PROVIDER_DEFAULTS = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile',
    fallbackModel: 'llama-3.1-8b-instant',
    envKey: 'GROQ_API_KEY',
    supportsJsonMode: true
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-2.5-flash-lite',
    fallbackModel: null,
    envKey: 'GEMINI_API_KEY',
    supportsJsonMode: true
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'meta-llama/llama-3.2-3b-instruct:free',
    fallbackModel: null,
    envKey: 'OPENROUTER_API_KEY',
    supportsJsonMode: false
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'llama3.2:3b',
    fallbackModel: null,
    envKey: null,
    supportsJsonMode: false
  }
};

export function resolveProviderConfig(llmConfig = {}, env = process.env) {
  const provider = String(llmConfig.provider || 'groq').toLowerCase();
  const preset = PROVIDER_DEFAULTS[provider] || {};
  const baseUrl = (llmConfig.baseUrl || preset.baseUrl || '').trim();
  const model = (llmConfig.model || preset.model || 'llama-3.3-70b-versatile').trim();
  const fallbackModel = (
    llmConfig.fallbackModel !== undefined ? llmConfig.fallbackModel : preset.fallbackModel
  ) || null;
  const apiKey = (
    llmConfig.apiKey ||
    (preset.envKey ? env?.[preset.envKey] : '') ||
    env?.LLM_API_KEY ||
    ''
  ).trim();
  const supportsJsonMode = Boolean(preset.supportsJsonMode);

  const needsKey = provider !== 'ollama' && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(baseUrl);
  const ready = Boolean(llmConfig.enabled && baseUrl && (!needsKey || apiKey));

  return { provider, baseUrl, model, fallbackModel, apiKey, needsKey, supportsJsonMode, ready };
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

  const strategy = VALID_STRATEGIES.has(parsed.strategy) ? parsed.strategy : null;
  if (!strategy) return null;

  const gearGoal = VALID_GEAR_GOALS.has(parsed.gearGoal) ? parsed.gearGoal : 'none';
  const aggression = VALID_AGGRESSION.has(parsed.aggression) ? parsed.aggression : 'balanced';

  let target = typeof parsed.target === 'string' && parsed.target.trim() ? parsed.target.trim() : null;
  if (target && runnerNames.length > 0) {
    const matched = runnerNames.find(n => n.toLowerCase() === target.toLowerCase());
    target = matched || null;
  }

  const reason = typeof parsed.reason === 'string'
    ? parsed.reason.trim().slice(0, 140)
    : 'Tactical update';

  let taunt = typeof parsed.taunt === 'string' ? parsed.taunt.trim() : null;
  if (!taunt || taunt.toLowerCase() === 'null' || taunt.toLowerCase() === 'none') {
    taunt = null;
  } else {
    taunt = taunt.replace(/[\r\n]+/g, ' ').slice(0, 80);
  }

  return { strategy, target, gearGoal, aggression, reason, taunt };
}

/**
 * Deterministic tactical fallback when LLM is disabled, unconfigured, or unreachable.
 */
export function decideFallback(snapshot) {
  const { bot: b, runners = [] } = snapshot;
  const visible = runners.filter(r => r.visible).sort((a, c) => a.distance - c.distance);
  const tracked = runners.filter(r => !r.visible && (r.lastPortal || r.lastKnownSecAgo !== null))
    .sort((a, c) => (a.lastKnownSecAgo ?? 9999) - (c.lastKnownSecAgo ?? 9999));

  if (b.health <= 7 && b.foodCount > 0 && visible.length > 0 && visible[0].distance < 18) {
    return {
      strategy: 'RETREAT_AND_REGROUP',
      target: visible[0].username,
      gearGoal: 'food',
      aggression: 'cautious',
      reason: 'Low HP near runners; retreating to eat and recover.',
      taunt: null
    };
  }

  if (visible.length > 0) {
    if (b.weaponRank === 0 && visible[0].distance > 28 && b.secondsSinceStart < 120) {
      return {
        strategy: 'GEAR_UP',
        target: visible[0].username,
        gearGoal: 'stone',
        aggression: 'balanced',
        reason: 'Unarmed with distance to spare; crafting quick starter weapon.',
        taunt: null
      };
    }

    let chosen = visible[0];
    if (visible.length >= 2) {
      const [r1, r2] = visible;
      if (r2.distance - r1.distance < 6 && r1.hasShield && !r2.hasShield) {
        chosen = r2;
      }
    }

    // Cut off fleeing runner if they are mid-range and moving
    const useCutoff = chosen.distance >= 10 && chosen.distance <= 35 && Boolean(chosen.heading);
    return {
      strategy: useCutoff ? 'CUT_OFF' : 'FOCUS_TARGET',
      target: chosen.username,
      gearGoal: 'none',
      aggression: b.health >= 14 ? 'aggressive' : 'balanced',
      reason: useCutoff
        ? `Cutting off ${chosen.username} fleeing ${chosen.heading} at ${Math.round(chosen.distance)}m.`
        : `Locking onto ${chosen.username} at ${Math.round(chosen.distance)}m.`,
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
      reason: `${portalRunner.username} used a portal; pushing through.`,
      taunt: null
    };
  }

  if (b.weaponRank < 3 && b.secondsSinceStart < 90) {
    return {
      strategy: 'GEAR_UP',
      target: tracked[0]?.username || null,
      gearGoal: 'stone',
      aggression: 'balanced',
      reason: 'No runner in sight; grabbing stone tools before sweeping area.',
      taunt: null
    };
  }

  return {
    strategy: 'SEARCH_AREA',
    target: tracked[0]?.username || null,
    gearGoal: b.weaponRank < 4 ? 'iron' : 'none',
    aggression: 'aggressive',
    reason: tracked[0]
      ? `Pursuing ${tracked[0].username}'s last known trail (${tracked[0].heading || 'unknown dir'}).`
      : 'Sweeping area to locate runners.',
    taunt: null
  };
}

const SYSTEM_PROMPT = `You are the tactical AI brain of a Minecraft Manhunt Terminator bot hunting 2 human runners.
Analyze the live game snapshot + recent tactical history and output ONLY a valid JSON object:
{
  "strategy": "HUNT_NEAREST" | "FOCUS_TARGET" | "CUT_OFF" | "GEAR_UP" | "SEARCH_AREA" | "AMBUSH_PORTAL" | "RETREAT_AND_REGROUP",
  "target": "&lt;runner username or null&gt;",
  "gearGoal": "none" | "stone" | "iron" | "food" | "blocks",
  "aggression": "aggressive" | "balanced" | "cautious",
  "reason": "<max 15 words tactical reason>",
  "taunt": "<optional short playful trash-talk under 10 words, or null>"
}
Tactical Rules:
1. NEVER stay in GEAR_UP forever: if a runner is within 24m, or you already have stone/iron gear, HUNT, CUT_OFF, or SEARCH.
2. Against 2 runners, isolate the weaker, unshielded, or split-off runner using FOCUS_TARGET. If both gang up on you and your HP <= 10, pick cautious aggression or RETREAT_AND_REGROUP.
3. Use CUT_OFF when a runner is 10-35m away and actively fleeing in a heading direction so you intercept ahead of them instead of trailing behind.
4. Use AMBUSH_PORTAL whenever a runner entered a portal.
5. If health <= 7 and you have food while runners are nearby, pick RETREAT_AND_REGROUP.
6. Check recentMemory so you adapt and don't repeat stalled plans.
7. Keep taunt null most of the time; only drop a funny short line on big moments (headstart ending, spotting a runner, portal ambush, close fight).`;

export function createBrain(llmConfig = {}, { logger = console, fetchImpl = globalThis.fetch } = {}) {
  const providerCfg = resolveProviderConfig(llmConfig);
  const intervalMs = Math.max(3000, Number(llmConfig.decisionIntervalMs) || 8000);
  const timeoutMs = Math.max(1000, Number(llmConfig.timeoutMs) || 4000);
  const enableTaunts = llmConfig.enableTaunts !== false;

  let lastDecision = {
    strategy: 'HUNT_NEAREST',
    target: null,
    gearGoal: 'none',
    aggression: 'balanced',
    reason: 'Initial hunt directive.',
    taunt: null,
    source: 'fallback',
    updatedAt: 0
  };
  let lastCallAt = 0;
  let lastTauntAt = 0;
  let inFlight = false;
  let forcedTarget = null;
  let consecutiveFailures = 0;
  let useFallbackModelUntil = 0;
  const recentMemory = []; // ring buffer of up to 6 tactical notes

  function recordMemory(note) {
    if (!note) return;
    recentMemory.push({ at: Date.now(), note: String(note).slice(0, 120) });
    if (recentMemory.length > 6) recentMemory.shift();
  }

  if (llmConfig.enabled && !providerCfg.ready) {
    logger.log(
      `[brain] LLM enabled (${providerCfg.provider}) but missing API key/URL; using built-in tactical fallback.`
    );
  } else if (providerCfg.ready) {
    logger.log(
      `[brain] LLM strategic brain active: ${providerCfg.provider} (${providerCfg.model}` +
      (providerCfg.fallbackModel ? `, fallback=${providerCfg.fallbackModel}` : '') + ')'
    );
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

    const body = {
      model: modelName,
      temperature: 0.25,
      max_tokens: 160,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(payloadSnapshot) }
      ]
    };
    if (providerCfg.supportsJsonMode) {
      body.response_format = { type: 'json_object' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(providerCfg.baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      const runnerNames = (payloadSnapshot.runners || []).map(r => r.username);
      return parseBrainResponse(text, runnerNames);
    } finally {
      clearTimeout(timer);
    }
  }

  async function callLlm(snapshot) {
    const now = Date.now();
    const enriched = {
      ...snapshot,
      recentMemory: recentMemory.map(m => `${Math.round((now - m.at) / 1000)}s ago: ${m.note}`)
    };

    const primaryModel = (providerCfg.fallbackModel && now < useFallbackModelUntil)
      ? providerCfg.fallbackModel
      : providerCfg.model;

    try {
      const parsed = await requestModel(primaryModel, enriched);
      if (parsed) return { parsed, modelUsed: primaryModel };
      throw new Error('Unparseable LLM JSON');
    } catch (err) {
      // On rate limit (429) or transient failure, fail over to the fast fallback model (e.g. llama-3.1-8b-instant)
      if (providerCfg.fallbackModel && primaryModel !== providerCfg.fallbackModel) {
        if (err.status === 429) {
          useFallbackModelUntil = Date.now() + 60000;
        }
        const parsed = await requestModel(providerCfg.fallbackModel, enriched);
        if (parsed) return { parsed, modelUsed: providerCfg.fallbackModel };
      }
      throw err;
    }
  }

  function applyForcedTarget(decision) {
    if (!forcedTarget) return decision;
    return {
      ...decision,
      strategy: decision.strategy === 'RETREAT_AND_REGROUP' ? decision.strategy : 'FOCUS_TARGET',
      target: forcedTarget,
      reason: `Owner override: focusing ${forcedTarget}.`
    };
  }

  function maybeThink(snapshot, { urgent = false, onTaunt = null } = {}) {
    const now = Date.now();
    if (snapshot.event) {
      recordMemory(`Event: ${snapshot.event}`);
    }

    if (!providerCfg.ready) {
      if (urgent || now - lastDecision.updatedAt >= 2000) {
        const fb = applyForcedTarget(decideFallback(snapshot));
        lastDecision = { ...fb, source: 'fallback', updatedAt: now };
      }
      return lastDecision;
    }

    const effectiveInterval = consecutiveFailures >= 3 ? intervalMs * 3 : intervalMs;
    const minUrgentGap = 2500;
    if (inFlight) return lastDecision;
    if (urgent ? (now - lastCallAt < minUrgentGap) : (now - lastCallAt < effectiveInterval)) {
      return lastDecision;
    }

    inFlight = true;
    lastCallAt = now;

    callLlm(snapshot)
      .then(({ parsed, modelUsed }) => {
        consecutiveFailures = 0;
        const next = applyForcedTarget(parsed);
        lastDecision = { ...next, source: `llm:${modelUsed}`, updatedAt: Date.now() };
        recordMemory(`${next.strategy}(${next.target || 'any'}) - ${next.reason}`);
        logger.log(
          `[brain:${modelUsed}] ${lastDecision.strategy} (${lastDecision.aggression}) target=${lastDecision.target || 'any'} | ${lastDecision.reason}`
        );

        if (enableTaunts && next.taunt && onTaunt && Date.now() - lastTauntAt > 30000) {
          lastTauntAt = Date.now();
          onTaunt(next.taunt);
        }
      })
      .catch(err => {
        consecutiveFailures += 1;
        const fb = applyForcedTarget(decideFallback(snapshot));
        lastDecision = { ...fb, source: 'fallback', updatedAt: Date.now() };
        if (consecutiveFailures <= 2) {
          logger.log(`[brain] LLM unavailable (${err.message}); using fallback -> ${fb.strategy}`);
        }
      })
      .finally(() => {
        inFlight = false;
      });

    return lastDecision;
  }

  function setForcedTarget(username) {
    forcedTarget = username || null;
    if (forcedTarget) {
      lastDecision = applyForcedTarget(lastDecision);
      recordMemory(`Owner locked target: ${forcedTarget}`);
    }
  }

  function getSummary() {
    const ageSec = lastDecision.updatedAt ? Math.round((Date.now() - lastDecision.updatedAt) / 1000) : 0;
    return `[${lastDecision.source}] ${lastDecision.strategy} (${lastDecision.aggression || 'balanced'}) | target=${lastDecision.target || 'auto'} | ${lastDecision.reason} (${ageSec}s ago)`;
  }

  return {
    maybeThink,
    setForcedTarget,
    recordMemory,
    getSummary,
    get currentDecision() { return lastDecision; },
    get isLlmReady() { return providerCfg.ready; }
  };
}
