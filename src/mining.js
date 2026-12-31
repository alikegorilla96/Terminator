import pathfinderApi from 'mineflayer-pathfinder';
import {
  FOOD_REGEX, LOG_NAMES, PLANK_NAMES, bestItem, countItems, countScaffoldBlocks,
  equipBestToolForBlock, hasBoat, isHazardBlock, isLiquidBlock, itemScore,
  posKey, recordBotBlockEdit, safeClearControl, sleep, stopPathfinder
} from './utils.js';
import { hasArmorSlot, hasToolTier } from './crafting.js';

const { GoalNear } = pathfinderApi.goals;
const FOOD_MOBS = /^(cow|pig|sheep|chicken|rabbit)$/;
const SOFT_OBSTRUCT = /leaves$|_grass$|fern$|flower$|vine$|snow$/;
const DIRS = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];

function isSafeToMine(bot, block) {
  if (!block?.position || !bot.entity) return false;
  const map = bot._failedMineBlocks || (bot._failedMineBlocks = new Map());
  if (map.get(posKey(block.position)) > Date.now()) return false;
  if (block.position.y > bot.entity.position.y + 4.0) return false;
  for (const [dx, dy, dz] of DIRS) {
    const nb = bot.blockAt?.(block.position.offset(dx, dy, dz));
    if (isHazardBlock(nb) || (dy === 1 && isLiquidBlock(nb))) return false;
  }
  return true;
}

function blacklistBlock(bot, pos, ms = 90000) {
  (bot._failedMineBlocks || (bot._failedMineBlocks = new Map())).set(posKey(pos), Date.now() + ms);
}

function eyeDistToBlock(bot, block) {
  if (!bot.entity || !block?.position) return Infinity;
  return bot.entity.position.offset(0, 1.62, 0).distanceTo(block.position.offset(0.5, 0.5, 0.5));
}

async function moveToWithRecovery(bot, targetPos, range = 2.5, timeoutMs = 8000, shouldAbort = () => false) {
  if (!bot.entity || !targetPos) return false;
  if (bot.entity.position.distanceTo(targetPos) <= range + 0.4) return true;

  const gx = Math.floor(targetPos.x), gy = Math.floor(targetPos.y), gz = Math.floor(targetPos.z);
  bot.pathfinder.setGoal(new GoalNear(gx, gy, gz, Math.max(1, Math.floor(range))), false);

  const deadline = Date.now() + timeoutMs;
  let lastPos = bot.entity.position.clone();
  let lastProgressAt = Date.now();
  let hopAttempts = 0;

  while (Date.now() < deadline && !shouldAbort() && bot.entity) {
    if (bot.entity.position.distanceTo(targetPos) <= range + 0.5) {
      stopPathfinder(bot);
      return true;
    }
    const now = Date.now();
    if (bot.entity.position.distanceTo(lastPos) > 0.35) {
      lastPos = bot.entity.position.clone();
      lastProgressAt = now;
    } else if (now - lastProgressAt > 1800) {
      hopAttempts++;
      if (hopAttempts > 2) break;
      stopPathfinder(bot);
      const dx = targetPos.x - bot.entity.position.x, dz = targetPos.z - bot.entity.position.z;
      bot.look(Math.atan2(-dx, -dz), 0, true).catch(() => {});
      bot.setControlState('forward', true);
      bot.setControlState('jump', true);
      bot.setControlState(hopAttempts % 2 === 0 ? 'left' : 'right', true);
      await sleep(420);
      safeClearControl(bot, 'forward');
      safeClearControl(bot, 'jump');
      safeClearControl(bot, 'left');
      safeClearControl(bot, 'right');
      lastPos = bot.entity.position.clone();
      lastProgressAt = Date.now();
      bot.pathfinder.setGoal(new GoalNear(gx, gy, gz, Math.max(1, Math.floor(range))), false);
    }
    await sleep(160);
  }
  stopPathfinder(bot);
  return Boolean(bot.entity && bot.entity.position.distanceTo(targetPos) <= range + 1.2);
}

export async function pickupNearbyDrops(bot, maxDist = 7, shouldAbort = () => false) {
  const deadline = Date.now() + 3200;
  let picked = false;
  while (Date.now() < deadline && !shouldAbort() && bot.entity) {
    const drop = Object.values(bot.entities || {})
      .filter(e => e && (e.name === 'item' || e.objectType === 'Item') && e.position && bot.entity.position.distanceTo(e.position) <= maxDist && !isHazardBlock(bot.blockAt?.(e.position)))
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0];
    if (!drop) break;
    if (bot.entity.position.distanceTo(drop.position) <= 1.2) { await sleep(180); picked = true; continue; }
    const ok = await moveToWithRecovery(bot, drop.position, 1.0, 2200, shouldAbort);
    if (!ok) break;
    picked = true;
    await sleep(150);
  }
  stopPathfinder(bot);
  return picked;
}

async function collectOne(bot, block, shouldAbort = () => false) {
  if (!block?.position || !bot.entity) return false;
  const pos = block.position.clone();
  const origName = block.name;

  // 1) Move within reach (eye-to-block-center <= 4.3)
  if (eyeDistToBlock(bot, block) > 4.2) {
    const moved = await moveToWithRecovery(bot, pos, 2.8, 8500, shouldAbort);
    if (!moved && eyeDistToBlock(bot, block) > 4.4) {
      blacklistBlock(bot, pos);
      return false;
    }
  }
  if (shouldAbort() || !bot.entity) return false;

  // 2) Clear soft leaves/foliage directly blocking cursor line-of-sight
  try {
    await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
    const cursor = bot.blockAtCursor?.(4.4);
    if (cursor && !cursor.position.equals(pos) && SOFT_OBSTRUCT.test(cursor.name) && bot.canDigBlock(cursor)) {
      recordBotBlockEdit(bot, cursor.position);
      await Promise.race([bot.dig(cursor, true), sleep(2000)]);
    }
  } catch {}

  // 3) Wait briefly for onGround to avoid 5x mid-air dig penalty
  const waitGroundEnd = Date.now() + 500;
  while (!bot.entity.onGround && !bot.entity.isInWater && Date.now() < waitGroundEnd) await sleep(60);

  const fresh = bot.blockAt(pos);
  if (!fresh || fresh.name === 'air' || fresh.name === 'cave_air') return true;
  if (!bot.canDigBlock(fresh) || eyeDistToBlock(bot, fresh) > 4.5) {
    blacklistBlock(bot, pos);
    return false;
  }

  try {
    await equipBestToolForBlock(bot, fresh);
    recordBotBlockEdit(bot, pos);
    await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
    await Promise.race([bot.dig(fresh, true), sleep(7500).then(() => { throw new Error('dig_timeout'); })]);
    const after = bot.blockAt(pos);
    if (after && after.name === origName) {
      blacklistBlock(bot, pos);
      return false;
    }
    await sleep(160);
    await pickupNearbyDrops(bot, 6, shouldAbort);
    return true;
  } catch {
    try { bot.stopDigging?.(); } catch {}
    stopPathfinder(bot);
    blacklistBlock(bot, pos);
    return false;
  }
}

export async function huntFood(bot, shouldAbort = () => false) {
  const skipMobs = bot._failedMobs || (bot._failedMobs = new Map());
  const now0 = Date.now();
  const prey = Object.values(bot.entities || {})
    .filter(e => e?.isValid && e.position && FOOD_MOBS.test(e.name || '') && (skipMobs.get(e.id) || 0) <= now0 && bot.entity.position.distanceTo(e.position) <= 28)
    .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0];
  if (!prey) return false;

  bot.emit('botLog', `Hunting ${prey.name} for food`);
  const sw = bestItem(bot, /_sword$/), ax = bestItem(bot, /_axe$/);
  const wpn = sw && ax ? (itemScore(ax.name) > itemScore(sw.name) + 1 ? ax : sw) : (sw || ax);
  if (wpn && bot.heldItem?.type !== wpn.type) await bot.equip(wpn, 'hand').catch(() => {});

  const deadline = Date.now() + 14000;
  let lastAttack = 0, lastGoalSet = 0, lastGoalPos = null;
  let bestDist = bot.entity.position.distanceTo(prey.position), lastProgressAt = Date.now();
  let killed = false;

  try {
    while (Date.now() < deadline && !shouldAbort() && bot.entity) {
      const ent = bot.entities?.[prey.id];
      if (!ent || !ent.isValid || !ent.position) { killed = true; break; }

      const dist = bot.entity.position.distanceTo(ent.position);
      const now = Date.now();
      if (dist < bestDist - 0.5) { bestDist = dist; lastProgressAt = now; }

      if (now - lastProgressAt > 3500 && dist > 3.5) {
        skipMobs.set(prey.id, now + 30000);
        break;
      }

      if (dist <= 3.15) {
        stopPathfinder(bot);
        safeClearControl(bot, 'forward');
        safeClearControl(bot, 'sprint');
        bot.lookAt(ent.position.offset(0, (ent.height || 1.2) * 0.6, 0), true).catch(() => {});
        if (now - lastAttack >= 625) {
          try { bot.attack(ent); } catch {}
          lastAttack = now;
        }
        await sleep(140);
      } else if (dist <= 5.5 && Math.abs(ent.position.y - bot.entity.position.y) <= 1.2) {
        // Direct sprint steering at close range (fast & never stalls on 1.21.11)
        stopPathfinder(bot);
        bot.lookAt(ent.position.offset(0, (ent.height || 1.2) * 0.6, 0), true).catch(() => {});
        bot.setControlState('forward', true);
        bot.setControlState('sprint', true);
        if (bot.entity.onGround && ent.position.y > bot.entity.position.y + 0.3) {
          bot.setControlState('jump', true);
          setTimeout(() => safeClearControl(bot, 'jump'), 120);
        }
        await sleep(140);
      } else {
        // Debounced GoalNear (bypasses broken GoalFollow on 1.21.11)
        safeClearControl(bot, 'forward');
        safeClearControl(bot, 'sprint');
        const movedGoal = !lastGoalPos || ent.position.distanceTo(lastGoalPos) >= 2.2;
        if (!bot.pathfinder.goal || (movedGoal && now - lastGoalSet >= 650)) {
          lastGoalPos = ent.position.clone();
          lastGoalSet = now;
          bot.pathfinder.setGoal(new GoalNear(Math.floor(ent.position.x), Math.floor(ent.position.y), Math.floor(ent.position.z), 2), false);
        }
        await sleep(180);
      }
    }
  } finally {
    stopPathfinder(bot);
    for (const c of ['forward', 'sprint', 'jump', 'left', 'right']) safeClearControl(bot, c);
  }

  if (killed && !shouldAbort()) {
    await sleep(220);
    await pickupNearbyDrops(bot, 7, shouldAbort);
  }
  return killed;
}

export async function fillWaterBucket(bot) {
  if (countItems(bot, 'water_bucket') > 0 || countItems(bot, 'bucket') === 0) return false;
  const water = bot.findBlock({ matching: b => b?.name === 'water' && b.metadata === 0, maxDistance: 20 });
  if (!water) return false;
  try {
    const ok = await moveToWithRecovery(bot, water.position, 2.8, 6000);
    if (!ok) return false;
    const bucket = bot.inventory.items().find(i => i.name === 'bucket');
    if (!bucket) return false;
    await bot.equip(bucket, 'hand');
    await bot.lookAt(water.position.offset(0.5, 0.5, 0.5), true);
    bot.activateItem();
    bot.emit('botLog', 'Filled water bucket');
    return true;
  } catch { stopPathfinder(bot); return false; }
}

function findBestLog(bot, maxDist = 32) {
  const coords = bot.findBlocks({ matching: b => LOG_NAMES.has(b?.name), maxDistance: maxDist, count: 24 });
  const cands = [];
  for (const p of coords) {
    const b = bot.blockAt(p);
    if (b && isSafeToMine(bot, b)) cands.push(b);
  }
  if (!cands.length) return null;
  const botY = bot.entity.position.y;
  cands.sort((a, b) => {
    const aScore = bot.entity.position.distanceTo(a.position) + Math.max(0, a.position.y - botY - 1) * 3;
    const bScore = bot.entity.position.distanceTo(b.position) + Math.max(0, b.position.y - botY - 1) * 3;
    return aScore - bScore;
  });
  return cands[0];
}

export async function mineNextResource(bot, { shouldAbort = () => false, gearGoal = 'none' } = {}) {
  if (shouldAbort() || !bot.entity) return false;
  const wood = countItems(bot, i => LOG_NAMES.has(i.name)) * 4 + countItems(bot, i => PLANK_NAMES.has(i.name));
  const hasAnyPick = hasToolTier(bot, 'pickaxe', 1);
  const hasStonePick = hasToolTier(bot, 'pickaxe', 3);
  const hasIronPick = hasToolTier(bot, 'pickaxe', 4);
  const needsIron = !hasIronPick || !hasToolTier(bot, 'sword', 4) || !hasArmorSlot(bot, 'chestplate', 4) ||
    (countItems(bot, 'shield') === 0 && bot.inventory?.slots?.[45]?.name !== 'shield');

  const find = (fn, dist = 26) => bot.findBlock({ matching: b => Boolean(b && fn(b) && isSafeToMine(bot, b)), maxDistance: dist });

  if ((gearGoal === 'boat' && !hasBoat(bot) && wood < 8) || wood < (!hasBoat(bot) ? 16 : 12)) {
    const log = findBestLog(bot, 32);
    if (log) return collectOne(bot, log, shouldAbort);
  }
  if (hasAnyPick && !hasStonePick && countItems(bot, 'cobblestone') < 16) {
    const st = find(b => b.name === 'stone' || b.name === 'cobblestone', 24);
    if (st) return collectOne(bot, st, shouldAbort);
  }
  if (countItems(bot, FOOD_REGEX) < (gearGoal === 'food' ? 6 : 4)) {
    if (await huntFood(bot, shouldAbort)) return true;
  }
  if (shouldAbort()) return false;
  if (hasIronPick) {
    const dia = find(b => b.name === 'diamond_ore' || b.name === 'deepslate_diamond_ore', 22);
    if (dia) return collectOne(bot, dia, shouldAbort);
  }
  if (hasStonePick && needsIron && countItems(bot, 'raw_iron') + countItems(bot, 'iron_ingot') < 24) {
    const ir = find(b => b.name === 'iron_ore' || b.name === 'deepslate_iron_ore', 28);
    if (ir) return collectOne(bot, ir, shouldAbort);
  }
  if (hasStonePick && countItems(bot, 'coal') < 4) {
    const co = find(b => b.name === 'coal_ore' || b.name === 'deepslate_coal_ore', 24);
    if (co) return collectOne(bot, co, shouldAbort);
  }
  if (hasAnyPick && (countItems(bot, 'cobblestone') < 18 || countScaffoldBlocks(bot) < 20)) {
    const st = find(b => /^(stone|cobblestone|deepslate|cobbled_deepslate)$/.test(b.name), 22);
    if (st) return collectOne(bot, st, shouldAbort);
  }
  return false;
}
