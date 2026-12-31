import pathfinderApi from 'mineflayer-pathfinder';
import {
  FUEL_PRIORITY, LOG_TO_PLANKS, PLANK_NAMES, PLANK_TO_BOAT, RAW_MEAT_REGEX, WOOD_SPECIES,
  bestItem, countItems, equipBestToolForBlock, findItems, hasBoat, itemScore,
  placeItemNearBot, recordBotBlockEdit, sleep, stopPathfinder
} from './utils.js';

const { GoalNear } = pathfinderApi.goals;
const INV_2X2 = new Set(['stick', 'crafting_table', 'torch', ...PLANK_NAMES]);

export const hasToolTier = (bot, suffix, minRank) => itemScore(bestItem(bot, new RegExp(`_${suffix}$`))?.name) >= minRank;

export function hasArmorSlot(bot, slot, minRank) {
  const rx = new RegExp(`_${slot}$`);
  const eq = (bot.entity?.equipment || []).find(e => e && rx.test(e.name));
  return itemScore(bestItem(bot, rx)?.name) >= minRank || itemScore(eq?.name) >= minRank;
}

export function findCraftableBoatPlan(bot) {
  for (const w of WOOD_SPECIES) {
    const plankName = `${w}_planks`, logName = `${w}_log`, boatName = PLANK_TO_BOAT[plankName];
    if (!boatName || !bot.registry?.itemsByName?.[boatName]) continue;
    const planks = countItems(bot, plankName), logs = countItems(bot, logName);
    if (planks >= 5) return { plankName, logName, boatName, logsToConvert: 0 };
    if (planks + logs * 4 >= 5) return { plankName, logName, boatName, logsToConvert: Math.ceil((5 - planks) / 4) };
  }
  return null;
}

async function moveNear(bot, block, range = 3, ms = 6000) {
  if (!block || !bot.entity) return false;
  if (bot.entity.position.distanceTo(block.position) <= range + 0.5) return true;
  try {
    await Promise.race([bot.pathfinder.goto(new GoalNear(block.position.x, block.position.y, block.position.z, range)), sleep(ms).then(() => { throw new Error('t'); })]);
    return bot.entity.position.distanceTo(block.position) <= range + 1.5;
  } catch {
    stopPathfinder(bot);
    return bot.entity.position.distanceTo(block.position) <= 4.5;
  }
}

async function safeCraft(bot, recipe, count, tableArg, itemId, ms = 5500) {
  if (bot.currentWindow && !tableArg) { try { bot.closeWindow(bot.currentWindow); } catch {} }
  const before = bot.inventory?.count?.(itemId) ?? 0;
  let t;
  try {
    await Promise.race([bot.craft(recipe, count, tableArg), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('t')), ms); })]);
  } catch {
    if (bot.currentWindow) try { bot.closeWindow(bot.currentWindow); } catch {}
  } finally { clearTimeout(t); }
  return (bot.inventory?.count?.(itemId) ?? 0) > before;
}

async function tryCraft(bot, name, count = 1, table = null) {
  const def = bot.registry?.itemsByName?.[name];
  if (!def) return false;
  const needsTable = !INV_2X2.has(name);
  if (needsTable && !table) return false;
  const r = bot.recipesFor(def.id, null, 1, needsTable ? table : null)?.[0];
  if (!r) return false;
  const ok = await safeCraft(bot, r, count, needsTable ? table : null, def.id);
  if (ok) bot.emit('botLog', `Crafted ${count}x ${name}`);
  return ok;
}

export async function craftAvailable(bot, { gearGoal = 'none' } = {}) {
  let crafted = false;
  const boatPlan = !hasBoat(bot) ? findCraftableBoatPlan(bot) : null;

  const planksNow = countItems(bot, i => PLANK_NAMES.has(i.name));
  const wantPlanks = !hasBoat(bot) ? 16 : 12;
  if (boatPlan?.logsToConvert > 0 || planksNow < wantPlanks) {
    const logs = findItems(bot, i => Object.prototype.hasOwnProperty.call(LOG_TO_PLANKS, i.name));
    if (boatPlan?.logName) logs.sort((a, b) => (a.name === boatPlan.logName ? -1 : b.name === boatPlan.logName ? 1 : 0));
    for (const log of logs) {
      const def = bot.registry?.itemsByName?.[LOG_TO_PLANKS[log.name]];
      const r = def && bot.recipesFor(def.id, null, 1, null)?.[0];
      if (!r) continue;
      const need = Math.min(log.count, Math.max(1, Math.ceil((wantPlanks - planksNow) / 4)));
      for (let i = 0; i < need; i++) {
        if (await safeCraft(bot, r, 1, null, def.id, 3500)) crafted = true;
        else break;
      }
      if (crafted) break;
    }
  }

  if (countItems(bot, 'stick') < 4 && await tryCraft(bot, 'stick', 1)) crafted = true;
  const nearTable = bot.findBlock({ matching: b => b?.name === 'crafting_table', maxDistance: 14 });
  if (!nearTable && countItems(bot, 'crafting_table') === 0 && await tryCraft(bot, 'crafting_table', 1)) crafted = true;

  const readyBoat = !hasBoat(bot) ? findCraftableBoatPlan(bot) : null;
  const hasShield = countItems(bot, 'shield') > 0 || bot.inventory?.slots?.[45]?.name === 'shield';
  const list = [];

  if (gearGoal === 'boat' && readyBoat?.logsToConvert === 0) list.push(readyBoat.boatName);
  for (const [mat, rank] of [['diamond', 5], ['iron', 4]]) {
    if (mat === 'iron' && !hasShield) list.push('shield');
    if (!hasToolTier(bot, 'sword', rank)) list.push(`${mat}_sword`);
    if (!hasToolTier(bot, 'axe', rank)) list.push(`${mat}_axe`);
    if (mat === 'iron' && countItems(bot, 'bucket') === 0 && countItems(bot, 'water_bucket') === 0) list.push('bucket');
    if (!hasToolTier(bot, 'pickaxe', rank)) list.push(`${mat}_pickaxe`);
    for (const slot of ['chestplate', 'leggings', 'helmet', 'boots']) {
      if (!hasArmorSlot(bot, slot, rank)) list.push(`${mat}_${slot}`);
    }
  }
  if (!hasToolTier(bot, 'pickaxe', 3)) list.push('stone_pickaxe');
  if (!hasToolTier(bot, 'sword', 3)) list.push('stone_sword');
  if (!hasToolTier(bot, 'axe', 3)) list.push('stone_axe');
  if (!bot.findBlock({ matching: b => b?.name === 'furnace' || b?.name === 'lit_furnace', maxDistance: 14 }) &&
      countItems(bot, 'furnace') === 0 && countItems(bot, 'cobblestone') >= 8) list.push('furnace');
  if (!hasToolTier(bot, 'pickaxe', 1)) list.push('wooden_pickaxe');
  if (readyBoat?.logsToConvert === 0 && gearGoal !== 'boat' && hasToolTier(bot, 'pickaxe', 1)) list.push(readyBoat.boatName);
  if (countItems(bot, 'wheat') >= 3) list.push('bread');

  let table = null;
  for (const name of list) {
    const def = bot.registry?.itemsByName?.[name];
    if (!def || !bot.recipesFor(def.id, null, 1, true)?.length) continue;
    if (!table) {
      table = bot.findBlock({ matching: b => b?.name === 'crafting_table', maxDistance: 14 }) || await placeItemNearBot(bot, 'crafting_table');
      if (!table || !(await moveNear(bot, table, 3))) break;
    }
    if (await tryCraft(bot, name, 1, table)) {
      crafted = true;
      bot.armorManager?.equipAll?.().catch(() => {});
      if (countItems(bot, 'stick') < 2) await tryCraft(bot, 'stick', 1);
    }
  }

  if (table && countItems(bot, 'crafting_table') === 0 && bot.canDigBlock(table)) {
    try { await equipBestToolForBlock(bot, table); recordBotBlockEdit(bot, table.position); await Promise.race([bot.dig(table, true), sleep(2500)]); } catch {}
  }
  return crafted;
}

export async function smeltAvailable(bot, shouldAbort = () => false) {
  const input = findItems(bot, 'raw_iron')[0] || findItems(bot, i => RAW_MEAT_REGEX.test(i.name))[0];
  const fuel = input && FUEL_PRIORITY.map(n => findItems(bot, n)[0]).find(Boolean);
  if (!input || !fuel) return false;

  let fb = bot.findBlock({ matching: b => b?.name === 'furnace' || b?.name === 'lit_furnace', maxDistance: 14 });
  if (!fb && countItems(bot, 'furnace') > 0) fb = await placeItemNearBot(bot, 'furnace');
  if (!fb || !(await moveNear(bot, fb, 3)) || shouldAbort()) return false;

  let furnace;
  try {
    furnace = await Promise.race([bot.openFurnace(fb), sleep(4500).then(() => { throw new Error('timeout'); })]);
    const amt = Math.min(input.count, 8);
    const fCnt = fuel.name === 'coal' || fuel.name === 'charcoal' ? Math.max(1, Math.ceil(amt / 8)) : Math.min(fuel.count, Math.max(1, Math.ceil(amt / 1.5)));
    await furnace.putFuel(fuel.type, null, fCnt);
    await furnace.putInput(input.type, null, amt);
    bot.emit('botLog', `Smelting ${amt}x ${input.name}`);
    const end = Date.now() + Math.min(25000, amt * 10200 + 2000);
    while (Date.now() < end && !shouldAbort()) {
      await sleep(450);
      const out = furnace.outputItem();
      if (out && (out.count >= amt || !furnace.inputItem())) break;
    }
    if (furnace.outputItem()) await furnace.takeOutput().catch(() => {});
    return true;
  } catch { return false; } finally { try { furnace?.close(); } catch {} }
}
