import pathfinderApi from 'mineflayer-pathfinder';
import { bestItem, findItems, safeClearControl, sleep } from './utils.js';

const { GoalFollow, GoalXZ } = pathfinderApi.goals;

export function isTargetBlocking(target) {
  if (!target) return false;
  const mainHand = target.equipment?.[0]?.name || '';
  const offHand = target.equipment?.[1]?.name || '';
  const holdsShield = mainHand === 'shield' || offHand === 'shield';
  if (!holdsShield) return false;

  // Java Edition LivingEntity metadata index 8 bit 0x01 = using item (blocking)
  const handFlags = target.metadata?.[8];
  if (typeof handFlags === 'number') {
    return (handFlags & 1) === 1;
  }
  return true;
}

export function computeBallisticAim(shooterPos, target) {
  const d = shooterPos.distanceTo(target.position);
  const flightTime = Math.min(1.5, d / 38);
  const vx = target.velocity?.x || 0;
  const vy = target.velocity?.y || 0;
  const vz = target.velocity?.z || 0;
  // Compensate for target movement and arrow gravity drop
  const gravityDrop = 0.006 * d * d + 0.05 * d;
  const targetCenterY = (target.height || 1.8) * 0.65;
  return target.position.offset(
    vx * flightTime * 10,
    targetCenterY + vy * flightTime * 4 + gravityDrop,
    vz * flightTime * 10
  );
}

/**
 * Picks the best combat target among multiple visible runners, respecting
 * LLM strategic focus while avoiding awkward ping-pong switching.
 */
export function selectBestTarget(bot, visibleRunners, { preferredName = null, currentTargetId = null } = {}) {
  if (!bot?.entity || !visibleRunners || visibleRunners.length === 0) return null;

  if (preferredName) {
    const pref = visibleRunners.find(
      r => r.username && r.username.toLowerCase() === preferredName.toLowerCase()
    );
    if (pref) {
      const prefDist = bot.entity.position.distanceTo(pref.position);
      const nearest = [...visibleRunners].sort(
        (a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
      )[0];
      const nearestDist = bot.entity.position.distanceTo(nearest.position);
      // Only override LLM focus if the other runner is right in our face while preferred is far
      if (prefDist <= nearestDist + 14 || nearestDist > 6) {
        return pref;
      }
    }
  }

  let best = null;
  let bestScore = Infinity;
  for (const runner of visibleRunners) {
    let score = bot.entity.position.distanceTo(runner.position);
    // Stickiness bonus so we finish a runner instead of ping-ponging between 2 friends
    if (currentTargetId && runner.id === currentTargetId) score -= 3.5;
    // Slight preference for unshielded target when distances are close
    if (isTargetBlocking(runner)) score += 2.0;
    if (score < bestScore) {
      bestScore = score;
      best = runner;
    }
  }
  return best;
}


const HOSTILE_MOBS = /^(zombie|husk|drowned|skeleton|stray|creeper|spider|cave_spider|pillager|vindicator|witch|enderman|blaze|wither_skeleton|piglin_brute|phantom)$/;

/**
 * Quick self-defense against nearby hostile mobs (backs off from creepers, swats others).
 * Returns true if the bot took defensive action this tick.
 */
export async function defendNearbyHostile(bot, { combat } = {}) {
  if (!bot?.entity) return false;
  const threats = Object.values(bot.entities || {}).filter(
    e => e && e.isValid && e.position && HOSTILE_MOBS.test(e.name || '') &&
      bot.entity.position.distanceTo(e.position) <= 4.5
  );
  if (threats.length === 0) return false;
  threats.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  const mob = threats[0];
  if (mob.name === 'creeper') {
    combat?.retreatFrom?.(mob);
    return true;
  }
  const weapon = bestItem(bot, /_(sword|axe)$/) || bestItem(bot, /_pickaxe$/);
  if (weapon && bot.heldItem?.type !== weapon.type) {
    await bot.equip(weapon, 'hand').catch(() => {});
  }
  await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.7, 0), true).catch(() => {});
  try { bot.attack(mob); } catch {}
  return true;
}

export function installCombat(bot, { chase = null } = {}) {
  let current = null;
  let lastFollowTargetId = null;
  let lastAttackAt = 0;
  let shieldDisabledUntil = 0;
  let rangedBusy = false;
  let blockingShield = false;
  let strafeDir = 'left';
  let lastStrafeFlip = 0;

  function weaponCooldownMs(name = '') {
    if (/_axe$/.test(name)) return 1000;
    if (/_sword$/.test(name)) return 625;
    if (/_pickaxe$|_shovel$/.test(name)) return 850;
    return 500;
  }

  function releaseShield() {
    if (!blockingShield) return;
    blockingShield = false;
    try { bot.deactivateItem(); } catch {}
  }

  async function equipOffhandShield() {
    const offhand = bot.inventory?.slots?.[45];
    if (offhand?.name === 'shield') return true;
    const shield = findItems(bot, 'shield')[0];
    if (shield) {
      await bot.equip(shield, 'off-hand').catch(() => {});
      return true;
    }
    return false;
  }

  async function equipBest(target) {
    await equipOffhandShield();
    const d = bot.entity.position.distanceTo(target.position);
    const elevated = target.position.y > bot.entity.position.y + 2.5;

    // Switch to bow/crossbow when target is far or pillaring up
    if (d >= 7 || elevated) {
      const ranged = findItems(bot, i => i.name === 'bow' || i.name === 'crossbow')[0];
      const hasArrows = findItems(bot, i => /arrow$/.test(i.name)).length > 0;
      if (ranged && hasArrows) {
        if (bot.heldItem?.type !== ranged.type) {
          await bot.equip(ranged, 'hand').catch(() => {});
        }
        return 'ranged';
      }
    }

    // Shield-break combo: use axe when runner is blocking, otherwise sword for DPS
    const needAxeBreak = isTargetBlocking(target) && Date.now() > shieldDisabledUntil;
    const preferred = needAxeBreak ? /_axe$/ : /_sword$/;
    const weapon =
      bestItem(bot, preferred) ||
      bestItem(bot, /_(sword|axe)$/) ||
      bestItem(bot, /_pickaxe$/);

    if (weapon && bot.heldItem?.type !== weapon.type) {
      await bot.equip(weapon, 'hand').catch(() => {});
    }
    return needAxeBreak ? 'axe_break' : 'melee';
  }

  async function shootRanged(target) {
    if (rangedBusy) return true;
    rangedBusy = true;
    releaseShield();
    chase?.setClosingIn?.(false);
    lastFollowTargetId = null;
    try {
      bot.pvp?.stop?.();
      bot.pathfinder?.setGoal(null);
      safeClearControl(bot, 'sprint');
      safeClearControl(bot, 'jump');

      const d = bot.entity.position.distanceTo(target.position);
      const held = bot.heldItem?.name || '';
      const aimPoint = computeBallisticAim(bot.entity.position, target);
      await bot.lookAt(aimPoint, true);

      bot.activateItem();
      const chargeMs = held === 'bow' ? Math.min(1050, Math.max(350, 280 + d * 28)) : 500;
      const steps = Math.max(1, Math.floor(chargeMs / 100));
      for (let i = 0; i < steps; i++) {
        await sleep(100);
        if (!target.isValid || !bot.entity) break;
        const updatedAim = computeBallisticAim(bot.entity.position, target);
        await bot.lookAt(updatedAim, true).catch(() => {});
      }
      bot.deactivateItem();
      return true;
    } catch {
      try { bot.deactivateItem(); } catch {}
      return false;
    } finally {
      rangedBusy = false;
    }
  }

  /**
   * Actively kites away from threats when retreating to eat.
   */
  function retreatFrom(threat) {
    if (!bot.entity || !threat?.position) return;
    releaseShield();
    lastFollowTargetId = null;
    chase?.setClosingIn?.(true);

    const dx = bot.entity.position.x - threat.position.x;
    const dz = bot.entity.position.z - threat.position.z;
    const len = Math.hypot(dx, dz) || 1;
    const awayX = bot.entity.position.x + (dx / len) * 20;
    const awayZ = bot.entity.position.z + (dz / len) * 20;
    bot.pathfinder?.setGoal(new GoalXZ(awayX, awayZ), true);
  }

  async function attack(target) {
    if (!target?.isValid || !bot.entity) {
      stop();
      return false;
    }

    current = target;
    const style = await equipBest(target);
    const d = bot.entity.position.distanceTo(target.position);

    if (style === 'ranged') {
      return shootRanged(target);
    }

    // Combat owns pathfinder movement during melee without resetting GoalFollow every tick
    if (lastFollowTargetId !== target.id) {
      lastFollowTargetId = target.id;
      bot.pathfinder?.setGoal(new GoalFollow(target, 1.5), true);
    }

    // Use sprint-jumping when closing distance (> 3.8m) so runners can't outrun us!
    chase?.setClosingIn?.(d > 3.8);
    if ((bot.food ?? 20) > 6) {
      try { bot.setControlState('sprint', d > 2.2); } catch {}
    }

    const aimPos = target.position.offset(0, (target.height || 1.8) * 0.75, 0);
    await bot.lookAt(aimPos, true).catch(() => {});

    // Light strafing in close melee to dodge counter-hits
    if (d <= 4.0) {
      if (Date.now() - lastStrafeFlip > 1100) {
        safeClearControl(bot, strafeDir);
        strafeDir = strafeDir === 'left' ? 'right' : 'left';
        lastStrafeFlip = Date.now();
      }
      try { bot.setControlState(strafeDir, true); } catch {}
    } else {
      safeClearControl(bot, 'left');
      safeClearControl(bot, 'right');
    }

    const heldName = bot.heldItem?.name || '';
    const cooldown = weaponCooldownMs(heldName);
    const elapsed = Date.now() - lastAttackAt;
    const hasOffhandShield = bot.inventory?.slots?.[45]?.name === 'shield';

    // Raise offhand shield briefly between swings when in melee danger
    if (hasOffhandShield && d <= 4.2 && elapsed > 120 && elapsed < cooldown - 200) {
      if (!blockingShield) {
        blockingShield = true;
        try { bot.activateItem(true); } catch { blockingShield = false; }
      }
    } else {
      releaseShield();
    }

    // Controlled crit-hop & 1.9+ cooldown discipline (water-safe!)
    if (d <= 3.6 && bot.entity.onGround && !bot.entity.isInWater && elapsed >= cooldown - 220) {
      try { bot.setControlState('jump', true); } catch {}
      setTimeout(() => {
        safeClearControl(bot, 'jump');
      }, 140);
    }

    if (d <= 3.5 && elapsed >= cooldown) {
      const fallingCrit = !bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.05;
      if (fallingCrit || bot.entity.onGround || bot.entity.isInWater || elapsed >= cooldown + 200) {
        releaseShield();
        try {
          bot.attack(target);
          lastAttackAt = Date.now();
          // Brief W-tap sprint reset for stronger PvP knockback
          if (d <= 3.2 && !bot.entity.isInWater) {
            safeClearControl(bot, 'sprint');
            setTimeout(() => {
              if (current && (bot.food ?? 20) > 6) {
                try { bot.setControlState('sprint', true); } catch {}
              }
            }, 70);
          }
          if (style === 'axe_break' && /_axe$/.test(heldName)) {
            // Axe hit disables a blocking shield for 5s in Java Edition
            shieldDisabledUntil = Date.now() + 4500;
          }
        } catch {}
      }
    }

    return true;
  }

  function stop() {
    current = null;
    lastFollowTargetId = null;
    rangedBusy = false;
    releaseShield();
    chase?.setClosingIn?.(false);
    try { bot.pvp?.stop?.(); } catch {}
    for (const ctrl of ['jump', 'sprint', 'left', 'right']) {
      safeClearControl(bot, ctrl);
    }
  }

  return {
    attack,
    retreatFrom,
    stop,
    equipBest,
    get target() { return current; }
  };
}
