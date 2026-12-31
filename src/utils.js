import fs from 'node:fs';
import { Vec3 } from 'vec3';

export const UP = new Vec3(0, 1, 0);

export const LOG_TO_PLANKS = {
  oak_log: 'oak_planks',
  spruce_log: 'spruce_planks',
  birch_log: 'birch_planks',
  jungle_log: 'jungle_planks',
  acacia_log: 'acacia_planks',
  dark_oak_log: 'dark_oak_planks',
  mangrove_log: 'mangrove_planks',
  cherry_log: 'cherry_planks',
  pale_oak_log: 'pale_oak_planks',
  crimson_stem: 'crimson_planks',
  warped_stem: 'warped_planks',
  bamboo_block: 'bamboo_planks'
};

export const PLANK_TO_BOAT = {
  oak_planks: 'oak_boat',
  spruce_planks: 'spruce_boat',
  birch_planks: 'birch_boat',
  jungle_planks: 'jungle_boat',
  acacia_planks: 'acacia_boat',
  dark_oak_planks: 'dark_oak_boat',
  mangrove_planks: 'mangrove_boat',
  cherry_planks: 'cherry_boat',
  pale_oak_planks: 'pale_oak_boat',
  bamboo_planks: 'bamboo_raft'
};

export const WOOD_SPECIES = [
  'oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak'
];

export const LOG_NAMES = new Set(Object.keys(LOG_TO_PLANKS));
export const PLANK_NAMES = new Set(Object.values(LOG_TO_PLANKS));
export const BOAT_NAMES = new Set(Object.values(PLANK_TO_BOAT));

export const MATERIAL_RANK = {
  netherite: 6,
  diamond: 5,
  iron: 4,
  stone: 3,
  golden: 2,
  gold: 2,
  wooden: 1,
  wood: 1,
  leather: 1
};

export const FOOD_REGEX = /cooked_beef|steak|cooked_porkchop|cooked_mutton|cooked_chicken|cooked_rabbit|cooked_cod|cooked_salmon|bread|golden_apple|golden_carrot|baked_potato|apple|carrot|potato|sweet_berries|melon_slice|beef|porkchop|mutton|chicken|rabbit|cod|salmon/;
export const COOKED_FOOD_REGEX = /cooked_beef|steak|cooked_porkchop|cooked_mutton|cooked_chicken|cooked_rabbit|cooked_cod|cooked_salmon|bread|golden_apple|golden_carrot|baked_potato/;
export const RAW_MEAT_REGEX = /^(beef|porkchop|mutton|chicken|rabbit|cod|salmon)$/;
export const SCAFFOLD_NAMES = new Set([
  'cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'andesite', 'diorite', 'granite',
  ...PLANK_NAMES
]);
export const FUEL_PRIORITY = ['coal', 'charcoal', ...PLANK_NAMES, ...LOG_NAMES, 'stick'];

export const HAZARD_BLOCKS = new Set([
  'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block',
  'campfire', 'soul_campfire', 'cactus', 'sweet_berry_bush', 'powder_snow'
]);

export const LIQUID_BLOCKS = new Set([
  'water', 'flowing_water', 'lava', 'flowing_lava'
]);

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function itemScore(name = '') {
  const match = name.match(/netherite|diamond|iron|stone|golden|gold|wooden|wood|leather/);
  return match ? (MATERIAL_RANK[match[0]] || 0) : 0;
}

export function isLog(name) {
  return LOG_NAMES.has(name);
}

export function isPlank(name) {
  return PLANK_NAMES.has(name);
}

export function isBoatItemName(name = '') {
  return BOAT_NAMES.has(name) || /_boat$|_raft$/.test(name);
}

export function isHazardBlock(block) {
  return Boolean(block && HAZARD_BLOCKS.has(block.name));
}

export function isLiquidBlock(block) {
  return Boolean(block && LIQUID_BLOCKS.has(block.name));
}

export function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function recordBotBlockEdit(bot, pos) {
  if (!bot || !pos) return;
  if (!bot._placedBlocks) bot._placedBlocks = new Set();
  if (!bot._recentEdits) bot._recentEdits = new Map();
  const k = posKey(pos);
  bot._placedBlocks.add(k);
  bot._recentEdits.set(k, Date.now());
}

export function isRecentBotEdit(bot, pos, windowMs = 4500) {
  if (!bot?._recentEdits || !pos) return false;
  const k = posKey(pos);
  const t = bot._recentEdits.get(k);
  if (!t) return false;
  if (Date.now() - t > windowMs) {
    bot._recentEdits.delete(k);
    return false;
  }
  return true;
}

/**
 * Safely clears a control state without ever releasing 'jump' when low on air in water.
 */
export function safeClearControl(bot, control) {
  if (!bot?.setControlState) return;
  if (control === 'jump' && bot.entity?.isInWater && (bot.oxygenLevel ?? 20) <= 8) return;
  try {
    bot.setControlState(control, false);
  } catch {}
}

/**
 * Sanitizes text for Paper/Aternos chat packets (strips newlines, tabs, color codes §, caps <= 230 chars).
 */
export function sanitizeChatText(text, maxLen = 230) {
  return String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/§/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Aternos/Paper-safe priority chat queue + PowerShell console logger.
 * - Logs 100% of messages immediately to PowerShell/console.
 * - Enforces >= 2.2s spacing, max 3 msgs/10s, max 18 msgs/60s, <= 230 chars,
 *   and 60s deduplication in Minecraft chat so Paper/AntiSpam never kicks the bot.
 * Priority: 0 = CMD reply, 1 = ALERT/mode, 2 = PLAN/gear, 3 = HEARTBEAT/taunt.
 */
export function createChatReporter(bot, {
  enabled = true,
  verbose = true,
  minIntervalMs = 2200,
  maxPer10s = 3,
  maxPer60s = 18
} = {}) {
  let chatEnabled = Boolean(enabled);
  let verboseMode = Boolean(verbose);
  const queue = [];
  const sendHistory = []; // timestamps of sent MC chat msgs
  const recentNormalized = new Map(); // normText -> timestamp
  let lastSendAt = 0;
  let drainTimer = null;

  function normalize(str) {
    return str.toLowerCase().replace(/-?\d+(\.\d+)?/g, '#').replace(/[^a-z# ]/g, '').trim();
  }

  function isDuplicate(msg, priority) {
    if (priority === 0) return false;
    const now = Date.now();
    for (const [k, ts] of recentNormalized.entries()) {
      if (now - ts > 60000) recentNormalized.delete(k);
    }
    const norm = normalize(msg);
    const prev = recentNormalized.get(norm);
    if (prev && now - prev < 45000) return true;
    return false;
  }

  function canSendNow(now) {
    if (now - lastSendAt < minIntervalMs) return false;
    while (sendHistory.length > 0 && now - sendHistory[0] > 60000) {
      sendHistory.shift();
    }
    if (sendHistory.length >= maxPer60s) return false;
    const inLast10s = sendHistory.filter(t => now - t <= 10000).length;
    if (inLast10s >= maxPer10s) return false;
    return true;
  }

  function flushOne() {
    if (!chatEnabled || !bot?.chat || queue.length === 0) return;
    const now = Date.now();
    if (!canSendNow(now)) {
      scheduleDrain();
      return;
    }
    // Highest priority (lowest number) first
    queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
    const item = queue.shift();
    if (!item) return;

    lastSendAt = now;
    sendHistory.push(now);
    if (item.priority > 0) {
      recentNormalized.set(normalize(item.text), now);
    }
    try {
      bot.chat(item.text);
    } catch {}

    if (queue.length > 0) scheduleDrain();
  }

  function scheduleDrain() {
    if (drainTimer) return;
    const waitMs = Math.max(250, minIntervalMs - (Date.now() - lastSendAt) + 50);
    drainTimer = setTimeout(() => {
      drainTimer = null;
      flushOne();
    }, waitMs);
    drainTimer.unref?.();
  }

  function send(tag, msg, { priority = 2, chat = true } = {}) {
    const clean = sanitizeChatText(msg, 210);
    if (!clean) return;
    const formatted = sanitizeChatText(tag ? `[${tag}] ${clean}` : clean, 230);
    console.log(formatted);

    if (!chat || !chatEnabled || !bot?.chat) return;
    if (priority >= 2 && !verboseMode) return;
    if (isDuplicate(formatted, priority)) return;

    queue.push({ text: formatted, priority, enqueuedAt: Date.now() });
    // Cap queue to 8 entries, dropping lowest priority (highest number) first
    if (queue.length > 8) {
      queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
      queue.pop();
    }
    flushOne();
  }

  return {
    send,
    setEnabled(val) { chatEnabled = Boolean(val); },
    setVerbose(val) { verboseMode = Boolean(val); },
    get enabled() { return chatEnabled; },
    get verbose() { return verboseMode; },
    destroy() {
      if (drainTimer) clearTimeout(drainTimer);
      queue.length = 0;
    }
  };
}

export function countItems(bot, matcher) {
  const items = bot.inventory?.items?.() || [];
  let total = 0;
  for (const item of items) {
    if (typeof matcher === 'string' ? item.name === matcher :
        matcher instanceof RegExp ? matcher.test(item.name) :
        matcher(item)) {
      total += item.count;
    }
  }
  return total;
}

export function findItems(bot, matcher) {
  const items = bot.inventory?.items?.() || [];
  return items.filter(item =>
    typeof matcher === 'string' ? item.name === matcher :
    matcher instanceof RegExp ? matcher.test(item.name) :
    matcher(item)
  );
}

export function bestItem(bot, regex) {
  return findItems(bot, regex).sort((a, b) => itemScore(b.name) - itemScore(a.name))[0] || null;
}

export function hasFood(bot) {
  return countItems(bot, FOOD_REGEX) > 0;
}

export function findBoatItem(bot) {
  return findItems(bot, i => isBoatItemName(i.name))[0] || null;
}

export function hasBoat(bot) {
  return Boolean(findBoatItem(bot));
}

export function countScaffoldBlocks(bot) {
  return countItems(bot, item => SCAFFOLD_NAMES.has(item.name));
}

/**
 * Computes a deterministic 0-100 Manhunt gear-readiness score plus detailed inventory flags.
 */
export function getGearStatus(bot) {
  const sword = bestItem(bot, /_sword$/);
  const axe = bestItem(bot, /_axe$/);
  const pick = bestItem(bot, /_pickaxe$/);
  const weaponRank = Math.max(itemScore(sword?.name), itemScore(axe?.name));
  const pickRank = itemScore(pick?.name);

  let armorPieces = 0;
  let ironPlusArmor = 0;
  let armorScore = 0;
  const armorPts = { leather: 2, golden: 3, chainmail: 4, iron: 7, diamond: 8, netherite: 9 };
  const slots = ['helmet', 'chestplate', 'leggings', 'boots'];
  for (const slot of slots) {
    const regex = new RegExp(`_${slot}$`);
    const eq = (bot.entity?.equipment || []).find(e => e && regex.test(e.name));
    const inv = bestItem(bot, regex);
    const bestName = itemScore(eq?.name) >= itemScore(inv?.name) ? (eq?.name || '') : (inv?.name || '');
    const rank = itemScore(bestName);
    if (rank > 0) {
      armorPieces += 1;
      for (const [mat, pts] of Object.entries(armorPts)) {
        if (bestName.startsWith(mat)) { armorScore += pts; break; }
      }
    }
    if (rank >= 4) ironPlusArmor += 1;
  }

  // Note: bot.inventory.items() excludes offhand slot 45 in Mineflayer!
  const hasShield = Boolean(
    findItems(bot, 'shield')[0] || bot.inventory?.slots?.[45]?.name === 'shield'
  );
  const hasWater = countItems(bot, 'water_bucket') > 0;
  const hasFurnace = countItems(bot, 'furnace') > 0;
  const boat = hasBoat(bot);
  const arrows = countItems(bot, i => /arrow$/.test(i.name));
  const hasBow = countItems(bot, i => i.name === 'bow' || i.name === 'crossbow') > 0 && arrows > 0;
  const foodCount = countItems(bot, FOOD_REGEX);
  const cookedFood = countItems(bot, COOKED_FOOD_REGEX);
  const blocksCount = countScaffoldBlocks(bot);
  const rawIron = countItems(bot, 'raw_iron');
  const ironIngots = countItems(bot, 'iron_ingot');

  let gearScore = 0;
  if (weaponRank >= 5) gearScore += 20;
  else if (weaponRank >= 4) gearScore += 16;
  else if (weaponRank >= 3) gearScore += 9;
  else if (weaponRank >= 1) gearScore += 4;

  if (pickRank >= 5) gearScore += 10;
  else if (pickRank >= 4) gearScore += 8;
  else if (pickRank >= 3) gearScore += 5;

  if (hasShield) gearScore += 12;
  if (hasWater) gearScore += 8;
  if (hasFurnace) gearScore += 5;
  gearScore += Math.min(30, armorScore);
  gearScore += Math.min(15, Math.round(cookedFood * 2.5 + (foodCount - cookedFood) * 1.0));
  gearScore = Math.min(100, gearScore);

  const tier =
    weaponRank >= 5 ? 'diamond' :
    weaponRank >= 4 ? 'iron' :
    weaponRank >= 3 ? 'stone' :
    weaponRank >= 1 ? 'wood' : 'none';

  return {
    sword: sword?.name || 'none',
    axe: axe?.name || 'none',
    pick: pick?.name || 'none',
    tier,
    weaponRank,
    pickRank,
    armorPieces,
    ironPlusArmor,
    hasShield,
    hasWater,
    hasBoat: boat,
    hasBow,
    arrows,
    foodCount,
    cookedFood,
    blocksCount,
    rawIron,
    ironIngots,
    gearScore,
    isStarterReady: weaponRank >= 3 && pickRank >= 3,
    isCombatReady: weaponRank >= 3 && foodCount >= 2,
    isWellGeared: gearScore >= 55 && weaponRank >= 4 && hasShield
  };
}

export async function equipBestToolForBlock(bot, block) {
  if (!block) return;
  const name = block.name || '';
  let regex = null;
  if (/ore|stone|deepslate|cobblestone|furnace|obsidian|netherrack|andesite|diorite|granite/.test(name)) {
    regex = /_pickaxe$/;
  } else if (/log|stem|planks|crafting_table|chest|wood/.test(name)) {
    regex = /_axe$/;
  } else if (/dirt|grass|sand|gravel|clay|snow/.test(name)) {
    regex = /_shovel$/;
  }
  if (!regex) return;
  const tool = bestItem(bot, regex);
  if (tool && bot.heldItem?.type !== tool.type) {
    await bot.equip(tool, 'hand').catch(() => {});
  }
}

export function findSafePlacementSpot(bot, maxRadius = 3) {
  const origin = bot.entity.position.floored();
  for (let r = 1; r <= maxRadius; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const groundPos = origin.offset(dx, dy - 1, dz);
          const spacePos = origin.offset(dx, dy, dz);
          const ground = bot.blockAt(groundPos);
          const space = bot.blockAt(spacePos);
          if (ground && ground.boundingBox === 'block' && space && (space.name === 'air' || space.name === 'cave_air')) {
            if (spacePos.distanceTo(bot.entity.position) < 1.15) continue;
            return ground;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Timeout-wrapped placeBlock (prevents Paper/1.21 infinite hangs on placeBlock).
 */
export async function placeItemNearBot(bot, itemName, timeoutMs = 5000) {
  const item = findItems(bot, itemName)[0];
  if (!item) return null;
  const ground = findSafePlacementSpot(bot, 3);
  if (!ground) return null;
  const targetPos = ground.position.plus(UP);
  let timer;
  try {
    await bot.equip(item, 'hand');
    await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true);
    await Promise.race([
      bot.placeBlock(ground, UP),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('placeBlock timeout')), timeoutMs); })
    ]);
    recordBotBlockEdit(bot, targetPos);
    const placed = bot.blockAt(targetPos);
    return placed && placed.name === itemName ? placed : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function parseHostAndPort(rawHost, rawPort) {
  let host = String(rawHost || '').trim();
  let port = rawPort ?? null;

  const colonIdx = host.lastIndexOf(':');
  if (colonIdx > 0 && !host.includes(']')) {
    const maybePort = Number(host.slice(colonIdx + 1));
    if (Number.isInteger(maybePort) && maybePort > 0 && maybePort <= 65535) {
      host = host.slice(0, colonIdx);
      if (!port) port = maybePort;
    }
  }

  const numericPort = Number(port);
  const resolvedPort = port && Number.isInteger(numericPort) && numericPort > 0 ? numericPort : undefined;

  return { host, port: resolvedPort };
}

export function loadConfig(configUrl) {
  if (!fs.existsSync(configUrl)) {
    throw new Error(
      'Missing config.json! Copy config.example.json to config.json and fill in your server details.'
    );
  }
  const text = fs.readFileSync(configUrl, 'utf8').replace(/^\uFEFF/, '');
  const raw = JSON.parse(text);
  if (!raw.host || !raw.username) {
    throw new Error('config.json must include at least "host" and "username".');
  }
  if (!Array.isArray(raw.runners) || raw.runners.length === 0) {
    throw new Error('config.json must include a non-empty "runners" array.');
  }

  const { host, port } = parseHostAndPort(raw.host, raw.port);
  const rawLlm = raw.llm && typeof raw.llm === 'object' ? raw.llm : {};

  return {
    version: false,
    auth: 'offline',
    headStartSeconds: 30,
    owner: raw.runners[0],
    gatherDuringHeadStart: true,
    combatRange: 16,
    retreatHealth: 7,
    chatAnnouncements: true,
    chatStatusUpdates: true,
    sprintJump: true,
    trackTimeoutMs: 60000,
    searchRadius: 140,
    ...raw,
    host,
    port,
    llm: {
      enabled: false,
      provider: 'groq',
      model: 'qwen/qwen3.8-27b',
      fallbackModels: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
      apiKey: '',
      baseUrl: '',
      decisionIntervalMs: 22000,
      urgentCooldownMs: 8000,
      timeoutMs: 3500,
      enableTaunts: true,
      ...rawLlm
    }
  };
}