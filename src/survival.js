import { COOKED_FOOD_REGEX, FOOD_REGEX, UP, bestItem, findItems, getGearStatus, isHazardBlock, recordBotBlockEdit, safeClearControl, sleep } from './utils.js';

export function createSurvivalController(bot, { onStatus = () => {} } = {}) {
  let alive = true, clutching = false, eating = false, fallY = null, lastArmor = 0, lastShield = 0, lastEat = 0;

  async function maybeEatSafely(force = false) {
    if (!alive || eating || !bot.entity) return false;
    const hp = bot.health ?? 20, food = bot.food ?? 20;
    if (!force && food >= 16 && hp >= 15) return false;
    if (food >= 20 && hp >= 18) return false;
    if (Date.now() - lastEat < 2000) return false;

    const foodItem = findItems(bot, COOKED_FOOD_REGEX)[0] || findItems(bot, FOOD_REGEX)[0];
    if (!foodItem) return false;

    eating = true;
    lastEat = Date.now();
    try {
      await bot.equip(foodItem, 'hand');
      await Promise.race([bot.consume(), sleep(2600)]);
      return true;
    } catch {
      try { bot.deactivateItem(); } catch {}
      return false;
    } finally {
      eating = false;
    }
  }

  async function tryMlg() {
    if (!alive || clutching || eating || !bot.entity) return;
    const wb = findItems(bot, 'water_bucket')[0];
    if (!wb) return;
    let land = null;
    for (let dy = 1; dy <= 4; dy++) {
      const b = bot.blockAt(bot.entity.position.offset(0, -dy, 0));
      if (b?.boundingBox === 'block') { land = b; break; }
    }
    if (!land) return;
    clutching = true;
    try {
      await bot.equip(wb, 'hand');
      await bot.lookAt(land.position.offset(0.5, 1, 0.5), false);
      bot.activateItem();
      recordBotBlockEdit(bot, land.position.plus(UP));
      onStatus('MLG water clutch!');
      setTimeout(async () => {
        try {
          const empty = alive && bot.entity && findItems(bot, 'bucket')[0];
          if (empty) { await bot.equip(empty, 'hand'); await bot.lookAt(land.position.offset(0.5, 1, 0.5), false); bot.activateItem(); }
        } catch {} finally { clutching = false; }
      }, 650);
    } catch { clutching = false; }
  }

  bot.on?.('physicsTick', () => {
    if (!alive || !bot.entity) return;
    const pos = bot.entity.position;
    if (bot.entity.onGround || bot.entity.isInWater) fallY = null;
    else {
      if (fallY === null) fallY = pos.y;
      if (fallY - pos.y >= 4.5 && (bot.entity.velocity?.y ?? 0) < -0.45) tryMlg().catch(() => {});
    }
    if (isHazardBlock(bot.blockAt(pos))) {
      bot.setControlState('jump', true); bot.setControlState('sprint', true);
      setTimeout(() => { if (alive) safeClearControl(bot, 'jump'); }, 200);
    }
  });

  async function maintainEquipment() {
    if (!alive || !bot.entity || eating) return;
    const now = Date.now();
    if (now - lastArmor > 5000) { lastArmor = now; await bot.armorManager?.equipAll?.().catch(() => {}); }
    if (now - lastShield > 3500 && bot.inventory?.slots?.[45]?.name !== 'shield') {
      lastShield = now;
      const sh = findItems(bot, 'shield')[0];
      if (sh) await bot.equip(sh, 'off-hand').catch(() => {});
    }
  }

  function getGearSummary() {
    const g = getGearStatus(bot);
    return `Score ${g.gearScore}/100 | Wpn:${g.sword !== 'none' ? g.sword : g.axe} | Pick:${g.pick} | Armor:${g.armorPieces}/4 | Shld:${g.hasShield ? 'Y' : 'N'} | Boat:${g.hasBoat ? 'Y' : 'N'} | MLG:${g.hasWater ? 'Y' : 'N'} | Food:${g.foodCount}`;
  }

  return { maybeEatSafely, maintainEquipment, getGearSummary, get isEating() { return eating; }, destroy() { alive = false; } };
}