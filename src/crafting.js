import pathfinderApi from 'mineflayer-pathfinder';
import {
  LOG_TO_PLANKS,
  PLANK_NAMES,
  PLANK_TO_BOAT,
  WOOD_SPECIES,
  RAW_MEAT_REGEX,
  FUEL_PRIORITY,
  bestItem,
  countItems,
  equipBestToolForBlock,
  findItems,
  hasBoat,
  itemScore,
  placeItemNearBot,
  recordBotBlockEdit,
  sleep
} from './utils.js';

const { GoalNear } = pathfinderApi.goals;

const INVENTORY_2X2_RECIPES = new Set([
  'stick',
  'crafting_table',
  'torch',
  ...PLANK_NAMES
]);

export function hasToolTier(bot, toolSuffix, minRank) {
  const best = bestItem(bot, new RegExp(`_${toolSuffix}$`));
  return best ? itemScore(best.name) >= minRank : false;
}

export function hasArmorSlot(bot, slotName, minRank) {
  const invBest = bestItem(bot, new RegExp(`_${slotName}$`));
  if (invBest && itemScore(invBest.name) >= minRank) return true;
  const equipped = (bot.entity?.equipment || []).find(
    e => e && new RegExp(`_${slotName}$`).test(e.name)
  );
  return equipped ? itemScore(equipped.name) >= minRank : false;
}

/**
 * Safely finds a wood species that has >= 5 matching planks (or logs+planks >= 5)
 * so mixed wood types never break Java Edition boat crafting.
 */
export function findCraftableBoatPlan(bot) {
  for (const wood of WOOD_SPECIES) {
    const plankName = `${wood}_planks`;
    const logName = `${wood}_log`;
    const boatName = PLANK_TO_BOAT[plankName];
    if (!boatName || !bot.registry?.itemsByName?.[boatName]) continue;
    const planks = countItems(bot, plankName);
    const logs = countItems(bot, logName);
    if (planks >= 5) {
      return { wood, plankName, logName, boatName, logsToConvert: 0 };
    }
    if (planks + logs * 4 >= 5) {
      return { wood, plankName, logName, boatName, logsToConvert: Math.ceil((5 - planks) / 4) };
    }
  }
  if (countItems(bot, 'bamboo_planks') >= 5 && bot.registry?.itemsByName?.bamboo_raft) {
    return { wood: 'bamboo', plankName: 'bamboo_planks', logName: 'bamboo_block', boatName: 'bamboo_raft', logsToConvert: 0 };
  }
  return null;
}

async function moveNearBlock(bot, block, range = 3, timeoutMs = 7000) {
  if (!block || !bot.entity) return false;
  if (bot.entity.position.distanceTo(block.position) <= range + 0.5) return true;
  try {
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(block.position.x, block.position.y, block.position.z, range)),
      sleep(timeoutMs).then(() => { throw new Error('move timeout'); })
    ]);
    return bot.entity.position.distanceTo(block.position) <= range + 1.5;
  } catch {
    bot.pathfinder?.setGoal(null);
    return bot.entity.position.distanceTo(block.position) <= 4.5;
  }
}

export async function ensureCraftingTable(bot) {
  let table = bot.findBlock({
    matching: b => b?.name === 'crafting_table',
    maxDistance: 16
  });
  if (table) {
    const reached = await moveNearBlock(bot, table, 3);
    return reached ? table : null;
  }
  if (countItems(bot, 'crafting_table') > 0) {
    table = await placeItemNearBot(bot, 'crafting_table');
    if (table) {
      await moveNearBlock(bot, table, 3);
      return table;
    }
  }
  return null;
}

/**
 * Timeout-wrapped bot.craft with post-craft inventory delta verification
 * (works around Mineflayer 1.21.x #3906 updateSlot:0 hang on 3x3 tables).
 */
async function safeCraft(bot, recipe, count, tableArg, expectedItemId, timeoutMs = 6000) {
  const before = bot.inventory?.count?.(expectedItemId) ?? 0;
  let timer;
  try {
    await Promise.race([
      bot.craft(recipe, count, tableArg),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('craft timeout')), timeoutMs); })
    ]);
  } catch {
    if (bot.currentWindow) {
      try { bot.closeWindow(bot.currentWindow); } catch {}
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
  const after = bot.inventory?.count?.(expectedItemId) ?? 0;
  return after > before;
}

export async function craftPlanksFromLogs(bot, targetPlanks = 12, preferredLogName = null) {
  const currentPlanks = countItems(bot, i => PLANK_NAMES.has(i.name));
  if (!preferredLogName && currentPlanks >= targetPlanks) return false;

  const logs = findItems(bot, i => Object.prototype.hasOwnProperty.call(LOG_TO_PLANKS, i.name));
  if (preferredLogName) {
    logs.sort((a, b) => (a.name === preferredLogName ? -1 : b.name === preferredLogName ? 1 : 0));
  }

  for (const log of logs) {
    if (preferredLogName && log.name !== preferredLogName) continue;
    const plankName = LOG_TO_PLANKS[log.name];
    const plankDef = bot.registry?.itemsByName?.[plankName];
    if (!plankDef) continue;
    const recipes = bot.recipesFor(plankDef.id, null, 1, null);
    if (recipes && recipes.length > 0) {
      const needed = preferredLogName ? Math.min(log.count, 2) : Math.min(log.count, Math.ceil((targetPlanks - currentPlanks) / 4));
      if (needed <= 0) continue;
      const ok = await safeCraft(bot, recipes[0], needed, null, plankDef.id, 4500);
      if (ok) {
        bot.emit('botLog', `Crafted ${needed * 4} ${plankName}`);
        return true;
      }
    }
  }
  return false;
}

async function tryCraftItem(bot, itemName, count = 1, table = null) {
  const itemDef = bot.registry?.itemsByName?.[itemName];
  if (!itemDef) return false;

  const needsTable = !INVENTORY_2X2_RECIPES.has(itemName);
  const tableArg = needsTable ? table : null;
  if (needsTable && !tableArg) return false;

  const recipes = bot.recipesFor(itemDef.id, null, 1, tableArg);
  if (!recipes || recipes.length === 0) return false;

  const ok = await safeCraft(bot, recipes[0], count, tableArg, itemDef.id, 6000);
  if (ok) {
    bot.emit('botLog', `Crafted ${count}x ${itemName}`);
  }
  return ok;
}

export async function craftAvailable(bot, { gearGoal = 'none' } = {}) {
  let craftedAny = false;

  // Step 1: Convert logs -> planks (preferring single-species logs if we need a boat)
  const boatPlan = !hasBoat(bot) ? findCraftableBoatPlan(bot) : null;
  if (boatPlan && boatPlan.logsToConvert > 0) {
    if (await craftPlanksFromLogs(bot, 16, boatPlan.logName)) craftedAny = true;
  } else if (await craftPlanksFromLogs(bot, !hasBoat(bot) ? 16 : 12)) {
    craftedAny = true;
  }

  if (countItems(bot, 'stick') < 4) {
    if (await tryCraftItem(bot, 'stick', 1, null)) craftedAny = true;
  }

  const nearbyTable = bot.findBlock({ matching: b => b?.name === 'crafting_table', maxDistance: 16 });
  if (!nearbyTable && countItems(bot, 'crafting_table') === 0) {
    if (await tryCraftItem(bot, 'crafting_table', 1, null)) craftedAny = true;
  }

  // Step 2: Check 3x3 items in Manhunt progression priority
  const desired3x3 = [];
  const readyBoat = !hasBoat(bot) ? findCraftableBoatPlan(bot) : null;

  if (gearGoal === 'boat' && readyBoat && readyBoat.logsToConvert === 0) {
    desired3x3.push([readyBoat.boatName, 1]);
  }

  // Diamond tier
  if (!hasToolTier(bot, 'sword', 5)) desired3x3.push(['diamond_sword', 1]);
  if (!hasToolTier(bot, 'pickaxe', 5)) desired3x3.push(['diamond_pickaxe', 1]);
  if (!hasToolTier(bot, 'axe', 5)) desired3x3.push(['diamond_axe', 1]);
  if (!hasArmorSlot(bot, 'chestplate', 5)) desired3x3.push(['diamond_chestplate', 1]);
  if (!hasArmorSlot(bot, 'leggings', 5)) desired3x3.push(['diamond_leggings', 1]);
  if (!hasArmorSlot(bot, 'helmet', 5)) desired3x3.push(['diamond_helmet', 1]);
  if (!hasArmorSlot(bot, 'boots', 5)) desired3x3.push(['diamond_boots', 1]);

  // Iron tier: Shield FIRST (only 1 iron!), then water bucket/sword/axe/pick/armor
  const hasShield = countItems(bot, 'shield') > 0 || bot.inventory?.slots?.[45]?.name === 'shield';
  if (!hasShield) desired3x3.push(['shield', 1]);
  if (!hasToolTier(bot, 'sword', 4)) desired3x3.push(['iron_sword', 1]);
  if (!hasToolTier(bot, 'axe', 4)) desired3x3.push(['iron_axe', 1]);
  if (countItems(bot, 'bucket') === 0 && countItems(bot, 'water_bucket') === 0) {
    desired3x3.push(['bucket', 1]);
  }
  if (!hasToolTier(bot, 'pickaxe', 4)) desired3x3.push(['iron_pickaxe', 1]);
  if (!hasArmorSlot(bot, 'chestplate', 4)) desired3x3.push(['iron_chestplate', 1]);
  if (!hasArmorSlot(bot, 'leggings', 4)) desired3x3.push(['iron_leggings', 1]);
  if (!hasArmorSlot(bot, 'helmet', 4)) desired3x3.push(['iron_helmet', 1]);
  if (!hasArmorSlot(bot, 'boots', 4)) desired3x3.push(['iron_boots', 1]);

  // Stone starter tier
  if (!hasToolTier(bot, 'pickaxe', 3)) desired3x3.push(['stone_pickaxe', 1]);
  if (!hasToolTier(bot, 'sword', 3)) desired3x3.push(['stone_sword', 1]);
  if (!hasToolTier(bot, 'axe', 3)) desired3x3.push(['stone_axe', 1]);

  const hasFurnaceNear = Boolean(bot.findBlock({ matching: b => b?.name === 'furnace' || b?.name === 'lit_furnace', maxDistance: 16 }));
  if (!hasFurnaceNear && countItems(bot, 'furnace') === 0 && countItems(bot, 'cobblestone') >= 8) {
    desired3x3.push(['furnace', 1]);
  }

  // Wood starter pickaxe (only if no pickaxe at all)
  if (!hasToolTier(bot, 'pickaxe', 1)) desired3x3.push(['wooden_pickaxe', 1]);

  // Boat from matching species planks once we have a pickaxe
  if (readyBoat && readyBoat.logsToConvert === 0 && gearGoal !== 'boat' && hasToolTier(bot, 'pickaxe', 1)) {
    desired3x3.push([readyBoat.boatName, 1]);
  }

  // Food & ranged utility
  if (countItems(bot, 'wheat') >= 3) desired3x3.push(['bread', 1]);
  if (countItems(bot, 'bow') === 0 && countItems(bot, 'string') >= 3) desired3x3.push(['bow', 1]);
  if (countItems(bot, 'arrow') < 16 && countItems(bot, 'flint') >= 1 && countItems(bot, 'feather') >= 1) {
    desired3x3.push(['arrow', 1]);
  }

  if (desired3x3.length === 0) return craftedAny;

  let table = null;
  for (const [name, count] of desired3x3) {
    const itemDef = bot.registry?.itemsByName?.[name];
    if (!itemDef) continue;

    const possible = bot.recipesFor(itemDef.id, null, 1, true);
    if (!possible || possible.length === 0) continue;

    if (!table) {
      table = await ensureCraftingTable(bot);
      if (!table) break;
    }

    try {
      const ok = await tryCraftItem(bot, name, count, table);
      if (ok) {
        craftedAny = true;
        bot.armorManager?.equipAll?.().catch(() => {});
        if (countItems(bot, 'stick') < 2) {
          await tryCraftItem(bot, 'stick', 1, null).catch(() => {});
        }
      }
    } catch {}
  }

  // Reclaim our crafting table if we placed it and have no table in inventory
  if (table && countItems(bot, 'crafting_table') === 0 && bot.canDigBlock(table)) {
    try {
      await equipBestToolForBlock(bot, table);
      recordBotBlockEdit(bot, table.position);
      await Promise.race([bot.dig(table), sleep(3000)]);
    } catch {}
  }

  return craftedAny;
}

/**
 * Smelts raw_iron or raw meat using wall-clock + outputItem() polling
 * (works around Mineflayer 1.20.4+/1.21.11 #4217 where furnace.fuel/progress stay 0).
 */
export async function smeltAvailable(bot, shouldAbort = () => false) {
  const rawIron = findItems(bot, 'raw_iron')[0];
  const rawMeat = findItems(bot, i => RAW_MEAT_REGEX.test(i.name))[0];
  const toSmelt = rawIron || rawMeat;
  if (!toSmelt) return false;

  const fuel = FUEL_PRIORITY.map(name => findItems(bot, name)[0]).find(Boolean);
  if (!fuel) return false;

  let furnaceBlock = bot.findBlock({ matching: b => b?.name === 'furnace' || b?.name === 'lit_furnace', maxDistance: 16 });
  if (!furnaceBlock) {
    if (countItems(bot, 'furnace') === 0) return false;
    furnaceBlock = await placeItemNearBot(bot, 'furnace');
  }
  if (!furnaceBlock) return false;

  const reached = await moveNearBlock(bot, furnaceBlock, 3);
  if (!reached || shouldAbort()) return false;

  let furnace;
  try {
    furnace = await Promise.race([
      bot.openFurnace(furnaceBlock),
      sleep(5000).then(() => { throw new Error('openFurnace timeout'); })
    ]);
    const amount = Math.min(toSmelt.count, 8);
    const fuelCount = fuel.name === 'coal' || fuel.name === 'charcoal'
      ? Math.max(1, Math.ceil(amount / 8))
      : Math.min(fuel.count, Math.max(1, Math.ceil(amount / 1.5)));

    await furnace.putFuel(fuel.type, null, fuelCount);
    await furnace.putInput(toSmelt.type, null, amount);
    bot.emit('botLog', `Smelting ${amount}x ${toSmelt.name} with ${fuel.name}`);

    // Wall-clock deadline (10s/item in standard furnace, capped at 26s per burst)
    const deadline = Date.now() + Math.min(26000, amount * 10200 + 2000);
    while (Date.now() < deadline) {
      if (shouldAbort()) break;
      await sleep(450);
      const output = furnace.outputItem();
      if (output && output.count >= amount) break;
      if (!furnace.inputItem() && output) break;
    }

    if (furnace.outputItem()) {
      await furnace.takeOutput().catch(() => {});
    }
    return true;
  } catch (err) {
    bot.emit('botLog', `Smelting failed: ${err.message}`);
    return false;
  } finally {
    try { furnace?.close(); } catch {}
  }
}
