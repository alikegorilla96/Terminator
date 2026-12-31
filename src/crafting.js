import pathfinderApi from 'mineflayer-pathfinder';
import {
  LOG_TO_PLANKS,
  PLANK_NAMES,
  RAW_MEAT_REGEX,
  FUEL_PRIORITY,
  bestItem,
  countItems,
  findItems,
  itemScore,
  placeItemNearBot,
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

async function moveNearBlock(bot, block, range = 3, timeoutMs = 8000) {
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
    matching: b => b.name === 'crafting_table',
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

export async function craftPlanksFromLogs(bot, targetPlanks = 8) {
  const currentPlanks = countItems(bot, i => PLANK_NAMES.has(i.name));
  if (currentPlanks >= targetPlanks) return false;

  const logs = findItems(bot, i => Object.prototype.hasOwnProperty.call(LOG_TO_PLANKS, i.name));
  for (const log of logs) {
    const plankName = LOG_TO_PLANKS[log.name];
    const plankDef = bot.registry?.itemsByName?.[plankName];
    if (!plankDef) continue;
    const recipes = bot.recipesFor(plankDef.id, null, 1, null);
    if (recipes && recipes.length > 0) {
      const craftsNeeded = Math.min(log.count, Math.ceil((targetPlanks - currentPlanks) / 4));
      await bot.craft(recipes[0], craftsNeeded, null);
      bot.emit('botLog', `Crafted ${craftsNeeded * 4} ${plankName}`);
      return true;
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

  await bot.craft(recipes[0], count, tableArg);
  bot.emit('botLog', `Crafted ${count}x ${itemName}`);
  return true;
}

export async function craftAvailable(bot) {
  let craftedAny = false;

  // Step 1: Always keep planks, sticks, and a crafting table ready (2x2 grid)
  if (await craftPlanksFromLogs(bot, 12)) craftedAny = true;

  if (countItems(bot, 'stick') < 4) {
    if (await tryCraftItem(bot, 'stick', 1, null)) craftedAny = true;
  }

  const nearbyTable = bot.findBlock({ matching: b => b.name === 'crafting_table', maxDistance: 16 });
  if (!nearbyTable && countItems(bot, 'crafting_table') === 0) {
    if (await tryCraftItem(bot, 'crafting_table', 1, null)) craftedAny = true;
  }

  // Step 2: Check what 3x3 items we want next in Manhunt progression order
  const desired3x3 = [];

  // Diamond tier (if bot finds diamonds)
  if (!hasToolTier(bot, 'sword', 5)) desired3x3.push(['diamond_sword', 1]);
  if (!hasToolTier(bot, 'pickaxe', 5)) desired3x3.push(['diamond_pickaxe', 1]);
  if (!hasToolTier(bot, 'axe', 5)) desired3x3.push(['diamond_axe', 1]);
  if (!hasArmorSlot(bot, 'chestplate', 5)) desired3x3.push(['diamond_chestplate', 1]);
  if (!hasArmorSlot(bot, 'leggings', 5)) desired3x3.push(['diamond_leggings', 1]);
  if (!hasArmorSlot(bot, 'helmet', 5)) desired3x3.push(['diamond_helmet', 1]);
  if (!hasArmorSlot(bot, 'boots', 5)) desired3x3.push(['diamond_boots', 1]);

  // Iron tier (core Manhunt loadout)
  if (!hasToolTier(bot, 'pickaxe', 4)) desired3x3.push(['iron_pickaxe', 1]);
  if (countItems(bot, 'shield') === 0 && !bot.entity?.equipment?.some(e => e?.name === 'shield')) {
    desired3x3.push(['shield', 1]);
  }
  if (!hasToolTier(bot, 'sword', 4)) desired3x3.push(['iron_sword', 1]);
  if (!hasToolTier(bot, 'axe', 4)) desired3x3.push(['iron_axe', 1]);
  if (countItems(bot, 'bucket') === 0 && countItems(bot, 'water_bucket') === 0) {
    desired3x3.push(['bucket', 1]);
  }
  if (!hasArmorSlot(bot, 'chestplate', 4)) desired3x3.push(['iron_chestplate', 1]);
  if (!hasArmorSlot(bot, 'leggings', 4)) desired3x3.push(['iron_leggings', 1]);
  if (!hasArmorSlot(bot, 'helmet', 4)) desired3x3.push(['iron_helmet', 1]);
  if (!hasArmorSlot(bot, 'boots', 4)) desired3x3.push(['iron_boots', 1]);

  // Stone tier
  if (!hasToolTier(bot, 'pickaxe', 3)) desired3x3.push(['stone_pickaxe', 1]);
  if (!hasToolTier(bot, 'axe', 3)) desired3x3.push(['stone_axe', 1]);
  if (!hasToolTier(bot, 'sword', 3)) desired3x3.push(['stone_sword', 1]);

  const hasFurnaceNear = Boolean(bot.findBlock({ matching: b => b.name === 'furnace', maxDistance: 16 }));
  if (!hasFurnaceNear && countItems(bot, 'furnace') === 0 && countItems(bot, 'cobblestone') >= 8) {
    desired3x3.push(['furnace', 1]);
  }

  // Wood starter tier (only if no pickaxe at all)
  if (!hasToolTier(bot, 'pickaxe', 1)) desired3x3.push(['wooden_pickaxe', 1]);

  // Utility & food
  if (countItems(bot, 'wheat') >= 3) desired3x3.push(['bread', 1]);
  if (countItems(bot, 'bow') === 0 && countItems(bot, 'string') >= 3) desired3x3.push(['bow', 1]);
  if (countItems(bot, 'arrow') < 16 && countItems(bot, 'flint') >= 1 && countItems(bot, 'feather') >= 1) {
    desired3x3.push(['arrow', 1]);
  }

  if (desired3x3.length === 0) return craftedAny;

  // Only place/walk to a crafting table once we confirm at least one 3x3 recipe is craftable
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
    } catch {
      // Recipe failed (e.g. inventory shifted); continue to next item
    }
  }

  return craftedAny;
}

export async function smeltAvailable(bot, shouldAbort = () => false) {
  const rawIron = findItems(bot, 'raw_iron')[0];
  const rawMeat = findItems(bot, i => RAW_MEAT_REGEX.test(i.name))[0];
  const toSmelt = rawIron || rawMeat;
  if (!toSmelt) return false;

  const fuel = FUEL_PRIORITY.map(name => findItems(bot, name)[0]).find(Boolean);
  if (!fuel) return false;

  let furnaceBlock = bot.findBlock({ matching: b => b.name === 'furnace' || b.name === 'lit_furnace', maxDistance: 16 });
  if (!furnaceBlock) {
    if (countItems(bot, 'furnace') === 0) return false;
    furnaceBlock = await placeItemNearBot(bot, 'furnace');
  }
  if (!furnaceBlock) return false;

  const reached = await moveNearBlock(bot, furnaceBlock, 3);
  if (!reached || shouldAbort()) return false;

  let furnace;
  try {
    furnace = await bot.openFurnace(furnaceBlock);
    const amount = Math.min(toSmelt.count, 8);
    const fuelCount = fuel.name === 'coal' || fuel.name === 'charcoal'
      ? Math.max(1, Math.ceil(amount / 8))
      : Math.min(fuel.count, Math.max(2, amount));

    await furnace.putFuel(fuel.type, null, fuelCount);
    await furnace.putInput(toSmelt.type, null, amount);
    bot.emit('botLog', `Smelting ${amount}x ${toSmelt.name} using ${fuel.name}`);

    const deadline = Date.now() + Math.min(30000, amount * 10500 + 2000);
    while (Date.now() < deadline) {
      if (shouldAbort()) break;
      await sleep(500);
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
