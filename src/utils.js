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

export const LOG_NAMES = new Set(Object.keys(LOG_TO_PLANKS));
export const PLANK_NAMES = new Set(Object.values(LOG_TO_PLANKS));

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
export const RAW_MEAT_REGEX = /^(beef|porkchop|mutton|chicken|rabbit|cod|salmon)$/;
export const SCAFFOLD_NAMES = new Set([
  'cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'andesite', 'diorite', 'granite',
  ...PLANK_NAMES
]);
export const FUEL_PRIORITY = ['coal', 'charcoal', ...PLANK_NAMES, ...LOG_NAMES, 'stick'];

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

export function countScaffoldBlocks(bot) {
  return countItems(bot, item => SCAFFOLD_NAMES.has(item.name));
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
            if (spacePos.distanceTo(bot.entity.position) < 1.1) continue;
            return ground;
          }
        }
      }
    }
  }
  return null;
}

export async function placeItemNearBot(bot, itemName) {
  const item = findItems(bot, itemName)[0];
  if (!item) return null;
  const ground = findSafePlacementSpot(bot, 3);
  if (!ground) return null;
  try {
    await bot.equip(item, 'hand');
    await bot.placeBlock(ground, UP);
    return bot.blockAt(ground.position.plus(UP));
  } catch {
    return null;
  }
}

export function parseHostAndPort(rawHost, rawPort) {
  let host = String(rawHost || '').trim();
  let port = rawPort ?? null;

  // Handle "example.aternos.me:48291" pasted directly into host
  const colonIdx = host.lastIndexOf(':');
  if (colonIdx > 0 && !host.includes(']')) {
    const maybePort = Number(host.slice(colonIdx + 1));
    if (Number.isInteger(maybePort) && maybePort > 0 && maybePort <= 65535) {
      host = host.slice(0, colonIdx);
      if (!port) port = maybePort;
    }
  }

  // Normalize falsy/empty port to undefined so Mineflayer can resolve DNS SRV records (critical for Aternos)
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

  return {
    version: false,
    auth: 'offline',
    headStartSeconds: 30,
    owner: raw.runners[0],
    gatherDuringHeadStart: true,
    combatRange: 20,
    retreatHealth: 6,
    chatAnnouncements: true,
    ...raw,
    host,
    port
  };
}

