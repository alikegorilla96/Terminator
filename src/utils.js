import fs from 'node:fs';
import { Vec3 } from 'vec3';

export const UP = new Vec3(0, 1, 0);

export const LOG_TO_PLANKS = {
  oak_log: 'oak_planks', spruce_log: 'spruce_planks', birch_log: 'birch_planks',
  jungle_log: 'jungle_planks', acacia_log: 'acacia_planks', dark_oak_log: 'dark_oak_planks',
  mangrove_log: 'mangrove_planks', cherry_log: 'cherry_planks', pale_oak_log: 'pale_oak_planks',
  crimson_stem: 'crimson_planks', warped_stem: 'warped_planks', bamboo_block: 'bamboo_planks'
};

export const PLANK_TO_BOAT = {
  oak_planks: 'oak_boat', spruce_planks: 'spruce_boat', birch_planks: 'birch_boat',
  jungle_planks: 'jungle_boat', acacia_planks: 'acacia_boat', dark_oak_planks: 'dark_oak_boat',
  mangrove_planks: 'mangrove_boat', cherry_planks: 'cherry_boat', pale_oak_planks: 'pale_oak_boat',
  bamboo_planks: 'bamboo_raft'
};

export const WOOD_SPECIES = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak'];
export const LOG_NAMES = new Set(Object.keys(LOG_TO_PLANKS));
export const PLANK_NAMES = new Set(Object.values(LOG_TO_PLANKS));
export const BOAT_NAMES = new Set(Object.values(PLANK_TO_BOAT));
export const MATERIAL_RANK = { netherite: 6, diamond: 5, iron: 4, stone: 3, golden: 2, gold: 2, wooden: 1, wood: 1, leather: 1 };

export const FOOD_REGEX = /cooked_beef|steak|cooked_porkchop|cooked_mutton|cooked_chicken|cooked_rabbit|cooked_cod|cooked_salmon|bread|golden_apple|golden_carrot|baked_potato|apple|carrot|potato|sweet_berries|melon_slice|beef|porkchop|mutton|chicken|rabbit|cod|salmon/;
export const COOKED_FOOD_REGEX = /cooked_beef|steak|cooked_porkchop|cooked_mutton|cooked_chicken|cooked_rabbit|cooked_cod|cooked_salmon|bread|golden_apple|golden_carrot|baked_potato/;
export const RAW_MEAT_REGEX = /^(beef|porkchop|mutton|chicken|rabbit|cod|salmon)$/;
export const SCAFFOLD_NAMES = new Set(['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'andesite', 'diorite', 'granite', ...PLANK_NAMES]);
export const FUEL_PRIORITY = ['coal', 'charcoal', ...PLANK_NAMES, ...LOG_NAMES, 'stick'];
export const HAZARD_BLOCKS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'campfire', 'soul_campfire', 'cactus', 'sweet_berry_bush', 'powder_snow']);
export const LIQUID_BLOCKS = new Set(['water', 'flowing_water', 'lava', 'flowing_lava']);

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const itemScore = (name = '') => MATERIAL_RANK[name.match(/netherite|diamond|iron|stone|golden|gold|wooden|wood|leather/)?.[0]] || 0;
export const isBoatItemName = (name = '') => BOAT_NAMES.has(name) || /_boat$|_raft$/.test(name);
export const isHazardBlock = (b) => Boolean(b && HAZARD_BLOCKS.has(b.name));
export const isLiquidBlock = (b) => Boolean(b && LIQUID_BLOCKS.has(b.name));
export const posKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

export function findOnlinePlayer(bot, name) {
  const players = bot?.players || {};
  if (players[name]) return players[name];
  const want = String(name || '').toLowerCase();
  for (const [k, p] of Object.entries(players)) {
    if (k.toLowerCase() === want) return p;
  }
  return null;
}

export function stopPathfinder(bot) {
  if (!bot?.pathfinder) return;
  try { bot.pathfinder.setGoal(null); } catch {}
  try { bot.pathfinder.stop?.(); } catch {}
}

export function recordBotBlockEdit(bot, pos) {
  if (!bot || !pos) return;
  if (!bot._recentEdits) bot._recentEdits = new Map();
  bot._recentEdits.set(posKey(pos), Date.now());
}

export function isRecentBotEdit(bot, pos, windowMs = 4500) {
  const t = bot?._recentEdits?.get(posKey(pos));
  if (!t) return false;
  if (Date.now() - t > windowMs) { bot._recentEdits.delete(posKey(pos)); return false; }
  return true;
}

export function safeClearControl(bot, control) {
  if (!bot?.setControlState || !bot.entity) return;
  if (control === 'jump' && bot.entity.isInWater && (bot.oxygenLevel ?? 20) <= 8) return;
  try { bot.setControlState(control, false); } catch {}
}

export function sanitizeChatText(text, maxLen = 230) {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/§[0-9a-fk-or]/gi, '').replace(/§/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function parseKickReason(reason) {
  if (!reason) return 'unknown reason';
  if (typeof reason === 'string') {
    try { return parseKickReason(JSON.parse(reason)); } catch { return sanitizeChatText(reason, 180); }
  }
  if (typeof reason === 'object') {
    const parts = [];
    if (typeof reason.text === 'string' && reason.text) parts.push(reason.text);
    if (typeof reason.translate === 'string' && reason.translate) parts.push(reason.translate);
    if (reason.value?.text?.value) parts.push(reason.value.text.value);
    if (reason.value?.translate?.value) parts.push(reason.value.translate.value);
    if (Array.isArray(reason.extra)) parts.push(...reason.extra.map(parseKickReason));
    if (Array.isArray(reason.with)) parts.push(...reason.with.map(parseKickReason));
    const joined = sanitizeChatText(parts.filter(Boolean).join(' '), 180);
    return joined || sanitizeChatText(JSON.stringify(reason), 180);
  }
  return String(reason);
}

export function createChatReporter(bot, { enabled = true, verbose = true, minIntervalMs = 2200, maxPer10s = 3, maxPer60s = 18 } = {}) {
  let chatEnabled = Boolean(enabled);
  let verboseMode = Boolean(verbose);
  const queue = [];
  const history = [];
  const recent = new Map();
  let lastSendAt = 0;
  let timer = null;

  const norm = (s) => s.toLowerCase().replace(/-?\d+(\.\d+)?/g, '#').replace(/[^a-z# ]/g, '').trim();

  function canSend(now) {
    if (now - lastSendAt < minIntervalMs) return false;
    while (history.length && now - history[0] > 60000) history.shift();
    if (history.length >= maxPer60s) return false;
    return history.filter(t => now - t <= 10000).length < maxPer10s;
  }

  function flush() {
    if (!chatEnabled || !bot?.chat || !queue.length) return;
    const now = Date.now();
    if (!canSend(now)) {
      if (!timer) {
        timer = setTimeout(() => { timer = null; flush(); }, Math.max(250, minIntervalMs - (now - lastSendAt) + 50));
        timer.unref?.();
      }
      return;
    }
    queue.sort((a, b) => a.priority - b.priority || a.at - b.at);
    const item = queue.shift();
    lastSendAt = now;
    history.push(now);
    if (item.dedup) recent.set(norm(item.text), now);
    console.log(item.text);
    try { bot.chat(item.text); } catch {}
    if (queue.length && !timer) {
      timer = setTimeout(() => { timer = null; flush(); }, minIntervalMs + 50);
      timer.unref?.();
    }
  }

  function send(tag, msg, { priority = 2, chat = true, dedup = priority > 0 } = {}) {
    const clean = sanitizeChatText(msg, 210);
    if (!clean) return;
    const text = sanitizeChatText(tag ? `[${tag}] ${clean}` : clean, 230);

    if (!chat || !chatEnabled || !bot?.chat || (priority >= 2 && !verboseMode)) {
      console.log(text);
      return;
    }
    if (dedup) {
      const now = Date.now();
      for (const [k, ts] of recent) if (now - ts > 45000) recent.delete(k);
      if (recent.has(norm(text))) return;
    }
    queue.push({ text, priority, dedup, at: Date.now() });
    if (queue.length > 6) {
      queue.sort((a, b) => a.priority - b.priority || a.at - b.at);
      queue.pop();
    }
    flush();
  }

  return {
    send,
    setEnabled(v) { chatEnabled = Boolean(v); },
    setVerbose(v) { verboseMode = Boolean(v); },
    get enabled() { return chatEnabled; },
    get verbose() { return verboseMode; },
    destroy() { if (timer) clearTimeout(timer); timer = null; queue.length = 0; }
  };
}

export function findItems(bot, matcher) {
  const items = bot.inventory?.items?.() || [];
  return items.filter(i => typeof matcher === 'string' ? i.name === matcher : matcher instanceof RegExp ? matcher.test(i.name) : matcher(i));
}

export const countItems = (bot, matcher) => findItems(bot, matcher).reduce((sum, i) => sum + i.count, 0);
export const bestItem = (bot, regex) => findItems(bot, regex).sort((a, b) => itemScore(b.name) - itemScore(a.name))[0] || null;
export const hasFood = (bot) => countItems(bot, FOOD_REGEX) > 0;
export const findBoatItem = (bot) => findItems(bot, i => isBoatItemName(i.name))[0] || null;
export const hasBoat = (bot) => Boolean(findBoatItem(bot));
export const countScaffoldBlocks = (bot) => countItems(bot, i => SCAFFOLD_NAMES.has(i.name));

export function getGearStatus(bot) {
  const sword = bestItem(bot, /_sword$/);
  const axe = bestItem(bot, /_axe$/);
  const pick = bestItem(bot, /_pickaxe$/);
  const weaponRank = Math.max(itemScore(sword?.name), itemScore(axe?.name));
  const pickRank = itemScore(pick?.name);

  let armorPieces = 0, armorScore = 0;
  const pts = { leather: 2, golden: 3, chainmail: 4, iron: 7, diamond: 8, netherite: 9 };
  for (const slot of ['helmet', 'chestplate', 'leggings', 'boots']) {
    const rx = new RegExp(`_${slot}$`);
    const eq = (bot.entity?.equipment || []).find(e => e && rx.test(e.name));
    const inv = bestItem(bot, rx);
    const best = itemScore(eq?.name) >= itemScore(inv?.name) ? (eq?.name || '') : (inv?.name || '');
    if (itemScore(best) > 0) {
      armorPieces++;
      armorScore += pts[Object.keys(pts).find(k => best.startsWith(k))] || 0;
    }
  }

  const hasShield = Boolean(findItems(bot, 'shield')[0] || bot.inventory?.slots?.[45]?.name === 'shield');
  const hasWater = countItems(bot, 'water_bucket') > 0;
  const foodCount = countItems(bot, FOOD_REGEX);
  const cookedFood = countItems(bot, COOKED_FOOD_REGEX);
  const gearScore = Math.min(100,
    (weaponRank >= 5 ? 20 : weaponRank >= 4 ? 16 : weaponRank >= 3 ? 9 : weaponRank >= 1 ? 4 : 0) +
    (pickRank >= 5 ? 10 : pickRank >= 4 ? 8 : pickRank >= 3 ? 5 : 0) +
    (hasShield ? 12 : 0) + (hasWater ? 8 : 0) + (countItems(bot, 'furnace') > 0 ? 5 : 0) +
    Math.min(30, armorScore) + Math.min(15, Math.round(cookedFood * 2.5 + (foodCount - cookedFood)))
  );

  return {
    sword: sword?.name || 'none', axe: axe?.name || 'none', pick: pick?.name || 'none',
    tier: weaponRank >= 5 ? 'diamond' : weaponRank >= 4 ? 'iron' : weaponRank >= 3 ? 'stone' : weaponRank >= 1 ? 'wood' : 'none',
    weaponRank, pickRank, armorPieces, hasShield, hasWater, hasBoat: hasBoat(bot),
    foodCount, cookedFood, blocksCount: countScaffoldBlocks(bot),
    rawIron: countItems(bot, 'raw_iron'), ironIngots: countItems(bot, 'iron_ingot'),
    gearScore, isStarterReady: weaponRank >= 3 && pickRank >= 3,
    isWellGeared: gearScore >= 55 && weaponRank >= 4 && hasShield
  };
}

export async function equipBestToolForBlock(bot, block) {
  if (!block?.name) return;
  const rx = /ore|stone|deepslate|cobblestone|furnace|obsidian|netherrack|andesite|diorite|granite/.test(block.name) ? /_pickaxe$/
    : /log|stem|planks|crafting_table|chest|wood/.test(block.name) ? /_axe$/
    : /dirt|grass|sand|gravel|clay|snow/.test(block.name) ? /_shovel$/ : null;
  const tool = rx ? bestItem(bot, rx) : null;
  if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand').catch(() => {});
}

export async function placeItemNearBot(bot, itemName, timeoutMs = 4500) {
  const item = findItems(bot, itemName)[0];
  if (!item || !bot.entity) return null;
  const origin = bot.entity.position.floored();
  let ground = null;
  outer: for (let r = 2; r <= 3; r++) {
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const g = bot.blockAt(origin.offset(dx, dy - 1, dz));
        const s = bot.blockAt(origin.offset(dx, dy, dz));
        if (g?.boundingBox === 'block' && s && (s.name === 'air' || s.name === 'cave_air') && s.position.distanceTo(bot.entity.position) >= 1.6) {
          ground = g; break outer;
        }
      }
    }
  }
  if (!ground) return null;
  const targetPos = ground.position.plus(UP);
  let timer;
  try {
    await bot.equip(item, 'hand');
    await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true);
    await Promise.race([bot.placeBlock(ground, UP), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); })]);
    recordBotBlockEdit(bot, targetPos);
    const placed = bot.blockAt(targetPos);
    return placed?.name === itemName ? placed : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

export function parseHostAndPort(rawHost, rawPort) {
  let host = String(rawHost || '').trim();
  let port = rawPort ?? null;
  const idx = host.lastIndexOf(':');
  if (idx > 0 && !host.includes(']')) {
    const p = Number(host.slice(idx + 1));
    if (Number.isInteger(p) && p > 0 && p <= 65535) { host = host.slice(0, idx); if (!port) port = p; }
  }
  const n = Number(port);
  return { host, port: port && Number.isInteger(n) && n > 0 ? n : undefined };
}

export function loadConfig(configUrl) {
  if (!fs.existsSync(configUrl)) throw new Error('Missing config.json! Copy config.example.json to config.json.');
  const raw = JSON.parse(fs.readFileSync(configUrl, 'utf8').replace(/^\uFEFF/, ''));
  if (!raw.host || !raw.username || !Array.isArray(raw.runners) || !raw.runners.length) {
    throw new Error('config.json requires "host", "username", and non-empty "runners".');
  }
  const { host, port } = parseHostAndPort(raw.host, raw.port);
  return {
    version: false, auth: 'offline', headStartSeconds: 30, owner: raw.runners[0],
    gatherDuringHeadStart: true, combatRange: 16, retreatHealth: 7,
    chatAnnouncements: true, chatStatusUpdates: true, sprintJump: true,
    trackTimeoutMs: 60000, searchRadius: 140, ...raw, host, port,
    llm: {
      enabled: false, provider: 'groq', model: 'qwen/qwen3.8-27b',
      fallbackModels: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
      apiKey: '', baseUrl: '', decisionIntervalMs: 22000, urgentCooldownMs: 8000,
      timeoutMs: 3500, enableTaunts: true, ...(raw.llm || {})
    }
  };
}