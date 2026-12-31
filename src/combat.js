import pathfinderApi from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { bestItem, countItems, hasFood, itemScore, safeClearControl } from './utils.js';

const { GoalFollow } = pathfinderApi.goals;

const weaponCd = (n = '') => /_sword$/.test(n) ? 625 : /_axe$/.test(n) ? 1000 : n === 'trident' ? 910 : 500;
const isBlocking = (e) => typeof e?.metadata?.[8] === 'number' && (e.metadata[8] & 0x01) !== 0 && (e.equipment || []).some(i => i?.name === 'shield');

export function createCombatController(bot, config, { onStatus = () => {} } = {}) {
  let alive = true, owner = 'NONE';
  let lastAtk = 0, lastEquip = 0, strafe = 1, lastFlip = 0, wTapUntil = 0, shieldUntil = 0, bowUntil = 0;
  const shieldDisabled = new Map();

  bot._client?.on?.('entity_status', (pkt) => {
    if (!alive || pkt?.entityStatus !== 30) return;
    shieldDisabled.set(pkt.entityId, Date.now() + 5000);
    if (bot.entity && pkt.entityId === bot.entity.id) { shieldUntil = 0; try { bot.deactivateItem(); } catch {} }
  });

  const isDisabled = (id) => (shieldDisabled.get(id) || 0) > Date.now();
  const hasShield = () => bot.inventory?.slots?.[45]?.name === 'shield';

  function setOwner(next) {
    if (owner === next) return;
    if (owner === 'PATHFINDER') { bot.pathfinder?.setGoal(null); bot.pathfinder?.stop?.(); }
    if (owner === 'MANUAL_PVP' || owner === 'KITE') {
      for (const c of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) safeClearControl(bot, c);
    }
    owner = next;
  }

  async function equipWeapon(preferAxe = false) {
    if (Date.now() - lastEquip < 250) return;
    const sw = bestItem(bot, /_sword$/), ax = bestItem(bot, /_axe$/);
    const chosen = preferAxe && ax ? ax : (sw && ax ? (itemScore(ax.name) > itemScore(sw.name) + 1 ? ax : sw) : (sw || ax));
    if (chosen && bot.heldItem?.type !== chosen.type) {
      lastEquip = Date.now();
      await bot.equip(chosen, 'hand').catch(() => {});
    }
  }

  function hasLoS(ent) {
    if (!bot.entity || !ent?.position || Math.abs(ent.position.y - bot.entity.position.y) > 1.75) return false;
    const b = bot.blockAt(ent.position.floored());
    return typeof bot.canSeeBlock === 'function' && b ? bot.canSeeBlock(b) : true;
  }

  function antiSandwich(runners) {
    const close = runners.filter(r => r.distance <= 5.5);
    if (!bot.entity || close.length < 2) return null;
    const p = bot.entity.position, a = close[0].pos.minus(p), b = close[1].pos.minus(p);
    const lA = Math.hypot(a.x, a.z) || 1, lB = Math.hypot(b.x, b.z) || 1;
    const uAx = a.x / lA, uAz = a.z / lA, uBx = b.x / lB, uBz = b.z / lB;
    if (uAx * uBx + uAz * uBz >= -0.35) return null;
    let ex = -(uAx + uBx), ez = -(uAz + uBz), eL = Math.hypot(ex, ez);
    return eL < 0.2 ? new Vec3(-uAz, 0, uAx) : new Vec3(ex / eL, 0, ez / eL);
  }

  function tickRetreatAndKite(runners) {
    if (!alive || !bot.entity || !runners.length) return false;
    const nearest = runners[0];
    if (nearest.distance > 11) { setOwner('NONE'); return false; }
    setOwner('KITE');
    const away = bot.entity.position.minus(nearest.pos);
    bot.look(Math.atan2(-away.x, -away.z), 0, true).catch(() => {});
    bot.setControlState('forward', true);
    bot.setControlState('sprint', true);
    if (bot.entity.onGround && nearest.distance < 7) {
      bot.setControlState('jump', true);
      setTimeout(() => { if (alive) safeClearControl(bot, 'jump'); }, 100);
    }
    if (nearest.distance >= 6 && hasFood(bot) && !bot.autoEat?.isEating) bot.autoEat?.eat?.().catch(() => {});
    return true;
  }

  async function engage(targetRunner, runners = [], { aggression = 'balanced' } = {}) {
    if (!alive || !bot.entity || !targetRunner?.entity?.isValid) { stop(); return false; }
    const now = Date.now();
    if (shieldUntil > 0 && now >= shieldUntil) { shieldUntil = 0; try { bot.deactivateItem(); } catch {} }

    // 1. Creeper defense
    const creeper = bot.nearestEntity(e => e?.name === 'creeper' && e.position && bot.entity.position.distanceTo(e.position) <= 4.5);
    if (creeper) {
      setOwner('KITE');
      const away = bot.entity.position.minus(creeper.position);
      bot.look(Math.atan2(-away.x, -away.z), 0, true).catch(() => {});
      bot.setControlState('forward', true); bot.setControlState('sprint', true);
      if (hasShield() && !isDisabled(bot.entity.id) && !bot.autoEat?.isEating) {
        try { bot.activateItem(true); shieldUntil = now + 800; } catch {}
      }
      return true;
    }

    // 2. Low-HP kite-eat
    const retreatHp = aggression === 'aggressive' ? Math.max(5, (config.retreatHealth || 7) - 2) : (config.retreatHealth || 7);
    if (bot.health <= retreatHp && hasFood(bot)) return tickRetreatAndKite(runners);

    // 3. 1v2 anti-sandwich escape
    const esc = antiSandwich(runners);
    if (esc) {
      setOwner('KITE');
      bot.look(Math.atan2(-esc.x, -esc.z), 0, true).catch(() => {});
      bot.setControlState('forward', true); bot.setControlState('sprint', true);
      if (bot.entity.onGround) { bot.setControlState('jump', true); setTimeout(() => { if (alive) safeClearControl(bot, 'jump'); }, 100); }
      onStatus('Escaping 1v2 sandwich!');
      return true;
    }

    const ent = targetRunner.entity;
    const dist = bot.entity.position.distanceTo(ent.position);

    // 4. Bow pressure at 14-32m
    const bow = bestItem(bot, /^bow$/);
    if (bow && countItems(bot, i => /arrow$/.test(i.name)) > 0 && dist >= 14 && dist <= 32 && hasLoS(ent) && !bot.autoEat?.isEating) {
      setOwner('MANUAL_PVP');
      if (bot.heldItem?.type !== bow.type) await bot.equip(bow, 'hand').catch(() => {});
      await bot.lookAt(ent.position.offset(0, 1.3 + dist * 0.035, 0), true).catch(() => {});
      if (!bowUntil) { try { bot.activateItem(); bowUntil = now + 950; } catch {} }
      else if (now >= bowUntil) { try { bot.deactivateItem(); } catch {} bowUntil = 0; }
      return true;
    } else if (bowUntil) { try { bot.deactivateItem(); } catch {} bowUntil = 0; }

    // 5. Axe for shield break, otherwise best weapon
    const enemyBlocking = isBlocking(ent) && !isDisabled(ent.id);
    await equipWeapon(enemyBlocking);

    // 6. Strict Single-Owner FSM (> 5m or blocked LoS -> PATHFINDER; <= 5m -> MANUAL_PVP)
    if (dist > 5.0 || !hasLoS(ent)) {
      setOwner('PATHFINDER');
      bot.pathfinder.setGoal(new GoalFollow(ent, 2), true);
      if (bot.entity.onGround && !bot.entity.isInWater && (bot.food ?? 20) > 6) bot.setControlState('sprint', true);
      return true;
    }

    setOwner('MANUAL_PVP');
    await bot.lookAt(ent.position.offset(0, 1.35, 0), true).catch(() => {});
    if (now - lastFlip > 1100 + Math.random() * 500) { strafe = -strafe; lastFlip = now; }

    if (now < wTapUntil) {
      bot.setControlState('forward', false); bot.setControlState('sprint', false);
    } else if (dist > 2.85) {
      bot.setControlState('forward', true); bot.setControlState('back', false); bot.setControlState('sprint', true);
    } else if (dist < 1.85) {
      bot.setControlState('forward', false); bot.setControlState('back', true); bot.setControlState('sprint', false);
    } else {
      bot.setControlState('forward', false); bot.setControlState('back', false);
    }
    bot.setControlState('left', strafe < 0);
    bot.setControlState('right', strafe > 0);

    const cd = weaponCd(bot.heldItem?.name);
    const ready = now - lastAtk >= cd * 0.88;
    const falling = !bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.05;

    if (dist <= 3.3 && bot.entity.onGround && now - lastAtk >= cd * 0.55 && aggression !== 'cautious' && !enemyBlocking) {
      bot.setControlState('jump', true);
      setTimeout(() => { if (alive) safeClearControl(bot, 'jump'); }, 90);
    }

    if (dist <= 3.15 && ready) {
      if (shieldUntil) { shieldUntil = 0; try { bot.deactivateItem(); } catch {} }
      if (falling) {
        bot.setControlState('sprint', false); // Required for true 1.5x falling crit!
        bot.attack(ent);
      } else {
        bot.attack(ent);
        wTapUntil = now + 115;
      }
      lastAtk = now;
    } else if (dist <= 3.8 && !ready && hasShield() && !isDisabled(bot.entity.id) && !shieldUntil && !bot.autoEat?.isEating && now - lastAtk > 180) {
      try { bot.activateItem(true); shieldUntil = now + 240; } catch {}
    }
    return true;
  }

  function stop() {
    setOwner('NONE');
    if (shieldUntil || bowUntil) { shieldUntil = 0; bowUntil = 0; try { bot.deactivateItem(); } catch {} }
  }

  return { engage, tickRetreatAndKite, stop, destroy() { alive = false; stop(); } };
}