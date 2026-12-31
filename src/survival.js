import { Vec3 } from 'vec3';
import {
  UP,
  countItems,
  findItems,
  getGearStatus,
  isHazardBlock,
  recordBotBlockEdit,
  safeClearControl,
  sleep
} from './utils.js';

export function createSurvivalController(bot, { onStatus = () => {} } = {}) {
  let clutchInProgress = false;
  let fallStartY = null;
  let lastArmorCheckAt = 0;
  let lastShieldCheckAt = 0;

  // Configure autoEat so it NEVER clobbers the offhand shield (slot 45)
  function configureAutoEat() {
    try {
      if (!bot.autoEat) return;
      const opts = {
        offhand: false,
        priority: 'saturation',
        minHunger: 15,
        minHealth: 14,
        strictErrors: false,
        bannedFood: [
          'rotten_flesh',
          'spider_eye',
          'poisonous_potato',
          'pufferfish',
          'chorus_fruit',
          'suspicious_stew'
        ]
      };
      if (typeof bot.autoEat.setOpts === 'function') {
        bot.autoEat.setOpts(opts);
      } else {
        bot.autoEat.options = { ...(bot.autoEat.options || {}), ...opts };
      }
      bot.autoEat.enableAuto?.();
    } catch {}
  }

  // MLG Water Bucket Clutch on falls > 4.5 blocks
  async function tryMlgWaterClutch() {
    if (clutchInProgress || !bot.entity) return;
    const waterBucket = findItems(bot, 'water_bucket')[0];
    if (!waterBucket) return;

    const pos = bot.entity.position;
    // Look 1-4 blocks below feet for solid landing block
    let landingBlock = null;
    for (let dy = 1; dy <= 4; dy++) {
      const b = bot.blockAt(pos.offset(0, -dy, 0));
      if (b && b.boundingBox === 'block') {
        landingBlock = b;
        break;
      }
    }
    if (!landingBlock) return;

    clutchInProgress = true;
    try {
      await bot.equip(waterBucket, 'hand');
      await bot.lookAt(landingBlock.position.offset(0.5, 1.0, 0.5), true);
      bot.activateItem();
      recordBotBlockEdit(bot, landingBlock.position.plus(UP));
      onStatus('MLG water clutch!');

      // Reclaim water bucket shortly after landing safely
      setTimeout(async () => {
        try {
          const empty = findItems(bot, 'bucket')[0];
          if (empty && bot.entity) {
            await bot.equip(empty, 'hand');
            await bot.lookAt(landingBlock.position.offset(0.5, 1.0, 0.5), true);
            bot.activateItem();
          }
        } catch {} finally {
          clutchInProgress = false;
        }
      }, 650);
    } catch {
      clutchInProgress = false;
    }
  }

  // Physics-tick safety watcher: fall clutch + lava/fire escape
  bot.on?.('physicsTick', () => {
    if (!bot.entity) return;
    const pos = bot.entity.position;

    if (bot.entity.onGround || bot.entity.isInWater) {
      fallStartY = null;
    } else {
      if (fallStartY === null) fallStartY = pos.y;
      const fallen = fallStartY - pos.y;
      if (fallen >= 4.5 && (bot.entity.velocity?.y ?? 0) < -0.45) {
        tryMlgWaterClutch().catch(() => {});
      }
    }

    // Immediate lava/fire jump-out
    const feetBlock = bot.blockAt(pos);
    if (isHazardBlock(feetBlock)) {
      bot.setControlState('jump', true);
      bot.setControlState('sprint', true);
      setTimeout(() => safeClearControl(bot, 'jump'), 200);
    }
  });

  async function maintainEquipment() {
    const now = Date.now();
    if (now - lastArmorCheckAt > 4000) {
      lastArmorCheckAt = now;
      try {
        await bot.armorManager?.equipAll?.();
      } catch {}
    }

    // Keep shield in offhand (slot 45) whenever we own one and aren't currently eating
    if (now - lastShieldCheckAt > 3000 && !bot.autoEat?.isEating) {
      lastShieldCheckAt = now;
      const offhand = bot.inventory?.slots?.[45];
      if (offhand?.name !== 'shield') {
        const shield = findItems(bot, 'shield')[0];
        if (shield) {
          await bot.equip(shield, 'off-hand').catch(() => {});
        }
      }
    }
  }

  function getGearSummary() {
    const g = getGearStatus(bot);
    const parts = [
      `Score ${g.gearScore}/100`,
      `Wpn:${g.sword !== 'none' ? g.sword : g.axe}`,
      `Pick:${g.pick}`,
      `Armor:${g.armorPieces}/4`,
      g.hasShield ? 'Shield:YES' : 'Shield:NO',
      g.hasBoat ? 'Boat:YES' : 'Boat:NO',
      g.hasWater ? 'MLG:YES' : 'MLG:NO',
      `Food:${g.foodCount}(${g.cookedFood}ck)`,
      `Blk:${g.blocksCount}`
    ];
    return parts.join(' | ');
  }

  return {
    configureAutoEat,
    maintainEquipment,
    getGearSummary,
    getGearStatus: () => getGearStatus(bot)
  };
}