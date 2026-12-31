import pathfinderApi from 'mineflayer-pathfinder';
import {
  FOOD_REGEX, LOG_NAMES, PLANK_NAMES, countItems, countScaffoldBlocks,
  equipBestToolForBlock, hasBoat, isHazardBlock, isLiquidBlock, posKey, recordBotBlockEdit, sleep
} from './utils.js';
import { hasArmorSlot, hasToolTier } from './crafting.js';

const { GoalNear } = pathfinderApi.goals;
const FOOD_MOBS = /^(cow|pig|sheep|chicken|rabbit)$/;
const DIRS = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];

function isSafeToMine(bot, block) {
  if (!block?.position || !bot.entity) return false;
  const map = bot._failedMineBlocks || (bot._failedMineBlocks = new Map());
  const k = posKey(block.position);
  if (map.get(k) > Date.now()) return false;
  if (block.position.y > bot.entity.position.y + 3.5) return false;
  for (const [dx, dy, dz] of DIRS) {
    const nb = bot.blockAt?.(block.position.offset(dx, dy, dz));
    if (isHazardBlock(nb) || (dy === 1 && isLiquidBlock(nb))) return false;
  }
  return true;
}

export async function pickupNearbyDrops(bot, maxDist = 6) {
  const drop = Object.values(bot.entities || {})
    .filter(e => e && (e.name === 'item' || e.objectType === 'Item') && e.position && bot.entity.position.distanceTo(e.position) <= maxDist && !isHazardBlock(bot.blockAt?.(e.position)))
    .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0];
  if (!drop) return false;
  try {
    await Promise.race([bot.pathfinder.goto(new GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8)), sleep(2500)]);
    return true;
  } catch { bot.pathfinder?.setGoal(null); return false; }
}

async function collectOne(bot, collectBlock, block, ms = 9000) {
  if (!block || !bot.entity) return false;
  await equipBestToolForBlock(bot, block);
  recordBotBlockEdit(bot, block.position);
  if (collectBlock?.collect) {
    try {
      await Promise.race([collectBlock.collect(block, { ignoreNoPath: false }), sleep(ms).then(() => { throw new Error('t'); })]);
      await pickupNearbyDrops(bot, 5);
      return true;
    } catch { bot.pathfinder?.setGoal(null); try { bot.stopDigging?.(); } catch {} }
  }
  try {
    await Promise.race([bot.pathfinder.goto(new GoalNear(block.position.x, block.position.y, block.position.z, 3)), sleep(ms).then(() => { throw new Error('t'); })]);
    const b = bot.blockAt(block.position);
    if (b && b.name !== 'air' && bot.canDigBlock(b)) {
      await equipBestToolForBlock(bot, b);
      recordBotBlockEdit(bot, b.position);
      await Promise.race([bot.dig(b), sleep(4500)]);
      await pickupNearbyDrops(bot, 5);
      return true;
    }
  } catch { bot.pathfinder?.setGoal(null); try { bot.stopDigging?.(); } catch {} }
  (bot._failedMineBlocks || (bot._failedMineBlocks = new Map())).set(posKey(block.position), Date.now() + 120000);
  return false;
}

export async function huntFood(bot, shouldAbort = () => false) {
  const prey = Object.values(bot.entities || {})
    .filter(e => e?.isValid && e.position && FOOD_MOBS.test(e.name || '') && bot.entity.position.distanceTo(e.position) <= 24)
    .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0];
  if (!prey) return false;
  bot.emit('botLog', `Hunting ${prey.name} for food`);
  try {
    bot.pvp?.attack(prey);
    const end = Date.now() + 2400;
    while (Date.now() < end && prey.isValid && !shouldAbort()) await sleep(200);
  } finally { bot.pvp?.forceStop?.(); bot.pvp?.stop?.(); }
  if (!prey.isValid && !shouldAbort()) await pickupNearbyDrops(bot, 6);
  return true;
}

export async function fillWaterBucket(bot) {
  if (countItems(bot, 'water_bucket') > 0 || countItems(bot, 'bucket') === 0) return false;
  const water = bot.findBlock({ matching: b => b?.name === 'water' && b.metadata === 0, maxDistance: 20 });
  if (!water) return false;
  try {
    await Promise.race([bot.pathfinder.goto(new GoalNear(water.position.x, water.position.y, water.position.z, 3)), sleep(6000)]);
    const bucket = bot.inventory.items().find(i => i.name === 'bucket');
    if (!bucket) return false;
    await bot.equip(bucket, 'hand');
    await bot.lookAt(water.position.offset(0.5, 0.5, 0.5), false);
    bot.activateItem();
    bot.emit('botLog', 'Filled water bucket');
    return true;
  } catch { bot.pathfinder?.setGoal(null); return false; }
}

export async function mineNextResource(bot, { collectBlock, shouldAbort = () => false, gearGoal = 'none' }) {
  if (shouldAbort()) return false;
  const wood = countItems(bot, i => LOG_NAMES.has(i.name)) * 4 + countItems(bot, i => PLANK_NAMES.has(i.name));
  const hasAnyPick = hasToolTier(bot, 'pickaxe', 1);
  const hasStonePick = hasToolTier(bot, 'pickaxe', 3);
  const hasIronPick = hasToolTier(bot, 'pickaxe', 4);
  const needsIron = !hasIronPick || !hasToolTier(bot, 'sword', 4) || !hasArmorSlot(bot, 'chestplate', 4) ||
    (countItems(bot, 'shield') === 0 && bot.inventory?.slots?.[45]?.name !== 'shield');

  const find = (fn, dist = 26) => bot.findBlock({ matching: b => Boolean(b && fn(b) && isSafeToMine(bot, b)), maxDistance: dist });

  if ((gearGoal === 'boat' && !hasBoat(bot) && wood < 8) || wood < (!hasBoat(bot) ? 16 : 12)) {
    const log = find(b => LOG_NAMES.has(b.name), 32);
    if (log) return collectOne(bot, collectBlock, log);
  }
  if (hasAnyPick && !hasStonePick && countItems(bot, 'cobblestone') < 16) {
    const st = find(b => b.name === 'stone' || b.name === 'cobblestone', 24);
    if (st) return collectOne(bot, collectBlock, st);
  }
  if (countItems(bot, FOOD_REGEX) < (gearGoal === 'food' ? 6 : 4)) {
    if (await huntFood(bot, shouldAbort)) return true;
  }
  if (shouldAbort()) return false;
  if (hasIronPick) {
    const dia = find(b => b.name === 'diamond_ore' || b.name === 'deepslate_diamond_ore', 22);
    if (dia) return collectOne(bot, collectBlock, dia);
  }
  if (hasStonePick && needsIron && countItems(bot, 'raw_iron') + countItems(bot, 'iron_ingot') < 24) {
    const ir = find(b => b.name === 'iron_ore' || b.name === 'deepslate_iron_ore', 28);
    if (ir) return collectOne(bot, collectBlock, ir);
  }
  if (hasStonePick && countItems(bot, 'coal') < 4) {
    const co = find(b => b.name === 'coal_ore' || b.name === 'deepslate_coal_ore', 24);
    if (co) return collectOne(bot, collectBlock, co);
  }
  if (hasAnyPick && (countItems(bot, 'cobblestone') < 18 || countScaffoldBlocks(bot) < 20)) {
    const st = find(b => /^(stone|cobblestone|deepslate|cobbled_deepslate)$/.test(b.name), 22);
    if (st) return collectOne(bot, collectBlock, st);
  }
  return false;
}
