/**
 * Strategic LLM Brain for Manhunt Terminator.
 *
 * Runs asynchronously in the background for high-level tactical decisions
 * (target prioritization between 2 runners, gear-up vs. rush, portal ambush,
 * retreat/regroup, and short in-character taunts). Never blocks real-time
 * combat, MLG clutches, swimming, or sprint-jumping.
 *
 * Supports free/small OpenAI-compatible endpoints out of the box:
 *   - groq       (free tier, ultra-fast: llama-3.1-8b-instant)
 *   - gemini     (free tier: gemini-2.5-flash-lite via OpenAI-compat endpoint)
 *   - openrouter (free tier: meta-llama/llama-3.2-3b-instruct:free)
 *   - ollama     (100% free & local, no key needed: llama3.2:3b / qwen2.5:3b)
 *   - custom     (any OpenAI-compatible /v1/chat/completions baseUrl)
 */

export const VALID_STRATEGIES = new Set([
  'HUNT_NEAREST',
  'FOCUS_TARGET',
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

const PROVIDER_DEFAULTS = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.1-8b-instant',
    envKey: 'GROQ_API_KEY'
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-2.5-flash-lite',
    envKey: 'GEMINI_API_KEY'
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'meta-llama/llama-3.2-3b-instruct:free',
    envKey: 'OPENROUTER_API_KEY'
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'llama3.2:3b',
    envKey: null
  }
};

export function resolveProviderConfig(llmConfig = {}, env = process.env) {
  const provider = String(llmConfig.provider || 'groq').toLowerCase();
  const preset = PROVIDER_DEFAULTS[provider] || {};
  const baseUrl = (llmConfig.baseUrl || preset.baseUrl || '').trim();
  const model = (llmConfig.model || preset.model || 'llama-3.1-8b-instant').trim();
  const apiKey = (
    llmConfig.apiKey ||
    (preset.envKey ? env?.[preset.envKey] : '') ||
    env?.LLM_API_KEY ||
    ''
  ).trim();

  const needsKey = provider !== 'ollama' && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(baseUrl);
  const ready = Boolean(llmConfig.enabled && baseUrl && (!needsKey || apiKey));

  return { provider, baseUrl, model, apiKey, needsKey, ready };
}

export function parseBrainResponse(rawText, runnerNames = []) {
  if (!rawText || typeof rawText !== 'string') return null;

  // Strip optional markdown code fences or leading/trailing prose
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

  return { strategy, target, gearGoal, reason, taunt };
}

/**
 * Deterministic tactical fallback when LLM is disabled, unconfigured, or unreachable.
 */
export function decideFallback(snapshot) {
  const { bot: b, runners = [] } = snapshot;
  const visible = runners.filter(r => r.visible).sort((a, c) => a.distance - c.distance);
  const tracked = runners.filter(r => !r.visible && (r.lastPortal || r.lastKnownSecAgo !== null))
    .sort((a, c) => (a.lastKnownSecAgo ?? 9999) - (c.lastKnownSecAgo ?? 9999));

  // Low HP with food in inventory -> retreat & heal
  if (b.health <= 7 && b.foodCount > 0 && visible.length > 0 && visible[0].distance < 18) {
    return {
      strategy: 'RETREAT_AND_REGROUP',
      target: visible[0].username,
      gearGoal: 'food',
      reason: 'Low HP near runners; retreating to eat and recover.',
      taunt: null
    };
  }

  // Visible runners: pick the best target
  if (visible.length > 0) {
    // If completely unarmed and runners are far (>28m), grab quick stone gear first
    if (b.weaponRank === 0 && visible[0].distance > 28 && b.secondsSinceStart < 120) {
      return {
        strategy: 'GEAR_UP',
        target: visible[0].username,
        gearGoal: 'stone',
        reason: 'Unarmed with distance to spare; crafting quick starter weapon.',
        taunt: null
      };
    }

    // If 2 runners are visible, focus the closer one (or the one with no shield if similar distance)
    let chosen = visible[0];
    if (visible.length >= 2) {
      const [r1, r2] = visible;
      if (r2.distance - r1.distance < 6 && r1.hasShield && !r2.hasShield) {
        chosen = r2;
      }
    }

    return {
      strategy: 'FOCUS_TARGET',
      target: chosen.username,
      gearGoal: 'none',
      reason: `Locking onto ${chosen.username} at ${Math.round(chosen.distance)}m.`,
      taunt: null
    };
  }

  // Portal sighting
  const portalRunner = tracked.find(r => r.lastPortal);
  if (portalRunner) {
    return {
      strategy: 'AMBUSH_PORTAL',
      target: portalRunner.username,
      gearGoal: 'none',
      reason: `${portalRunner.username} used a portal; pushing through.`,
      taunt: null
    };
  }

  // No runner visible: if we have zero weapon, briefly gear up, otherwise actively search!
  if (b.weaponRank < 3 && b.secondsSinceStart < 90) {
    return {
      strategy: 'GEAR_UP',
      target: tracked[0]?.username || null,
      gearGoal: 'stone',
      reason: 'No runner in sight; grabbing stone tools before sweeping area.',
      taunt: null
    };
  }

  return {
    strategy: 'SEARCH_AREA',
    target: tracked[0]?.username || null,
    gearGoal: b.weaponRank < 4 ? 'iron' : 'none',
    reason: tracked[0]
      ? `Pursuing ${tracked[0].username}'s last known trail (${tracked[0].heading || 'unknown dir'}).`
      : 'Sweeping area to locate runners.',
    taunt: null
  };
}

const SYSTEM_PROMPT = `You are the tactical brain of a Minecraft Manhunt Terminator bot hunting 2 human runners.
Choose the highest-value macro strategy based on the live game snapshot.
Reply with ONLY valid JSON (no markdown, no explanation outside JSON) matching this schema:
{
  "strategy": "HUNT_NEAREST" | "FOCUS_TARGET" | "GEAR_UP" | "SEARCH_AREA" | "AMBUSH_PORTAL" | "RETREAT_AND_REGROUP",
  "target": "&lt;runner username or null&gt;",
  "gearGoal": "none" | "stone" | "iron" | "food" | "blocks",
  "reason": "<max 15 words tactical reason>",
  "taunt": "<optional short playful trash-talk under 10 words, or null>"
}
Rules:
- Never stay in GEAR_UP forever: if runners are nearby (<22m) or you already have stone/iron gear, HUNT or SEARCH.
- Against 2 runners, isolate the closer, unshielded, or split-off runner using FOCUS_TARGET.
- If health <= 7 and you have food while runners are close, pick RETREAT_AND_REGROUP.
- If no runner is visible and you have at least a stone weapon, prefer SEARCH_AREA over GEAR_UP.
- Keep taunt null most of the time (only include on big moments).`;

export function createBrain(llmConfig = {}, { logger = console, fetchImpl = globalThis.fetch } = {}) {
  const providerCfg = resolveProviderConfig(llmConfig);
  const intervalMs = Math.max(3000, Number(llmConfig.decisionIntervalMs) || 10000);
  const timeoutMs = Math.max(1000, Number(llmConfig.timeoutMs) || 3500);
  const enableTaunts = llmConfig.enableTaunts !== false;

  let lastDecision = {
    strategy: 'HUNT_NEAREST',
    target: null,
    gearGoal: 'none',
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

  if (llmConfig.enabled && !providerCfg.ready) {
    logger.log(
      `[brain] LLM enabled (${providerCfg.provider}) but missing API key/URL; using built-in tactical fallback.`
    );
  } else if (providerCfg.ready) {
    logger.log(`[brain] LLM strategic brain active: ${providerCfg.provider} (${providerCfg.model})`);
  }

  async function callLlm(snapshot) {
    const headers = { 'Content-Type': 'application/json' };
    if (providerCfg.apiKey) {
      headers.Authorization = `Bearer ${providerCfg.apiKey}`;
    }
    if (providerCfg.provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://github.com/minecraft-manhunt-terminator';
      headers['X-Title'] = 'Minecraft Manhunt Terminator';
    }

    const body = {
      model: providerCfg.model,
      temperature: 0.25,
      max_tokens: 140,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(snapshot) }
      ]
    };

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
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      const runnerNames = (snapshot.runners || []).map(r => r.username);
      return parseBrainResponse(text, runnerNames);
    } finally {
      clearTimeout(timer);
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

  /**
   * Non-blocking tactical refresh. Always returns immediately; updates
   * `currentDecision` in the background when LLM responds (or synchronously
   * via heuristic fallback when LLM is off).
   */
  function maybeThink(snapshot, { urgent = false, onTaunt = null } = {}) {
    const now = Date.now();

    // Always keep fallback fresh if LLM isn't enabled/ready
    if (!providerCfg.ready) {
      if (urgent || now - lastDecision.updatedAt >= 2000) {
        const fb = applyForcedTarget(decideFallback(snapshot));
        lastDecision = { ...fb, source: 'fallback', updatedAt: now };
      }
      return lastDecision;
    }

    // Back off slightly if free tier rate-limits or fails
    const effectiveInterval = consecutiveFailures >= 3 ? intervalMs * 3 : intervalMs;
    const minUrgentGap = 3000;
    if (inFlight) return lastDecision;
    if (urgent ? (now - lastCallAt < minUrgentGap) : (now - lastCallAt < effectiveInterval)) {
      return lastDecision;
    }

    inFlight = true;
    lastCallAt = now;

    callLlm(snapshot)
      .then(parsed => {
        if (!parsed) {
          throw new Error('Unparseable LLM JSON');
        }
        consecutiveFailures = 0;
        const next = applyForcedTarget(parsed);
        lastDecision = { ...next, source: `llm:${providerCfg.model}`, updatedAt: Date.now() };
        logger.log(`[brain] ${lastDecision.strategy} target=${lastDecision.target || 'any'} | ${lastDecision.reason}`);

        if (enableTaunts && next.taunt && onTaunt && Date.now() - lastTauntAt > 35000) {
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
    }
  }

  function getSummary() {
    const ageSec = lastDecision.updatedAt ? Math.round((Date.now() - lastDecision.updatedAt) / 1000) : 0;
    return `[${lastDecision.source}] ${lastDecision.strategy} | target=${lastDecision.target || 'auto'} | ${lastDecision.reason} (${ageSec}s ago)`;
  }

  return {
    maybeThink,
    setForcedTarget,
    getSummary,
    get currentDecision() { return lastDecision; },
    get isLlmReady() { return providerCfg.ready; }
  };
}
