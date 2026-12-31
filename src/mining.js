import pathfinderApi from 'mineflayer-pathfinder';
import {
  LOG_NAMES,
  PLANK_NAMES,
  FOOD_REGEX,
  countItems,
  countScaffoldBlocks,
  equipBestToolForBlock,
  hasBoat,
  isHazardBlock,
  isLiquidBlock,
  posKey,
  recordBotBlockEdit,
  sleep
} from './utils.js';
import { hasArmorSlot, hasToolTier } from './crafting.js';

const { GoalNear } = pathfinderApi.goals;

const PASSIVE_FOOD_MOBS = /^(cow|pig|sheep|chicken|rabbit)$/;
const FAILED_BLOCK_TTL_MS = 120000;

function getFailedMap(bot) {
  if (!bot._failedMineBlocks) bot._failedMineBlocks = new Map();
  return bot._failedMineBlocks;
}

function isBlockBlacklisted(bot, pos) {
  const map = getFailedMap(bot);
  const key = posKey(pos);
  const exp = map.get(key);
  if (!exp) return false;
  if (Date.now() > exp) {
    map.delete(key);
    return false;
  }
  return true;
}

function blacklistBlock(bot, pos) {
  getFailedMap(bot).set(posKey(pos), Date.now() + FAILED_BLOCK_TTL_MS);
}

/**
 * Checks all 6 neighbors before digging so we never flood ourselves with lava,
 * dig into deep water, or stall on bedrock/unbreakable blocks.
 */
function isSafeToMine(bot, block) {
  if (!block || !block.position) return false;
  if (isBlockBlacklisted(bot, block.position)) return false;

  const offsets = [
    [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]
  ];
  for (const [dx, dy, dz] of offsets) {
    const nb = bot.blockAt?.(block.position.offset(dx, dy, dz));
    if (isHazardBlock(nb)) return false;
    if (dy === 1 && isLiquidBlock(nb)) return false;
  }
  // Avoid overhead logs 4+ blocks above head (known collectBlock hang)
  if (bot.entity && block.position.y > bot.entity.position.y + 3.5) return false;
  return true;
}

async function collectSingleBlock(bot, collectBlock, block, timeoutMs = 10000) {
  if (!block || !bot.entity) return false;
  await equipBestToolForBlock(bot, block);
  recordBotBlockEdit(bot, block.position);

  if (collectBlock?.collect) {
    try {
      await Promise.race([
        collectBlock.collect(block, { ignoreNoPath: false }),
        sleep(timeoutMs).then(() => { throw new Error('collect timeout'); })
      ]);
      await pickupNearbyDrops(bot, 5);
      return true;
    } catch {
      bot.pathfinder?.setGoal(null);
      try { bot.stopDigging?.(); } catch {}
    }
  }

  // Fallback: walk near and dig manually
  try {
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(block.position.x, block.position.y, block.position.z, 3)),
      sleep(timeoutMs).then(() => { throw new Error('goto timeout'); })
    ]);
    const refreshed = bot.blockAt(block.position);
    if (refreshed && refreshed.name !== 'air' && bot.canDigBlock(refreshed)) {
      await equipBestToolForBlock(bot, refreshed);
      recordBotBlockEdit(bot, refreshed.position);
      await Promise.race([bot.dig(refreshed), sleep(5000)]);
      await pickupNearbyDrops(bot, 5);
      return true;
    }
  } catch {
    bot.pathfinder?.setGoal(null);
    try { bot.stopDigging?.(); } catch {}
  }

  blacklistBlock(bot, block.position);
  return false;
}

export async function pickupNearbyDrops(bot, maxDistance = 6) {
  const drops = Object.values(bot.entities || {}).filter(
    e => e && (e.name === 'item' || e.objectType === 'Item') && e.position &&
      bot.entity.position.distanceTo(e.position) <= maxDistance &&
      !isHazardBlock(bot.blockAt?.(e.position))
  );
  if (drops.length === 0) return false;
  drops.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  const drop = drops[0];
  try {
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8)),
      sleep(2800)
    ]);
    return true;
  } catch {
    bot.pathfinder?.setGoal(null);
    return false;
  }
}

export async function huntFood(bot, shouldAbort = () => false) {
  const animals = Object.values(bot.entities || {}).filter(
    e => e && e.isValid && e.position && PASSIVE_FOOD_MOBS.test(e.name || '') &&
      bot.entity.position.distanceTo(e.position) <= 28
  );
  if (animals.length === 0) return false;
  animals.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  const prey = animals[0];
  bot.emit('botLog', `Hunting ${prey.name} for food`);
  try {
    bot.pvp?.attack(prey);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && prey.isValid && !shouldAbort()) {
      await sleep(250);
    }
  } finally {
    bot.pvp?.forceStop?.();
    bot.pvp?.stop?.();
  }
  if (!prey.isValid && !shouldAbort()) {
    await pickupNearbyDrops(bot, 7);
  }
  return true;
}

export async function fillWaterBucket(bot) {
  if (countItems(bot, 'water_bucket') > 0 || countItems(bot, 'bucket') === 0) return false;
  const water = bot.findBlock({
    matching: b => b?.name === 'water' && b.metadata === 0,
    maxDistance: 24
  });
  if (!water) return false;
  try {
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(water.position.x, water.position.y, water.position.z, 3)),
      sleep(7000)
    ]);
    const bucket = bot.inventory.items().find(i => i.name === 'bucket');
    if (!bucket) return false;
    await bot.equip(bucket, 'hand');
    await bot.lookAt(water.position.offset(0.5, 0.5, 0.5), true);
    await bot.activateItem();
    bot.emit('botLog', 'Filled water bucket for MLG clutch');
    return true;
  } catch {
    bot.pathfinder?.setGoal(null);
    return false;
  }
}

export async function mineNextResource(bot, { collectBlock, shouldAbort = () => false, gearGoal = 'none' }) {
  if (shouldAbort()) return false;

  const totalWood = countItems(bot, i => LOG_NAMES.has(i.name)) * 4 + countItems(bot, i => PLANK_NAMES.has(i.name));
  const hasStonePick = hasToolTier(bot, 'pickaxe', 3);
  const hasIronPick = hasToolTier(bot, 'pickaxe', 4);
  const hasAnyPick = hasToolTier(bot, 'pickaxe', 1);
  const needsIronArmor = !hasArmorSlot(bot, 'chestplate', 4) || !hasArmorSlot(bot, 'leggings', 4) ||
    !hasArmorSlot(bot, 'helmet', 4) || !hasArmorSlot(bot, 'boots', 4);
  const needsIronGear = !hasIronPick || !hasToolTier(bot, 'sword', 4) || !hasToolTier(bot, 'axe', 4) ||
    needsIronArmor || (countItems(bot, 'shield') === 0 && bot.inventory?.slots?.[45]?.name !== 'shield');

  // Chop wood immediately if boat requested
  if (gearGoal === 'boat' && !hasBoat(bot) && totalWood < 8) {
    const log = bot.findBlock({
      matching: b => Boolean(b && LOG_NAMES.has(b.name) && isSafeToMine(bot, b)),
      maxDistance: 44
    });
    if (log) {
      bot.emit('botLog', `Chopping ${log.name} for boat`);
      return collectSingleBlock(bot, collectBlock, log);
    }
  }

  // 1. Starter wood first (need logs before anything else)
  const desiredWood = !hasBoat(bot) ? 16 : 12;
  if (totalWood < (hasAnyPick ? desiredWood : 12)) {
    const log = bot.findBlock({
      matching: b => Boolean(b && LOG_NAMES.has(b.name) && isSafeToMine(bot, b)),
      maxDistance: 44
    });
    if (log) {
      bot.emit('botLog', `Chopping ${log.name}`);
      return collectSingleBlock(bot, collectBlock, log);
    }
  }

  // 2. Cobble BEFORE coal/iron (avoids wooden-pickaxe coal loop trap!)
  if (hasAnyPick && !hasStonePick && countItems(bot, 'cobblestone') < 16) {
    const stone = bot.findBlock({
      matching: b => Boolean(b && (b.name === 'stone' || b.name === 'cobblestone') && isSafeToMine(bot, b)),
      maxDistance: 28
    });
    if (stone) {
      bot.emit('botLog', `Mining ${stone.name} for stone gear`);
      return collectSingleBlock(bot, collectBlock, stone);
    }
  }

  // 3. Food if requested or low
  if ((gearGoal === 'food' && countItems(bot, FOOD_REGEX) < 6) || countItems(bot, FOOD_REGEX) < 4) {
    const hunted = await huntFood(bot, shouldAbort);
    if (hunted) return true;
  }
  if (shouldAbort()) return false;

  // 4. Opportunistic diamonds if bot already has iron+ pickaxe
  if (hasIronPick) {
    const diamond = bot.findBlock({
      matching: b => Boolean(b && (b.name === 'diamond_ore' || b.name === 'deepslate_diamond_ore') && isSafeToMine(bot, b)),
      maxDistance: 24
    });
    if (diamond) {
      bot.emit('botLog', 'Mining diamond ore!');
      return collectSingleBlock(bot, collectBlock, diamond);
    }
  }

  // 5. Iron ore (prefer closer/exposed ores within 32 blocks)
  if (hasStonePick && needsIronGear && countItems(bot, 'raw_iron') + countItems(bot, 'iron_ingot') < 28) {
    const iron = bot.findBlock({
      matching: b => Boolean(b && (b.name === 'iron_ore' || b.name === 'deepslate_iron_ore') && isSafeToMine(bot, b)),
      maxDistance: 32
    });
    if (iron) {
      bot.emit('botLog', 'Mining iron ore');
      return collectSingleBlock(bot, collectBlock, iron);
    }
  }

  // 6. Coal ore (only after stone pickaxe)
  if (hasStonePick && countItems(bot, 'coal') < 4) {
    const coal = bot.findBlock({
      matching: b => Boolean(b && (b.name === 'coal_ore' || b.name === 'deepslate_coal_ore') && isSafeToMine(bot, b)),
      maxDistance: 28
    });
    if (coal) {
      bot.emit('botLog', 'Mining coal ore');
      return collectSingleBlock(bot, collectBlock, coal);
    }
  }

  // 7. Extra cobble/scaffold blocks
  if (hasAnyPick && (countItems(bot, 'cobblestone') < 20 || countScaffoldBlocks(bot) < 24)) {
    const stone = bot.findBlock({
      matching: b => Boolean(b && (b.name === 'stone' || b.name === 'cobblestone' || b.name === 'deepslate' || b.name === 'cobbled_deepslate') && isSafeToMine(bot, b)),
      maxDistance: 28
    });
    if (stone) {
      bot.emit('botLog', `Mining ${stone.name}`);
      return collectSingleBlock(bot, collectBlock, stone);
    }
  }

  if (gearGoal === 'blocks' || countScaffoldBlocks(bot) < 16) {
    const dirt = bot.findBlock({
      matching: b => Boolean(b && b.name === 'dirt' && isSafeToMine(bot, b)),
      maxDistance: 20
    });
    if (dirt) {
      return collectSingleBlock(bot, collectBlock, dirt);
    }
  }

  return false;
}
