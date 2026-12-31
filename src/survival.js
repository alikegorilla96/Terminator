import {
  UP,
  FOOD_REGEX,
  findItems,
  hasFood,
  sleep
} from './utils.js';
import { craftAvailable, smeltAvailable } from './crafting.js';
import { fillWaterBucket, mineNextResource, pickupNearbyDrops } from './mining.js';

export function installSurvival(bot, { collectBlock }) {
  let clutching = false;
  let gathering = false;
  let lastClutch = 0;
  let fallStartY = null;

  bot.on('health', () => {
    if (bot.health === 0) {
      fallStartY = null;
      bot.pathfinder?.setGoal(null);
    }
  });

  // Fixed MLG water clutch & lava extinguish on physicsTick
  bot.on('physicsTick', async () => {
    if (!bot.entity) return;

    const pos = bot.entity.position;
    const vy = bot.entity.velocity?.y ?? 0;

    // Track fall height accurately from the apex of the fall
    if (bot.entity.onGround || bot.entity.isInWater) {
      fallStartY = null;
    } else if (vy < -0.1) {
      if (fallStartY === null || pos.y > fallStartY) {
        fallStartY = pos.y;
      }
    }

    if (clutching || Date.now() - lastClutch < 1500) return;

    const bucket = findItems(bot, 'water_bucket')[0];
    if (!bucket) return;

    // Case A: Extinguish self if in lava
    if (bot.entity.isInLava) {
      await performWaterClutch(bot, bucket, pos, 1);
      return;
    }

    // Case B: Falling from >= 3.5 blocks and approaching solid ground (1..3.5 blocks below)
    if (vy >= -0.45 || fallStartY === null) return;
    const fallenSoFar = fallStartY - pos.y;
    if (fallenSoFar < 3.0) return;

    let distToGround = null;
    for (let dy = 1; dy <= 4; dy++) {
      const b = bot.blockAt(pos.offset(0, -dy, 0));
      if (b && b.boundingBox === 'block') {
        distToGround = dy;
        break;
      }
      if (b && b.name === 'water') {
        // Already landing in water, no need to clutch
        return;
      }
    }
    if (distToGround === null || distToGround > 3) return;

    await performWaterClutch(bot, bucket, pos, distToGround);
  });

  async function performWaterClutch(botInstance, bucket, pos, distToGround) {
    clutching = true;
    lastClutch = Date.now();
    try {
      await botInstance.equip(bucket, 'hand');
      // Straight down in Mineflayer is -Math.PI / 2 (positive is straight up!)
      await botInstance.look(botInstance.entity.yaw, -Math.PI / 2, true);
      const ground = botInstance.blockAt(pos.offset(0, -distToGround, 0));
      if (ground && ground.boundingBox === 'block') {
        await botInstance.placeBlock(ground, UP).catch(() => botInstance.activateItem());
      } else {
        botInstance.activateItem();
      }
      botInstance.emit('botLog', 'Executed MLG water clutch!');
      await sleep(450);

      // Pick the water back up once safe
      const emptyBucket = findItems(botInstance, 'bucket')[0];
      if (emptyBucket) {
        await botInstance.equip(emptyBucket, 'hand');
        await botInstance.look(botInstance.entity.yaw, -Math.PI / 2, true);
        const water = botInstance.findBlock({ matching: b => b.name === 'water', maxDistance: 4 });
        if (water) {
          await botInstance.lookAt(water.position.offset(0.5, 0.5, 0.5), true);
          botInstance.activateItem();
        }
      }
    } catch (err) {
      botInstance.emit('botLog', `Water clutch failed: ${err.message}`);
    } finally {
      fallStartY = null;
      clutching = false;
    }
  }

  bot.on('spawn', () => {
    fallStartY = null;
    try { bot.autoEat?.enableAuto?.(); } catch {}
    bot.armorManager?.equipAll?.().catch(() => {});
  });

  async function equipOffhandShield() {
    const offhand = bot.inventory?.slots?.[45];
    if (offhand?.name === 'shield') return;
    const shield = findItems(bot, 'shield')[0];
    if (shield) {
      await bot.equip(shield, 'off-hand').catch(() => {});
    }
  }

  async function eatIfNeeded() {
    if (!hasFood(bot)) return false;
    if (bot.food >= 18 && bot.health >= 16) return false;
    try {
      if (bot.autoEat?.eat) {
        await bot.autoEat.eat();
        return true;
      }
      const food = findItems(bot, FOOD_REGEX)[0];
      if (!food) return false;
      await bot.equip(food, 'hand');
      await bot.consume();
      return true;
    } catch {
      return false;
    }
  }

  async function gather({ shouldAbort = () => false } = {}) {
    if (gathering || !bot.entity || bot.health <= 0) return false;
    gathering = true;
    try {
      await equipOffhandShield();
      bot.armorManager?.equipAll?.().catch(() => {});

      if (shouldAbort()) return false;

      // 1. Always craft first so gathered logs/cobble/iron immediately turn into tools & armor
      const crafted = await craftAvailable(bot);
      if (crafted || shouldAbort()) return true;

      // 2. Smelt raw iron or raw meat if we have a furnace and fuel
      const smelted = await smeltAvailable(bot, shouldAbort);
      if (smelted || shouldAbort()) return true;

      // 3. Fill empty bucket with water if nearby
      const filled = await fillWaterBucket(bot);
      if (filled || shouldAbort()) return true;

      // 4. Pick up any nearby dropped items first
      await pickupNearbyDrops(bot, 6);
      if (shouldAbort()) return false;

      // 5. Mine / chop / hunt the next needed resource
      return await mineNextResource(bot, { collectBlock });
    } catch (err) {
      bot.emit('botLog', `Gather error: ${err.message}`);
      return false;
    } finally {
      gathering = false;
    }
  }

  function getGearSummary() {
    const sword = findItems(bot, /_sword$/)[0]?.name || 'none';
    const axe = findItems(bot, /_axe$/)[0]?.name || 'none';
    const pick = findItems(bot, /_pickaxe$/)[0]?.name || 'none';
    const hasShield = Boolean(findItems(bot, 'shield')[0] || bot.inventory?.slots?.[45]?.name === 'shield');
    const hasWater = findItems(bot, 'water_bucket').length > 0;
    const foodCount = findItems(bot, FOOD_REGEX).reduce((n, i) => n + i.count, 0);
    return `HP ${Math.round(bot.health)}/20 | Food ${Math.round(bot.food)}/20 (${foodCount} items) | ${sword}, ${axe}, ${pick} | Shield:${hasShield ? 'Y' : 'N'} Water:${hasWater ? 'Y' : 'N'}`;
  }

  return {
    gather,
    eatIfNeeded,
    equipOffhandShield,
    getGearSummary,
    get isClutching() { return clutching; }
  };
}
