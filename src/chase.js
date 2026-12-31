import pathfinderApi from 'mineflayer-pathfinder';
import { UP, SCAFFOLD_NAMES, equipBestToolForBlock, findItems } from './utils.js';

const { GoalFollow, GoalNear } = pathfinderApi.goals;

const TRACK_TIMEOUT_MS = 25000;

export function forwardOffsetFromYaw(yaw, distance = 1.2) {
  // In Mineflayer: yaw = 0 faces -Z, positive yaw turns toward -X
  return {
    x: -Math.sin(yaw) * distance,
    z: -Math.cos(yaw) * distance
  };
}

export function installChase(bot, { logger = console } = {}) {
  let lastPos = null;
  let chasing = false;
  let currentTargetId = null;
  let lastKnownPos = null;
  let lastKnownTime = 0;
  let lastPortal = null;
  let pursuingCached = false;

  function follow(entity) {
    if (!entity?.position) return;
    lastKnownPos = entity.position.clone();
    lastKnownTime = Date.now();
    lastPortal = null;
    pursuingCached = false;

    // Avoid re-setting GoalFollow every tick when already chasing the same target
    if (chasing && currentTargetId === entity.id) return;
    chasing = true;
    currentTargetId = entity.id;
    bot.pathfinder.setGoal(new GoalFollow(entity, 1.5), true);
  }

  function pause() {
    chasing = false;
    currentTargetId = null;
  }

  function clearTracking() {
    lastKnownPos = null;
    lastKnownTime = 0;
    lastPortal = null;
    pursuingCached = false;
  }

  function stop() {
    chasing = false;
    currentTargetId = null;
    pursuingCached = false;
    bot.pathfinder?.setGoal(null);
  }

  function pursueLastKnown() {
    const dest = lastPortal || lastKnownPos;
    if (!dest || !bot.entity) return false;

    const expired = Date.now() - lastKnownTime > TRACK_TIMEOUT_MS;
    const arrived = bot.entity.position.distanceTo(dest) <= (lastPortal ? 1.2 : 3.0);
    if (expired || arrived) {
      logger.log(arrived ? 'Reached last known runner position.' : 'Last known runner position timed out.');
      clearTracking();
      stop();
      return false;
    }

    if (!pursuingCached) {
      pursuingCached = true;
      chasing = true;
      currentTargetId = null;
      const range = lastPortal ? 0 : 2;
      bot.pathfinder.setGoal(new GoalNear(dest.x, dest.y, dest.z, range), true);
    }
    return true;
  }

  async function stuckCheck() {
    if (!chasing || !bot.entity) return;
    const now = bot.entity.position;
    if (lastPos && now.distanceTo(lastPos) < 1.2) {
      const fwd = forwardOffsetFromYaw(bot.entity.yaw, 1.2);
      const headAhead = bot.blockAt(now.offset(fwd.x, 1, fwd.z));
      const feetAhead = bot.blockAt(now.offset(fwd.x, 0, fwd.z));
      const obstacle =
        (headAhead && headAhead.boundingBox === 'block' && bot.canDigBlock(headAhead) && headAhead) ||
        (feetAhead && feetAhead.boundingBox === 'block' && bot.canDigBlock(feetAhead) && feetAhead);

      if (obstacle) {
        await equipBestToolForBlock(bot, obstacle);
        await bot.dig(obstacle).catch(() => {});
      } else {
        const scaffold = findItems(bot, i => SCAFFOLD_NAMES.has(i.name))[0];
        const under = bot.blockAt(now.offset(0, -1, 0));
        if (scaffold && under && under.boundingBox === 'block') {
          try {
            await bot.equip(scaffold, 'hand');
            bot.setControlState('jump', true);
            await new Promise(r => setTimeout(r, 150));
            await bot.placeBlock(under, UP);
          } catch {} finally {
            try { bot.setControlState('jump', false); } catch {}
          }
        }
      }
    }
    lastPos = now.clone();
  }

  bot.on('entityGone', entity => {
    if (!entity || entity !== bot._trackedEntity || !entity.position) return;
    lastKnownPos = entity.position.clone();
    lastKnownTime = Date.now();
    pursuingCached = false;

    const portal = bot.findBlock({
      matching: b => b.name === 'nether_portal' || b.name === 'end_portal',
      maxDistance: 32,
      point: lastKnownPos
    });
    if (portal) {
      lastPortal = portal.position.clone();
      logger.log('Runner entered portal; following into', portal.name, lastPortal);
    } else {
      lastPortal = null;
      logger.log('Runner left tracking range; heading to last known position', lastKnownPos);
    }
  });

  // Reset portal tracking after dimension switch / respawn
  bot.on('spawn', () => {
    clearTracking();
  });

  const watchdog = setInterval(stuckCheck, 2500);
  watchdog.unref?.();

  return {
    follow,
    pause,
    stop,
    pursueLastKnown,
    clearTracking,
    setTarget(entity) { bot._trackedEntity = entity; },
    get lastPortal() { return lastPortal; },
    get lastKnownPos() { return lastKnownPos; },
    destroy() { clearInterval(watchdog); }
  };
}
