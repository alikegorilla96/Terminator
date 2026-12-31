import pathfinderApi from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { bestItem, countItems, hasFood, itemScore, safeClearControl, sleep } from './utils.js';

const { GoalFollow, GoalNear } = pathfinderApi.goals;

const WEAPON_COOLDOWN_MS = {
  sword: 625,
  axe: 1000,
  trident: 910,
  other: 500
};

function getWeaponCooldownMs(itemName = '') {
  if (/_sword$/.test(itemName)) return WEAPON_COOLDOWN_MS.sword;
  if (/_axe$/.test(itemName)) return WEAPON_COOLDOWN_MS.axe;
  if (itemName === 'trident') return WEAPON_COOLDOWN_MS.trident;
  return WEAPON_COOLDOWN_MS.other;
}

function isEntityBlockingWithShield(entity) {
  if (!entity) return false;
  const handFlags = entity.metadata?.[8];
  const isUsingItem = typeof handFlags === 'number' && (handFlags & 0x01) !== 0;
  if (!isUsingItem) return false;
  const eq = entity.equipment || [];
  return eq.some(e => e && e.name === 'shield');
}

export function createCombatController(bot, config, { onStatus = () => {} } = {}) {
  let movementOwner = 'NONE'; // 'NONE' | 'PATHFINDER' | 'MANUAL_PVP' | 'KITE'
  let lastAttackAt = 0;
  let lastEquipAt = 0;
  let strafeDir = 1;
  let lastStrafeFlipAt = 0;
  let wTapUntil = 0;
  let shieldRaiseUntil = 0;
  let bowChargeUntil = 0;

  // Entity shield-disable timestamps (entityId -> disabledUntilMs) from entity_status === 30
  const shieldDisabledUntil = new Map();

  bot._client?.on?.('entity_status', (pkt) => {
    try {
      if (!pkt || pkt.entityStatus !== 30) return;
      // Status 30 = shield broken by axe (5.0 second disable in Java Edition)
      shieldDisabledUntil.set(pkt.entityId, Date.now() + 5000);
      if (bot.entity && pkt.entityId === bot.entity.id) {
        shieldRaiseUntil = 0;
        try { bot.deactivateItem(); } catch {}
      }
    } catch {}
  });

  function isShieldDisabled(entityId) {
    const exp = shieldDisabledUntil.get(entityId);
    return Boolean(exp && Date.now() < exp);
  }

  function hasOffhandShield() {
    return bot.inventory?.slots?.[45]?.name === 'shield';
  }

  function switchOwner(nextOwner) {
    if (movementOwner === nextOwner) return;
    // Hard handoff: release pathfinder & manual controls cleanly ONCE on transition
    if (movementOwner === 'PATHFINDER') {
      bot.pathfinder?.setGoal(null);
      bot.pathfinder?.stop?.();
    }
    if (movementOwner === 'MANUAL_PVP' || movementOwner === 'KITE') {
      safeClearControl(bot, 'forward');
      safeClearControl(bot, 'back');
      safeClearControl(bot, 'left');
      safeClearControl(bot, 'right');
      safeClearControl(bot, 'sprint');
      safeClearControl(bot, 'jump');
    }
    movementOwner = nextOwner;
  }

  async function equipWeapon(preferAxe = false) {
    const now = Date.now();
    if (now - lastEquipAt < 250) return;
    const sword = bestItem(bot, /_sword$/);
    const axe = bestItem(bot, /_axe$/);
    let chosen = null;
    if (preferAxe && axe) {
      chosen = axe;
    } else if (sword && axe) {
      chosen = itemScore(axe.name) > itemScore(sword.name) + 1 ? axe : sword;
    } else {
      chosen = sword || axe;
    }
    if (chosen && bot.heldItem?.type !== chosen.type) {
      lastEquipAt = now;
      await bot.equip(chosen, 'hand').catch(() => {});
    }
  }

  function hasClearLineOfSight(targetEntity) {
    if (!bot.entity || !targetEntity?.position) return false;
    const dy = Math.abs(targetEntity.position.y - bot.entity.position.y);
    if (dy > 1.75) return false;
    if (typeof bot.canSeeBlock !== 'function') return true;
    const block = bot.blockAt(targetEntity.position.floored());
    return block ? bot.canSeeBlock(block) : true;
  }

  /**
   * Checks if 2 runners are flanking the bot from opposite sides (1v2 sandwich).
   * Returns a normalized escape vector away from the pincer, or null if safe.
   */
  function getAntiSandwichEscape(visibleRunners) {
    if (!bot.entity || visibleRunners.length < 2) return null;
    const close = visibleRunners.filter(r => r.distance <= 5.5);
    if (close.length < 2) return null;

    const myPos = bot.entity.position;
    const vA = close[0].pos.minus(myPos);
    const vB = close[1].pos.minus(myPos);
    const lenA = Math.hypot(vA.x, vA.z) || 1;
    const lenB = Math.hypot(vB.x, vB.z) || 1;
    const uAx = vA.x / lenA;
    const uAz = vA.z / lenA;
    const uBx = vB.x / lenB;
    const uBz = vB.z / lenB;

    const dot = uAx * uBx + uAz * uBz;
    if (dot >= -0.35) return null; // Not sandwiched

    // Escape opposite their sum (or perpendicular if nearly 180 deg opposite)
    let ex = -(uAx + uBx);
    let ez = -(uAz + uBz);
    const eLen = Math.hypot(ex, ez);
    if (eLen < 0.2) {
      ex = -uAz;
      ez = uAx;
    } else {
      ex /= eLen;
      ez /= eLen;
    }
    return new Vec3(ex, 0, ez);
  }

  /**
   * Emergency creeper guard: backs away and raises shield if a creeper is within 4.5m.
   */
  function handleNearbyCreeper() {
    if (!bot.entity) return false;
    const creeper = bot.nearestEntity(e =>
      e && e.name === 'creeper' && e.position && bot.entity.position.distanceTo(e.position) <= 4.5
    );
    if (!creeper) return false;

    switchOwner('KITE');
    const away = bot.entity.position.minus(creeper.position);
    const yaw = Math.atan2(-away.x, -away.z);
    bot.look(yaw, 0, true).catch(() => {});
    bot.setControlState('forward', true);
    bot.setControlState('sprint', true);
    if (hasOffhandShield() && !isShieldDisabled(bot.entity.id)) {
      try { bot.activateItem(true); } catch {}
      shieldRaiseUntil = Date.now() + 900;
    }
    return true;
  }

  /**
   * Kites away from close runners to safely eat & regenerate HP.
   */
  function tickRetreatAndKite(visibleRunners) {
    if (!bot.entity || visibleRunners.length === 0) return false;
    const nearest = visibleRunners[0];
    if (nearest.distance > 11) {
      switchOwner('NONE');
      return false;
    }

    switchOwner('KITE');
    const away = bot.entity.position.minus(nearest.pos);
    const yaw = Math.atan2(-away.x, -away.z);
    bot.look(yaw, 0, true).catch(() => {});
    bot.setControlState('forward', true);
    bot.setControlState('sprint', true);
    if (bot.entity.onGround && nearest.distance < 7) {
      bot.setControlState('jump', true);
      setTimeout(() => safeClearControl(bot, 'jump'), 100);
    }

    // Only eat once we have > 6m breathing room so hits don't interrupt eating
    if (nearest.distance >= 6.0 && hasFood(bot) && bot.autoEat?.eat) {
      bot.autoEat.eat().catch(() => {});
    }
    return true;
  }

  /**
   * Main 1v2 PvP combat tick with strict single-owner FSM, falling crits, W-tap,
   * axe shield-break, 1v2 anti-sandwich escape, and bow pressure.
   */
  async function engage(targetRunner, visibleRunners = [], { aggression = 'balanced' } = {}) {
    if (!bot.entity || !targetRunner?.entity || !targetRunner.entity.isValid) {
      stop();
      return false;
    }

    const now = Date.now();

    // Release shield if timer expired
    if (shieldRaiseUntil > 0 && now >= shieldRaiseUntil) {
      shieldRaiseUntil = 0;
      try { bot.deactivateItem(); } catch {}
    }

    // 1. Creeper safety check first
    if (handleNearbyCreeper()) return true;

    // 2. Low-HP kite-eat check
    const retreatHp = aggression === 'aggressive' ? Math.max(5, (config.retreatHealth || 7) - 2) : (config.retreatHealth || 7);
    if (bot.health <= retreatHp && hasFood(bot)) {
      return tickRetreatAndKite(visibleRunners);
    }

    // 3. 1v2 Anti-Sandwich escape vector
    const escapeVec = getAntiSandwichEscape(visibleRunners);
    if (escapeVec) {
      switchOwner('KITE');
      const yaw = Math.atan2(-escapeVec.x, -escapeVec.z);
      bot.look(yaw, 0, true).catch(() => {});
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
      if (bot.entity.onGround) {
        bot.setControlState('jump', true);
        setTimeout(() => safeClearControl(bot, 'jump'), 100);
      }
      onStatus('Breaking out of 1v2 sandwich!');
      return true;
    }

    const targetEnt = targetRunner.entity;
    const dist = bot.entity.position.distanceTo(targetEnt.position);

    // 4. Ranged bow pressure when runner is 14-32m away and we have arrows
    const bow = bestItem(bot, /^bow$/);
    const arrows = countItems(bot, i => /arrow$/.test(i.name));
    if (bow && arrows > 0 && dist >= 14 && dist <= 32 && hasClearLineOfSight(targetEnt)) {
      switchOwner('MANUAL_PVP');
      if (bot.heldItem?.type !== bow.type) {
        await bot.equip(bow, 'hand').catch(() => {});
      }
      const aimPos = targetEnt.position.offset(0, 1.3 + dist * 0.035, 0);
      await bot.lookAt(aimPos, true).catch(() => {});
      if (bowChargeUntil === 0) {
        try { bot.activateItem(); } catch {}
        bowChargeUntil = now + 950;
      } else if (now >= bowChargeUntil) {
        try { bot.deactivateItem(); } catch {}
        bowChargeUntil = 0;
      }
      return true;
    } else if (bowChargeUntil > 0) {
      try { bot.deactivateItem(); } catch {}
      bowChargeUntil = 0;
    }

    // 5. Choose axe if opponent is actively blocking with a shield (and shield not already disabled)
    const enemyBlocking = isEntityBlockingWithShield(targetEnt) && !isShieldDisabled(targetEnt.id);
    await equipWeapon(enemyBlocking);

    // 6. Strict Single-Owner Movement FSM:
    //    > 5.0m or blocked LoS -> PATHFINDER
    //    <= 5.0m clear LoS     -> MANUAL_PVP (hard handoff, no pathfinder fighting strafe/crits!)
    const clearLoS = hasClearLineOfSight(targetEnt);
    if (dist > 5.0 || !clearLoS) {
      switchOwner('PATHFINDER');
      bot.pathfinder.setGoal(new GoalFollow(targetEnt, 2), true);
      if (bot.entity.onGround && !bot.entity.isInWater && (bot.food ?? 20) > 6) {
        bot.setControlState('sprint', true);
      }
      return true;
    }

    // --- MANUAL_PVP MODE (<= 5.0m, clear LoS) ---
    switchOwner('MANUAL_PVP');

    const aimPoint = targetEnt.position.offset(0, 1.35, 0);
    await bot.lookAt(aimPoint, true).catch(() => {});

    // Periodic strafe direction flip
    if (now - lastStrafeFlipAt > 1100 + Math.random() * 500) {
      strafeDir = -strafeDir;
      lastStrafeFlipAt = now;
    }

    // Distance spacing + W-tap window
    const inWTap = now < wTapUntil;
    if (inWTap) {
      bot.setControlState('forward', false);
      bot.setControlState('sprint', false);
    } else if (dist > 2.85) {
      bot.setControlState('forward', true);
      bot.setControlState('back', false);
      bot.setControlState('sprint', true);
    } else if (dist < 1.85) {
      bot.setControlState('forward', false);
      bot.setControlState('back', true);
      bot.setControlState('sprint', false);
    } else {
      bot.setControlState('forward', false);
      bot.setControlState('back', false);
    }

    bot.setControlState('left', strafeDir < 0);
    bot.setControlState('right', strafeDir > 0);

    // Attack cooldown & exact falling-crit logic
    const cooldownMs = getWeaponCooldownMs(bot.heldItem?.name);
    const cooldownReady = (now - lastAttackAt) >= cooldownMs * 0.88;
    const isFalling = !bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.05;

    // Initiate crit-hop when cooldown is nearly ready and we're in melee range
    if (dist <= 3.3 && bot.entity.onGround && (now - lastAttackAt) >= cooldownMs * 0.55 &&
        aggression !== 'cautious' && !enemyBlocking) {
      bot.setControlState('jump', true);
      setTimeout(() => safeClearControl(bot, 'jump'), 90);
    }

    if (dist <= 3.15 && cooldownReady) {
      // Drop shield right before swinging
      if (shieldRaiseUntil > 0) {
        shieldRaiseUntil = 0;
        try { bot.deactivateItem(); } catch {}
      }

      if (isFalling) {
        // CRITICAL: Java Edition cancels falling 1.5x crits if sprint is true on the hit tick!
        bot.setControlState('sprint', false);
        bot.attack(targetEnt);
        lastAttackAt = now;
      } else {
        // Ground/non-crit hit: swing then W-tap to reset sprint knockback
        bot.attack(targetEnt);
        lastAttackAt = now;
        wTapUntil = now + 115;
      }
    } else if (dist <= 3.8 && !cooldownReady && hasOffhandShield() &&
               !isShieldDisabled(bot.entity.id) && shieldRaiseUntil === 0 &&
               (now - lastAttackAt) > 180) {
      // Brief offhand shield raise during our attack cooldown against counter-swings
      try {
        bot.activateItem(true);
        shieldRaiseUntil = now + 260;
      } catch {}
    }

    return true;
  }

  function stop() {
    switchOwner('NONE');
    if (shieldRaiseUntil > 0 || bowChargeUntil > 0) {
      shieldRaiseUntil = 0;
      bowChargeUntil = 0;
      try { bot.deactivateItem(); } catch {}
    }
  }

  return {
    engage,
    tickRetreatAndKite,
    stop,
    get owner() { return movementOwner; }
  };
}