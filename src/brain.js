export const VALID_STRATEGIES = new Set(['HUNT', 'FOCUS_TARGET', 'CUT_OFF', 'GEAR_UP', 'SEARCH_AREA', 'AMBUSH_PORTAL', 'RETREAT_AND_REGROUP']);
export const VALID_GEAR_GOALS = new Set(['none', 'stone', 'iron', 'shield', 'boat', 'food', 'blocks']);
export const VALID_AGGRESSION = new Set(['aggressive', 'balanced', 'cautious']);

const DECISION_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'manhunt_decision',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        strategy: { type: 'string', enum: [...VALID_STRATEGIES] },
        target: { type: ['string', 'null'] },
        gearGoal: { type: 'string', enum: [...VALID_GEAR_GOALS] },
        aggression: { type: 'string', enum: [...VALID_AGGRESSION] },
        commitmentSeconds: { type: 'integer' },
        reason: { type: 'string' },
        taunt: { type: ['string', 'null'] }
      },
      required: ['strategy', 'target', 'gearGoal', 'aggression', 'commitmentSeconds', 'reason', 'taunt'],
      additionalProperties: false
    }
  }
};

const PROVIDERS = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1/chat/completions', model: 'qwen/qwen3.8-27b', fallbackModels: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'], envKey: 'GROQ_API_KEY', strict: true },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemini-2.5-flash-lite', fallbackModels: [], envKey: 'GEMINI_API_KEY', strict: false },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1/chat/completions', model: 'meta-llama/llama-3.2-3b-instruct:free', fallbackModels: [], envKey: 'OPENROUTER_API_KEY', strict: false },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1/chat/completions', model: 'llama3.2:3b', fallbackModels: [], envKey: null, strict: false }
};

const SYSTEM_PROMPT = `You are the tactical macro-brain of a Minecraft Manhunt Terminator hunting 2 human runners.
Output ONLY JSON matching the schema.
Rules:
1. If weaponRank < 3 and nearest runner > 10m -> GEAR_UP (stone). If gearScore < 55 or rawIron >= 3 and runners > 26m/hidden -> GEAR_UP (iron/shield/boat/food). Otherwise HUNT/CUT_OFF.
2. Pick FOCUS_TARGET on the closer, unshielded, or isolated runner. If hp <= 8 with food near runners -> RETREAT_AND_REGROUP.
3. Use CUT_OFF when runner is 10-36m away with a heading; AMBUSH_PORTAL if runner entered portal; SEARCH_AREA when hidden.
4. Respect activePlan unless situation changed; check mem to avoid repeating failed loops. Keep reason <=12 words, taunt <=8 words or null.`;

export function resolveProviderConfig(llm = {}, env = process.env) {
  const provider = String(llm.provider || 'groq').toLowerCase();
  const p = PROVIDERS[provider] || {};
  const baseUrl = (llm.baseUrl || p.baseUrl || '').trim();
  const model = (env?.GROQ_MODEL_PRIMARY || llm.model || p.model || 'qwen/qwen3.8-27b').trim();
  const fb = Array.isArray(llm.fallbackModels) ? llm.fallbackModels : (p.fallbackModels || []);
  const models = [model, ...fb.filter(m => m && m !== model)];
  const apiKey = (llm.apiKey || (p.envKey ? env?.[p.envKey] : '') || env?.LLM_API_KEY || '').trim();
  const needsKey = provider !== 'ollama' && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(baseUrl);
  return { provider, baseUrl, model, models, apiKey, supportsStrictSchema: Boolean(p.strict), ready: Boolean(llm.enabled && baseUrl && (!needsKey || apiKey)) };
}

export function buildGroqModelParams(modelName) {
  if (/^openai\/gpt-oss/i.test(modelName)) return { reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 340 };
  if (/^qwen\/qwen3/i.test(modelName)) return { reasoning_effort: 'none', max_completion_tokens: 200 };
  return { max_completion_tokens: 220 };
}

export function parseBrainResponse(rawText, runnerNames = []) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = (rawText.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || rawText).trim();
  const a = cleaned.indexOf('{'), b = cleaned.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  let d;
  try { d = JSON.parse(cleaned.slice(a, b + 1)); } catch { return null; }
  const strategy = d.strategy === 'HUNT_NEAREST' ? 'HUNT' : d.strategy;
  if (!VALID_STRATEGIES.has(strategy)) return null;
  let target = typeof d.target === 'string' && d.target.trim() ? d.target.trim() : null;
  if (target && runnerNames.length) target = runnerNames.find(n => n.toLowerCase() === target.toLowerCase()) || null;
  const rawTaunt = typeof d.taunt === 'string' ? d.taunt.replace(/[\r\n§]+/g, ' ').trim().slice(0, 75) : null;
  return {
    strategy,
    target,
    gearGoal: VALID_GEAR_GOALS.has(d.gearGoal) ? d.gearGoal : 'none',
    aggression: VALID_AGGRESSION.has(d.aggression) ? d.aggression : 'balanced',
    commitmentSeconds: Number.isFinite(Number(d.commitmentSeconds)) ? Math.max(8, Math.min(45, Math.round(Number(d.commitmentSeconds)))) : 18,
    reason: typeof d.reason === 'string' ? d.reason.replace(/[\r\n§]+/g, ' ').trim().slice(0, 110) : 'Tactical update',
    taunt: !rawTaunt || /^(null|none)$/i.test(rawTaunt) ? null : rawTaunt
  };
}

export function decideFallback({ bot: b, runners = [] }) {
  const vis = runners.filter(r => r.visible).sort((x, y) => x.distance - y.distance);
  const trk = runners.filter(r => !r.visible && (r.lastPortal || r.lastKnownSecAgo !== null)).sort((x, y) => (x.lastKnownSecAgo ?? 9999) - (y.lastKnownSecAgo ?? 9999));
  const dist = vis[0]?.distance ?? Infinity;

  if (b.health <= 8 && b.foodCount > 0 && dist < 18) {
    return { strategy: 'RETREAT_AND_REGROUP', target: vis[0]?.username || null, gearGoal: 'food', aggression: 'cautious', commitmentSeconds: 10, reason: 'Low HP; kiting to heal.', taunt: null };
  }
  if (b.weaponRank < 3 && dist > 10) {
    return { strategy: 'GEAR_UP', target: vis[0]?.username || trk[0]?.username || null, gearGoal: 'stone', aggression: 'balanced', commitmentSeconds: 22, reason: 'Getting starter stone gear.', taunt: null };
  }
  if (((b.rawIron || 0) >= 3 || (b.ironIngots || 0) >= 2 || (b.gearScore ?? 0) < 55) && dist > 26) {
    const gearGoal = !b.hasShield && (b.ironIngots || 0) >= 1 ? 'shield' : !b.hasBoat && b.inWater ? 'boat' : b.foodCount < 2 ? 'food' : 'iron';
    return { strategy: 'GEAR_UP', target: vis[0]?.username || trk[0]?.username || null, gearGoal, aggression: 'balanced', commitmentSeconds: 24, reason: 'Runners far; upgrading gear.', taunt: null };
  }
  if (vis.length) {
    let c = vis[0];
    if (vis.length >= 2 && vis[1].distance - vis[0].distance < 6 && vis[0].hasShield && !vis[1].hasShield) c = vis[1];
    const cut = c.distance >= 10 && c.distance <= 36 && Boolean(c.heading);
    return { strategy: cut ? 'CUT_OFF' : 'FOCUS_TARGET', target: c.username, gearGoal: 'none', aggression: b.health >= 14 ? 'aggressive' : 'balanced', commitmentSeconds: 16, reason: `${cut ? 'Cutting off' : 'Focusing'} ${c.username} (${Math.round(c.distance)}m).`, taunt: null };
  }
  const portal = trk.find(r => r.lastPortal);
  if (portal) return { strategy: 'AMBUSH_PORTAL', target: portal.username, gearGoal: 'none', aggression: 'aggressive', commitmentSeconds: 20, reason: `Following ${portal.username} through portal.`, taunt: null };
  return { strategy: 'SEARCH_AREA', target: trk[0]?.username || null, gearGoal: !b.hasBoat ? 'boat' : 'none', aggression: 'aggressive', commitmentSeconds: 20, reason: trk[0] ? `Tracking ${trk[0].username}'s trail.` : 'Sweeping frontier.', taunt: null };
}

export function createBrain(llm = {}, { logger = console, onDecision = null, fetchImpl = globalThis.fetch } = {}) {
  const cfg = resolveProviderConfig(llm);
  const baseMs = Math.max(8000, Number(llm.decisionIntervalMs) || 22000);
  const urgentMs = Math.max(4000, Number(llm.urgentCooldownMs) || 8000);
  const timeoutMs = Math.max(1500, Number(llm.timeoutMs) || 3500);
  const state = new Map(cfg.models.map(m => [m, { coolUntil: 0, remReq: 100, remTok: 8000 }]));

  let decision = { strategy: 'GEAR_UP', target: null, gearGoal: 'stone', aggression: 'balanced', commitmentSeconds: 15, reason: 'Initial gear-up.', taunt: null, source: 'fallback', latencyMs: 0, updatedAt: 0 };
  let lockUntil = 0, lastCallAt = 0, lastTauntAt = 0, inFlight = false, lastError = '';
  let forcedTarget = null, forcedStrategy = null, forcedGoal = null;
  const mem = [];

  const recordMemory = (note) => { if (note) { mem.push({ at: Date.now(), note: String(note).slice(0, 80) }); if (mem.length > 3) mem.shift(); } };
  if (cfg.ready) logger.log(`[brain] Groq pool ready: ${cfg.models.join(', ')}`);

  const applyOverrides = (d) => {
    const out = { ...d };
    if (forcedStrategy) { out.strategy = forcedStrategy; if (forcedGoal) out.gearGoal = forcedGoal; out.reason = `Owner: ${forcedStrategy}`; }
    if (forcedTarget) { if (out.strategy !== 'RETREAT_AND_REGROUP' && out.strategy !== 'GEAR_UP') out.strategy = 'FOCUS_TARGET'; out.target = forcedTarget; out.reason = `Locked ${forcedTarget}`; }
    return out;
  };

  async function callPool(snapshot, preferSmart) {
    const now = Date.now();
    const payload = { ...snapshot, activePlan: decision.strategy, lockLeftSec: Math.max(0, Math.round((lockUntil - now) / 1000)), mem: mem.map(m => `t-${Math.round((now - m.at) / 1000)}s:${m.note}`) };
    const candidates = [...cfg.models];
    if (preferSmart && candidates.includes('openai/gpt-oss-120b')) candidates.sort((a, b) => (a === 'openai/gpt-oss-120b' ? -1 : b === 'openai/gpt-oss-120b' ? 1 : 0));

    for (const model of candidates) {
      const st = state.get(model);
      if (!st || now < st.coolUntil || st.remReq <= 2 || st.remTok < 900) continue;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), /120b/i.test(model) ? Math.max(timeoutMs, 4200) : timeoutMs);
      const started = Date.now();
      try {
        const headers = { 'Content-Type': 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) };
        const body = {
          model, temperature: 0.25,
          ...(cfg.provider === 'groq' ? buildGroqModelParams(model) : { max_tokens: 200 }),
          ...(cfg.supportsStrictSchema ? { response_format: DECISION_SCHEMA } : {}),
          messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: JSON.stringify(payload) }]
        };
        const res = await fetchImpl(cfg.baseUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
        const remR = Number(res.headers?.get?.('x-ratelimit-remaining-requests'));
        const remT = Number(res.headers?.get?.('x-ratelimit-remaining-tokens'));
        if (Number.isFinite(remR) && remR >= 0) st.remReq = remR;
        if (Number.isFinite(remT) && remT >= 0) st.remTok = remT;
        if (!res.ok) {
          lastError = `${model} HTTP ${res.status}`;
          const retry = Number(res.headers?.get?.('retry-after')) || 12;
          st.coolUntil = Date.now() + (res.status === 429 ? retry * 1000 + 300 : res.status === 404 ? 300000 : 25000);
          continue;
        }
        const data = await res.json();
        const parsed = parseBrainResponse(data?.choices?.[0]?.message?.content || '', (snapshot.runners || []).map(r => r.username));
        if (parsed) { lastError = ''; return { parsed, modelUsed: model, latencyMs: Date.now() - started }; }
        lastError = `${model} bad JSON`;
      } catch (err) {
        lastError = `${model} ${err?.name === 'AbortError' ? 'timeout' : (err?.message || 'error')}`;
        st.coolUntil = Date.now() + 20000;
      } finally { clearTimeout(t); }
    }
    throw new Error(lastError || 'pool unavailable');
  }

  function maybeThink(snapshot, { urgent = false, preferSmart = false, onTaunt = null } = {}) {
    const now = Date.now();
    if (snapshot.event) recordMemory(snapshot.event);
    if (!cfg.ready) {
      if (urgent || now >= lockUntil) {
        const prev = decision.strategy;
        const fb = applyOverrides(decideFallback(snapshot));
        decision = { ...fb, source: 'fallback', latencyMs: 0, updatedAt: now };
        lockUntil = now + Math.min(12000, fb.commitmentSeconds * 1000);
        if (prev !== decision.strategy && onDecision) onDecision(decision);
      }
      return decision;
    }
    if (inFlight || (urgent ? now - lastCallAt < urgentMs : (now < lockUntil || now - lastCallAt < baseMs))) return decision;
    inFlight = true;
    lastCallAt = now;
    callPool(snapshot, preferSmart)
      .then(({ parsed, modelUsed, latencyMs }) => {
        const prev = decision.strategy;
        const next = applyOverrides(parsed);
        decision = { ...next, source: `groq:${modelUsed}`, latencyMs, updatedAt: Date.now() };
        lockUntil = Date.now() + next.commitmentSeconds * 1000;
        recordMemory(`${next.strategy}->${next.target || next.gearGoal}`);
        if (onDecision && (prev !== next.strategy || urgent)) onDecision(decision);
        if (llm.enableTaunts !== false && next.taunt && onTaunt && Date.now() - lastTauntAt > 45000) {
          lastTauntAt = Date.now();
          onTaunt(next.taunt);
        }
      })
      .catch(() => {
        decision = { ...applyOverrides(decideFallback(snapshot)), source: 'fallback', latencyMs: 0, updatedAt: Date.now() };
        lockUntil = Date.now() + 10000;
      })
      .finally(() => { inFlight = false; });
    return decision;
  }

  async function testNow(snapshot) {
    if (!cfg.ready) return { ok: false, message: 'Groq OFF (set llm.enabled:true & llm.apiKey in config.json)' };
    try {
      const { parsed, modelUsed, latencyMs } = await callPool(snapshot, false);
      const next = applyOverrides(parsed);
      decision = { ...next, source: `groq:${modelUsed}`, latencyMs, updatedAt: Date.now() };
      lockUntil = Date.now() + next.commitmentSeconds * 1000;
      return { ok: true, message: `Groq OK (${modelUsed}, ${latencyMs}ms) | ${next.strategy} -> ${next.target || 'auto'} | ${next.reason}` };
    } catch (err) {
      return { ok: false, message: `Groq failed: ${err?.message || lastError || 'unavailable'}` };
    }
  }

  return {
    maybeThink,
    testNow,
    recordMemory,
    setForcedTarget(u) { forcedTarget = u || null; forcedStrategy = null; forcedGoal = null; decision = applyOverrides(decision); lockUntil = Date.now() + 25000; },
    setForcedGearUp(g = 'iron') { forcedStrategy = 'GEAR_UP'; forcedGoal = VALID_GEAR_GOALS.has(g) ? g : 'iron'; decision = applyOverrides(decision); lockUntil = Date.now() + 30000; },
    clearOverrides() { forcedTarget = null; forcedStrategy = null; forcedGoal = null; lockUntil = 0; },
    getSummary() {
      const m = cfg.models.find(x => decision.source.includes(x)) || cfg.model;
      const st = state.get(m);
      const tag = cfg.ready ? (decision.source.startsWith('groq:') ? `${decision.source} ${decision.latencyMs}ms` : `Groq READY (${cfg.model})`) : 'Groq OFF';
      const errTxt = lastError ? ` | err:${lastError}` : '';
      return `${tag}${st && cfg.ready ? ` rem:${st.remReq}` : ''}${errTxt} | ${decision.strategy} -> ${decision.target || 'auto'} | ${decision.reason}`;
    },
    get currentDecision() { return decision; },
    get isLlmReady() { return cfg.ready; }
  };
}