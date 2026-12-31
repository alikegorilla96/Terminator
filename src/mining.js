import pathfinderApi from 'mineflayer-pathfinder';
import {
  LOG_NAMES,
  PLANK_NAMES,
  FOOD_REGEX,
  countItems,
  countScaffoldBlocks,
  equipBestToolForBlock,
  sleep
} from './utils.js';
import { hasArmorSlot, hasToolTier } from './crafting.js';

const { GoalNear } = pathfinderApi.goals;

const PASSIVE_FOOD_MOBS = /^(cow|pig|sheep|chicken|rabbit)$/;

async function collectSingleBlock(bot, collectBlock, block, timeoutMs = 12000) {
  if (!block || !bot.entity) return false;
  await equipBestToolForBlock(bot, block);

  if (collectBlock?.collect) {
    try {
      await Promise.race([
        collectBlock.collect(block),
        sleep(timeoutMs).then(() => { throw new Error('collect timeout'); })
      ]);
      return true;
    } catch {
      bot.pathfinder?.setGoal(null);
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
      await bot.dig(refreshed);
      await sleep(250);
      return true;
    }
  } catch {
    bot.pathfinder?.setGoal(null);
  }
  return false;
}

export async function pickupNearbyDrops(bot, maxDistance = 8) {
  const drops = Object.values(bot.entities || {}).filter(
    e => e && (e.name === 'item' || e.objectType === 'Item') && e.position &&
      bot.entity.position.distanceTo(e.position) <= maxDistance
  );
  if (drops.length === 0) return false;
  drops.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  const drop = drops[0];
  try {
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(drop.position.x, drop.position.y, drop.position.z, 0)),
      sleep(4000)
    ]);
    return true;
  } catch {
    bot.pathfinder?.setGoal(null);
    return false;
  }
}

export async function huntFood(bot) {
  const animals = Object.values(bot.entities || {}).filter(
    e => e && e.isValid && e.position && PASSIVE_FOOD_MOBS.test(e.name || '') &&
      bot.entity.position.distanceTo(e.position) <= 28
  );
  if (animals.length === 0) return false;
  animals.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  const prey = animals[0];
  bot.emit('botLog', `Hunting ${prey.name} for food`);
  bot.pvp?.attack(prey);
  await sleep(1200);
  if (!prey.isValid) {
    bot.pvp?.stop();
    await pickupNearbyDrops(bot, 8);
  }
  return true;
}

export async function fillWaterBucket(bot) {
  if (countItems(bot, 'water_bucket') > 0 || countItems(bot, 'bucket') === 0) return false;
  const water = bot.findBlock({
    matching: b => b.name === 'water' && b.metadata === 0,
    maxDistance: 24
  });
  if (!water) return false;
  try {
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(water.position.x, water.position.y, water.position.z, 3)),
      sleep(8000)
    ]);
    const bucket = bot.inventory.items().find(i => i.name === 'bucket');
    if (!bucket) return false;
    await bot.equip(bucket, 'hand');
    await bot.lookAt(water.position.offset(0.5, 0.5, 0.5), true);
    await bot.activateItem();
    bot.emit('botLog', 'Filled water bucket for MLG clutch');
    return true;
  } catch {
    return false;
  }
}

export async function mineNextResource(bot, { collectBlock }) {
  const totalWood = countItems(bot, i => LOG_NAMES.has(i.name)) * 4 + countItems(bot, i => PLANK_NAMES.has(i.name));
  const hasStonePick = hasToolTier(bot, 'pickaxe', 3);
  const hasIronPick = hasToolTier(bot, 'pickaxe', 4);
  const hasAnyPick = hasToolTier(bot, 'pickaxe', 1);
  const needsIronArmor = !hasArmorSlot(bot, 'chestplate', 4) || !hasArmorSlot(bot, 'leggings', 4) ||
    !hasArmorSlot(bot, 'helmet', 4) || !hasArmorSlot(bot, 'boots', 4);
  const needsIronGear = !hasIronPick || !hasToolTier(bot, 'sword', 4) || !hasToolTier(bot, 'axe', 4) ||
    needsIronArmor || countItems(bot, 'shield') === 0;

  // 1. Opportunistic diamonds if bot already has an iron/diamond pickaxe
  if (hasIronPick) {
    const diamond = bot.findBlock({
      matching: b => b.name === 'diamond_ore' || b.name === 'deepslate_diamond_ore',
      maxDistance: 24
    });
    if (diamond) {
      bot.emit('botLog', 'Mining diamond ore');
      return collectSingleBlock(bot, collectBlock, diamond);
    }
  }

  // 2. Food if we have none
  if (countItems(bot, FOOD_REGEX) < 4) {
    const hunted = await huntFood(bot);
    if (hunted) return true;
  }

  // 3. Wood if we need starter wood or sticks/planks
  if (totalWood < 12) {
    const log = bot.findBlock({ matching: b => LOG_NAMES.has(b.name), maxDistance: 48 });
    if (log) {
      bot.emit('botLog', `Chopping ${log.name}`);
      return collectSingleBlock(bot, collectBlock, log);
    }
  }

  // 4. Iron ore if we have stone+ pickaxe and still need iron gear
  if (hasStonePick && needsIronGear && countItems(bot, 'raw_iron') + countItems(bot, 'iron_ingot') < 28) {
    const iron = bot.findBlock({
      matching: b => b.name === 'iron_ore' || b.name === 'deepslate_iron_ore',
      maxDistance: 36
    });
    if (iron) {
      bot.emit('botLog', 'Mining iron ore');
      return collectSingleBlock(bot, collectBlock, iron);
    }
  }

  // 5. Coal ore if we have raw iron or raw meat and no coal
  if (hasAnyPick && countItems(bot, 'coal') < 4) {
    const coal = bot.findBlock({
      matching: b => b.name === 'coal_ore' || b.name === 'deepslate_coal_ore',
      maxDistance: 32
    });
    if (coal) {
      bot.emit('botLog', 'Mining coal ore');
      return collectSingleBlock(bot, collectBlock, coal);
    }
  }

  // 6. Stone / cobblestone if we have a pickaxe and need stone tools, furnace, or building blocks
  if (hasAnyPick && (!hasStonePick || countItems(bot, 'cobblestone') < 20 || countScaffoldBlocks(bot) < 24)) {
    const stone = bot.findBlock({
      matching: b => b.name === 'stone' || b.name === 'cobblestone' || b.name === 'deepslate' || b.name === 'cobbled_deepslate',
      maxDistance: 32
    });
    if (stone) {
      bot.emit('botLog', `Mining ${stone.name}`);
      return collectSingleBlock(bot, collectBlock, stone);
    }
  }

  // 7. Dirt/blocks fallback if we have very few scaffold blocks
  if (countScaffoldBlocks(bot) < 16) {
    const dirt = bot.findBlock({ matching: b => b.name === 'dirt', maxDistance: 20 });
    if (dirt) {
      return collectSingleBlock(bot, collectBlock, dirt);
    }
  }

  return false;
}
