import pathfinderApi from 'mineflayer-pathfinder';
import { bestItem, findItems, sleep } from './utils.js';

const { GoalFollow } = pathfinderApi.goals;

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

export function installCombat(bot) {
  let current = null;
  let lastFollowTargetId = null;
  let lastAttackAt = 0;
  let shieldDisabledUntil = 0;
  let rangedBusy = false;
  let strafeDir = 'left';
  let lastStrafeFlip = 0;

  function weaponCooldownMs(name = '') {
    if (/_axe$/.test(name)) return 1000;
    if (/_sword$/.test(name)) return 625;
    if (/_pickaxe$|_shovel$/.test(name)) return 850;
    return 500;
  }

  async function equipOffhandShield() {
    const offhand = bot.inventory?.slots?.[45];
    if (offhand?.name === 'shield') return;
    const shield = findItems(bot, 'shield')[0];
    if (shield) {
      await bot.equip(shield, 'off-hand').catch(() => {});
    }
  }

  async function equipBest(target) {
    await equipOffhandShield();
    const d = bot.entity.position.distanceTo(target.position);
    const elevated = target.position.y > bot.entity.position.y + 2.5;

    // Switch to bow/crossbow when target is far or pillaring up
    if (d >= 6 || elevated) {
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
    lastFollowTargetId = null;
    try {
      bot.pvp?.stop?.();
      bot.pathfinder?.setGoal(null);
      bot.setControlState('sprint', false);
      bot.setControlState('jump', false);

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
    bot.setControlState('sprint', d > 2.2);

    const aimPos = target.position.offset(0, (target.height || 1.8) * 0.75, 0);
    await bot.lookAt(aimPos, true).catch(() => {});

    // Light strafing in close melee to dodge counter-hits
    if (d <= 4.0) {
      if (Date.now() - lastStrafeFlip > 1200) {
        bot.setControlState(strafeDir, false);
        strafeDir = strafeDir === 'left' ? 'right' : 'left';
        lastStrafeFlip = Date.now();
      }
      bot.setControlState(strafeDir, true);
    } else {
      bot.setControlState('left', false);
      bot.setControlState('right', false);
    }

    // Controlled crit-hop & 1.9+ cooldown discipline
    const heldName = bot.heldItem?.name || '';
    const cooldown = weaponCooldownMs(heldName);
    const elapsed = Date.now() - lastAttackAt;

    if (d <= 3.6 && bot.entity.onGround && elapsed >= cooldown - 220) {
      // Short jump pulse for a falling critical hit; always released so jump never sticks
      bot.setControlState('jump', true);
      setTimeout(() => {
        try { bot.setControlState('jump', false); } catch {}
      }, 140);
    }

    if (d <= 3.5 && elapsed >= cooldown) {
      const fallingCrit = !bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.05;
      if (fallingCrit || bot.entity.onGround || elapsed >= cooldown + 200) {
        try {
          bot.attack(target);
          lastAttackAt = Date.now();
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
    try { bot.pvp?.stop?.(); } catch {}
    for (const ctrl of ['jump', 'sprint', 'left', 'right']) {
      try { bot.setControlState(ctrl, false); } catch {}
    }
  }

  return {
    attack,
    stop,
    equipBest,
    get target() { return current; }
  };
}
