import { UP, findItems, getGearStatus, isHazardBlock, recordBotBlockEdit, safeClearControl } from './utils.js';

export function createSurvivalController(bot, { onStatus = () => {} } = {}) {
  let alive = true, clutching = false, fallY = null, lastArmor = 0, lastShield = 0;

  function configureAutoEat() {
    try {
      if (!bot.autoEat) return;
      const opts = {
        offhand: false, priority: 'saturation', minHunger: 15, minHealth: 14, strictErrors: false,
        bannedFood: ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'suspicious_stew']
      };
      if (typeof bot.autoEat.setOpts === 'function') bot.autoEat.setOpts(opts);
      else bot.autoEat.options = { ...(bot.autoEat.options || {}), ...opts };
      bot.autoEat.enableAuto?.();
    } catch {}
  }

  async function tryMlg() {
    if (!alive || clutching || !bot.entity) return;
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
      await bot.lookAt(land.position.offset(0.5, 1, 0.5), true);
      bot.activateItem();
      recordBotBlockEdit(bot, land.position.plus(UP));
      onStatus('MLG water clutch!');
      setTimeout(async () => {
        try {
          const empty = alive && bot.entity && findItems(bot, 'bucket')[0];
          if (empty) { await bot.equip(empty, 'hand'); await bot.lookAt(land.position.offset(0.5, 1, 0.5), true); bot.activateItem(); }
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
    if (!alive || !bot.entity) return;
    const now = Date.now();
    if (now - lastArmor > 4000) { lastArmor = now; await bot.armorManager?.equipAll?.().catch(() => {}); }
    if (now - lastShield > 3000 && !bot.autoEat?.isEating && bot.inventory?.slots?.[45]?.name !== 'shield') {
      lastShield = now;
      const sh = findItems(bot, 'shield')[0];
      if (sh) await bot.equip(sh, 'off-hand').catch(() => {});
    }
  }

  function getGearSummary() {
    const g = getGearStatus(bot);
    return `Score ${g.gearScore}/100 | Wpn:${g.sword !== 'none' ? g.sword : g.axe} | Pick:${g.pick} | Armor:${g.armorPieces}/4 | Shld:${g.hasShield ? 'Y' : 'N'} | Boat:${g.hasBoat ? 'Y' : 'N'} | MLG:${g.hasWater ? 'Y' : 'N'} | Food:${g.foodCount}`;
  }

  return { configureAutoEat, maintainEquipment, getGearSummary, destroy() { alive = false; } };
}