import pathfinderApi from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { SCAFFOLD_NAMES, UP, findBoatItem, findItems, findOnlinePlayer, hasBoat, isHazardBlock, isRecentBotEdit, recordBotBlockEdit, safeClearControl, sleep, stopPathfinder } from './utils.js';

const { GoalNear, GoalXZ } = pathfinderApi.goals;

const CLUE_BLOCKS = new Set([
  'crafting_table', 'furnace', 'lit_furnace', 'torch', 'wall_torch', 'cobblestone',
  'nether_portal', 'end_portal', 'oak_planks', 'spruce_planks', 'birch_planks',
  'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'cherry_planks', 'mangrove_planks', 'pale_oak_planks'
]);
const VILLAGE_MARKERS = new Set(['hay_block', 'composter', 'bell', 'lectern', 'barrel', 'blast_furnace', 'smoker', 'loom', 'grindstone']);
const SOUND_RX = /block\.(stone|wood|deepslate|gravel|dirt|sand|metal|chest|wooden_door|iron_door)\.(break|place|open|close)|entity\.player\.(hurt|swim|splash|attack)|block\.portal\.(trigger|travel)|item\.flintandsteel/;

const isWater = (b) => Boolean(b && (b.name === 'water' || b.name === 'flowing_water'));
const isSolid = (b) => Boolean(b && b.boundingBox === 'block' && !isWater(b));
const isAir = (b) => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air';
const isBoatEnt = (e) => /boat|raft/i.test(e?.name || e?.displayName || '');
const compass = (dx, dz) => Math.hypot(dx, dz) < 0.05 ? null : ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'][Math.round(((Math.atan2(dz, dx) * 180 / Math.PI) + 360) % 360 / 45) % 8];

export function createChaseController(bot, config, { onStatus = () => {} } = {}) {
  const runnerNames = [...new Set(config.runners || [])];
  const mem = new Map();
  let alive = true, currentMode = 'IDLE', lastClue = null, lastClueScanAt = 0;

  let lastSamplePos = null, lastSampleAt = 0, rubberbandUntil = 0, lastJumpAt = 0;
  let lastGoalPos = null, lastGoalKey = '', lastGoalSetAt = 0;
  let stuckPos = null, stuckSince = 0, recoverUntil = 0, stuckCount = 0;
  let inSwim = false, submergedAt = 0, surfaceUntil = 0, waterStuckAt = 0, waterProgPos = null;
  let lastBridgeAttemptAt = 0;
  let boatTimer = null, boatMountedAt = 0, boatTarget = null, boatVel = new Vec3(0, 0, 0), lastBoatTryAt = 0, boatActive = false;
  let portalUntil = 0, portalDimBefore = null;
  let searchAngle = Math.random() * Math.PI * 2, searchStep = 0, searchGoal = null, searchGoalAt = 0;

  function recordClue(pos, kind, prio = 1) {
    if (!alive || !pos || !bot.entity || isRecentBotEdit(bot, pos, 5000)) return;
    const d = bot.entity.position.distanceTo(pos);
    if (d < 2.5 || d > 88) return;
    const now = Date.now();
    if (!lastClue || prio >= lastClue.prio || now - lastClue.at > 15000) lastClue = { pos: pos.clone(), kind, at: now, prio };
  }

  bot._client?.on?.('sound_effect', (pkt) => {
    try {
      if (!alive || !bot.entity || !pkt || typeof pkt.x !== 'number') return;
      const name = String(pkt.soundName || pkt.sound || '');
      if (name && !SOUND_RX.test(name)) return;
      recordClue(new Vec3(pkt.x / 8, pkt.y / 8, pkt.z / 8), `sound:${name || 'act'}`, 2);
    } catch {}
  });

  bot.on?.('blockBreakProgressObserved', (b, _s, ent) => {
    if (alive && b?.position && bot.entity && ent?.id !== bot.entity.id) recordClue(b.position, `mining:${b.name}`, 3);
  });

  bot.on?.('blockUpdate', (oldB, newB) => {
    if (!alive || !newB?.position || !bot.entity || oldB?.name === newB.name) return;
    if (CLUE_BLOCKS.has(newB.name)) recordClue(newB.position, `placed:${newB.name}`, newB.name === 'nether_portal' ? 4 : 2);
  });

  bot._client?.on?.('set_passengers', (pkt) => {
    if (boatActive && bot.entity && bot.vehicle && pkt?.entityId === bot.vehicle.id) {
      if (!Array.isArray(pkt.passengers) || !pkt.passengers.includes(bot.entity.id)) stopBoatLoop();
    }
  });

  bot.on?.('path_update', (r) => {
    if (!alive || currentMode === 'IDLE' || boatActive || inSwim) return;
    if (r.status === 'noPath' || r.status === 'timeout' || (r.status === 'partial' && (!r.path || r.path.length === 0))) {
      triggerUnstick();
    }
  });

  bot.on?.('spawn', () => {
    stopBoatLoop();
    inSwim = false;
    submergedAt = 0;
    lastGoalPos = null; lastGoalKey = '';
    if (portalUntil > 0 && portalDimBefore && bot.game?.dimension !== portalDimBefore) {
      portalUntil = 0;
      portalDimBefore = null;
      onStatus(`Crossed into ${bot.game?.dimension || 'new dimension'}!`);
      setTimeout(() => {
        if (!alive || !bot.entity) return;
        bot.setControlState('forward', true);
        bot.setControlState('sprint', true);
        setTimeout(() => { if (alive) { safeClearControl(bot, 'forward'); safeClearControl(bot, 'sprint'); } }, 600);
      }, 300);
    }
  });

  function updateRunnerObservations() {
    const now = Date.now(), visible = [];
    for (const cfgName of runnerNames) {
      const playerObj = findOnlinePlayer(bot, cfgName);
      const actualName = playerObj?.username || cfgName;
      const ent = playerObj?.entity;
      const m = mem.get(cfgName) || { username: actualName, configName: cfgName, lastPos: null, lastSeenAt: 0, vel: new Vec3(0, 0, 0), heading: null, lastPortalPos: null, hasShield: false };
      m.username = actualName;

      if (ent?.position && bot.entity) {
        const pos = ent.position.clone();
        const dt = (now - m.lastSeenAt) / 1000;
        if (m.lastPos && dt > 0.12 && dt < 4) {
          m.vel = new Vec3(m.vel.x * 0.5 + ((pos.x - m.lastPos.x) / dt) * 0.5, 0, m.vel.z * 0.5 + ((pos.z - m.lastPos.z) / dt) * 0.5);
          m.heading = compass(m.vel.x, m.vel.z) || m.heading;
        }
        m.lastPos = pos;
        m.lastSeenAt = now;
        m.hasShield = (ent.equipment || []).some(e => e?.name === 'shield');
        const portal = bot.findBlock({ point: pos, matching: b => b?.name === 'nether_portal' || b?.name === 'end_portal', maxDistance: 5 });
        if (portal) m.lastPortalPos = portal.position.clone();
        visible.push({ username: actualName, configName: cfgName, entity: ent, pos, distance: bot.entity.position.distanceTo(pos), velocity: m.vel.clone(), heading: m.heading, hasShield: m.hasShield });
      }
      mem.set(cfgName, m);
    }
    return visible.sort((a, b) => a.distance - b.distance);
  }

  function getRunnerSnapshots() {
    const now = Date.now();
    return runnerNames.map(cfgName => {
      const playerObj = findOnlinePlayer(bot, cfgName);
      const actualName = playerObj?.username || cfgName;
      const ent = playerObj?.entity;
      const m = mem.get(cfgName);
      if (ent?.position && bot.entity) {
        return { username: actualName, visible: true, distance: Math.round(bot.entity.position.distanceTo(ent.position)), heading: m?.heading || null, hasShield: Boolean(m?.hasShield), lastPortal: Boolean(m?.lastPortalPos), lastKnownSecAgo: 0 };
      }
      return { username: actualName, visible: false, distance: m?.lastPos && bot.entity ? Math.round(bot.entity.position.distanceTo(m.lastPos)) : null, heading: m?.heading || null, hasShield: Boolean(m?.hasShield), lastPortal: Boolean(m?.lastPortalPos), lastKnownSecAgo: m?.lastSeenAt ? Math.round((now - m.lastSeenAt) / 1000) : null };
    });
  }

  function waterAhead(targetPos, maxCheck = 26) {
    if (!bot.entity || !targetPos) return 0;
    const s = bot.entity.position, dx = targetPos.x - s.x, dz = targetPos.z - s.z, dist = Math.hypot(dx, dz);
    if (dist < 4) return 0;
    const ux = dx / dist, uz = dz / dist, lim = Math.min(maxCheck, Math.floor(dist));
    let w = 0;
    for (let step = 2; step <= lim; step += 2) {
      const x = Math.floor(s.x + ux * step), y = Math.floor(s.y), z = Math.floor(s.z + uz * step);
      if (isWater(bot.blockAt(new Vec3(x, y, z))) || isWater(bot.blockAt(new Vec3(x, y - 1, z)))) w += 2;
      else if (w > 0) break;
    }
    return w;
  }

  function stopSwim() {
    if (!inSwim) return;
    inSwim = false;
    submergedAt = 0;
    safeClearControl(bot, 'forward');
    safeClearControl(bot, 'sprint');
    safeClearControl(bot, 'jump');
  }

  function tickSprintSwim(targetPos) {
    if (!bot.entity?.isInWater || !targetPos) { stopSwim(); waterStuckAt = 0; waterProgPos = null; return false; }
    const now = Date.now(), pos = bot.entity.position, dx = targetPos.x - pos.x, dz = targetPos.z - pos.z, hDist = Math.hypot(dx, dz);
    const ux = hDist > 0.1 ? dx / hDist : 0, uz = hDist > 0.1 ? dz / hDist : 0;
    const aheadFoot = bot.blockAt(new Vec3(Math.floor(pos.x + ux * 1.1), Math.floor(pos.y), Math.floor(pos.z + uz * 1.1)));
    const aheadHead = bot.blockAt(new Vec3(Math.floor(pos.x + ux * 1.1), Math.floor(pos.y + 1), Math.floor(pos.z + uz * 1.1)));

    if (isSolid(aheadFoot) && !isSolid(aheadHead)) {
      if (!inSwim) { stopPathfinder(bot); lastGoalPos = null; inSwim = true; }
      bot.look(Math.atan2(-dx, -dz), -0.12, true).catch(() => {});
      bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', true);
      return true;
    }
    if (waterAhead(targetPos, 14) < 4 && hDist < 6) { stopSwim(); return false; }
    if (!waterProgPos || pos.distanceTo(waterProgPos) > 1.8) { waterProgPos = pos.clone(); waterStuckAt = now; }
    else if (now - waterStuckAt > 4500) { stopSwim(); return false; }

    if (!inSwim) { stopPathfinder(bot); lastGoalPos = null; inSwim = true; currentMode = 'SPRINT_SWIM'; }
    const headUnder = isWater(bot.blockAt(pos.offset(0, 1.2, 0)));
    submergedAt = headUnder ? (submergedAt || now) : 0;
    if (((bot.oxygenLevel ?? 20) <= 8 || (submergedAt && now - submergedAt > 8000)) && now >= surfaceUntil) surfaceUntil = now + 1800;

    const yaw = Math.atan2(-dx, -dz);
    if (now < surfaceUntil) {
      // Mineflayer pitch is negative when looking up. Positive pitch points
      // down and can keep the bot submerged while it tries to surface.
      bot.look(yaw, -0.52, true).catch(() => {});
      bot.setControlState('forward', true); bot.setControlState('sprint', false); bot.setControlState('jump', true);
    } else if (!headUnder && isWater(bot.blockAt(pos.offset(0, -0.5, 0)))) {
      bot.look(yaw, -0.28, true).catch(() => {});
      bot.setControlState('jump', false); bot.setControlState('forward', true); bot.setControlState('sprint', true);
    } else {
      bot.look(yaw, isSolid(bot.blockAt(pos.offset(0, 1.5, 0))) ? -0.1 : 0, true).catch(() => {});
      bot.setControlState('jump', false); bot.setControlState('forward', true); bot.setControlState('sprint', true);
    }
    return true;
  }

  async function tryBridgeToward(dest) {
    if (!alive || !bot.entity?.onGround || bot.entity.isInWater || boatActive || !dest) return false;
    const now = Date.now();
    if (now - lastBridgeAttemptAt < 900 || Math.abs(dest.y - bot.entity.position.y) > 2.2) return false;
    const pos = bot.entity.position;
    const dx = dest.x - pos.x, dz = dest.z - pos.z;
    if (Math.hypot(dx, dz) < 3.2) return false;

    // Lay one block forward from the current support block when the next
    // footing tile is missing. Keep this horizontal and grounded to avoid
    // tower/flying checks on Paper.
    const face = Math.abs(dx) >= Math.abs(dz)
      ? new Vec3(Math.sign(dx), 0, 0)
      : new Vec3(0, 0, Math.sign(dz));
    const supportPos = new Vec3(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z));
    const support = bot.blockAt(supportPos);
    if (!isSolid(support)) return false;
    const targetPos = support.position.plus(face);
    const target = bot.blockAt(targetPos);
    if (!isAir(target)) return false;
    if (!isAir(bot.blockAt(targetPos.plus(UP))) || !isAir(bot.blockAt(targetPos.offset(0, 2, 0)))) return false;
    if (isHazardBlock(bot.blockAt(targetPos.offset(0, -1, 0)))) return false;

    const block = findItems(bot, item => SCAFFOLD_NAMES.has(item.name))
      .sort((a, b) => (b.count || 0) - (a.count || 0))[0];
    if (!block) return false;
    lastBridgeAttemptAt = now;
    stopPathfinder(bot);
    lastGoalPos = null;
    lastGoalKey = '';
    try {
      bot.setControlState('sneak', true);
      await bot.equip(block, 'hand');
      await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true);
      await Promise.race([
        bot.placeBlock(support, face),
        sleep(1400).then(() => { throw new Error('bridge_place_timeout'); })
      ]);
      const placed = bot.blockAt(targetPos);
      if (!isSolid(placed)) return false;
      recordBotBlockEdit(bot, targetPos);
      onStatus(`Placed ${block.name} bridge block.`);
      return true;
    } catch {
      return false;
    } finally {
      safeClearControl(bot, 'sneak');
    }
  }

  function stopBoatLoop() {
    if (boatTimer) clearInterval(boatTimer);
    boatTimer = null; boatActive = false; boatTarget = null; boatVel = new Vec3(0, 0, 0);
  }

  async function dismountBoat(recover = false) {
    stopBoatLoop();
    const prev = bot.vehicle;
    if (bot.vehicle) try { await Promise.race([bot.dismount(), sleep(1200)]); } catch {}
    try { bot._client?.write?.('steer_boat', { leftPaddle: false, rightPaddle: false }); } catch {}
    if (recover && prev?.isValid && bot.entity?.position.distanceTo(prev.position) <= 4.5) {
      for (let i = 0; i < 4 && prev.isValid && alive; i++) { try { bot.attack(prev); } catch {} await sleep(180); }
    }
  }

  function startBoatLoop() {
    stopBoatLoop();
    boatActive = true; boatMountedAt = Date.now(); currentMode = 'BOAT_CHASE';
    stopPathfinder(bot); lastGoalPos = null;

    boatTimer = setInterval(() => {
      if (!alive || !boatActive || !bot.entity || !bot.vehicle || !boatTarget) { stopBoatLoop(); return; }
      const v = bot.vehicle.position || bot.entity.position;
      const dx = boatTarget.x - v.x, dz = boatTarget.z - v.z, hDist = Math.hypot(dx, dz);
      if (hDist <= 6.5 || Date.now() - boatMountedAt > 25000) { dismountBoat(hDist > 10).catch(() => {}); return; }
      const ux = dx / hDist, uz = dz / hDist;
      const a0 = bot.blockAt(new Vec3(Math.floor(v.x + ux * 1.6), Math.floor(v.y), Math.floor(v.z + uz * 1.6)));
      const a1 = bot.blockAt(new Vec3(Math.floor(v.x + ux * 1.6), Math.floor(v.y + 1), Math.floor(v.z + uz * 1.6)));
      if (isSolid(a0) || isSolid(a1)) { dismountBoat(hDist > 12).catch(() => {}); return; }

      boatVel.x = boatVel.x * 0.9 + ux * 0.04;
      boatVel.z = boatVel.z * 0.9 + uz * 0.04;
      const spd = Math.hypot(boatVel.x, boatVel.z);
      if (spd > 0.38) { boatVel.x = (boatVel.x / spd) * 0.38; boatVel.z = (boatVel.z / spd) * 0.38; }

      v.x += boatVel.x; v.z += boatVel.z;
      if (isWater(bot.blockAt(new Vec3(Math.floor(v.x), Math.floor(v.y + 1), Math.floor(v.z))))) v.y += 0.08;
      else if (!isWater(bot.blockAt(new Vec3(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z))))) v.y = Math.floor(v.y) + 0.05;

      const yawDeg = (-Math.atan2(dx, dz) * 180) / Math.PI;
      try {
        bot._client.write('steer_boat', { leftPaddle: true, rightPaddle: true });
        bot._client.write('vehicle_move', { x: v.x, y: v.y, z: v.z, yaw: yawDeg, pitch: 0 });
      } catch { stopBoatLoop(); }
    }, 50);
    boatTimer.unref?.();
  }

  async function tryDeployBoat(targetPos) {
    if (boatActive || bot.vehicle) return true;
    const now = Date.now();
    if (now - lastBoatTryAt < 10000 || !hasBoat(bot)) return false;
    const w = waterAhead(targetPos, 28);
    if (w < 12) return false;
    const item = findBoatItem(bot);
    const wb = item && bot.findBlock({ matching: b => Boolean(b?.position && isWater(b) && isAir(bot.blockAt(b.position.plus(UP)))), maxDistance: 5 });
    if (!wb) return false;

    lastBoatTryAt = now;
    stopSwim();
    stopPathfinder(bot); lastGoalPos = null;
    try {
      await bot.equip(item, 'hand');
      await bot.lookAt(wb.position.offset(0.5, 1.0, 0.5), true);
      try { await Promise.race([bot.placeEntity(wb, UP), sleep(2200).then(() => { throw new Error('t'); })]); }
      catch { bot.activateItem(); }
      await sleep(320);
      const ent = bot.nearestEntity(e => isBoatEnt(e) && e.position && bot.entity.position.distanceTo(e.position) <= 5.5);
      if (!ent) return false;
      await Promise.race([bot.mount(ent), sleep(2200).then(() => { throw new Error('t'); })]);
      if (bot.vehicle) { boatTarget = targetPos.clone(); onStatus(`Deployed ${item.name} across ${w}m water!`); startBoatLoop(); return true; }
    } catch {}
    return false;
  }

  function triggerUnstick(dest = null) {
    const now = Date.now();
    if (now < recoverUntil || !bot.entity) return;
    recoverUntil = now + 550;
    stuckSince = now;
    stuckPos = bot.entity.position.clone();
    stuckCount++;
    lastGoalPos = null; lastGoalKey = '';
    stopPathfinder(bot);

    if (dest) {
      const dx = dest.x - bot.entity.position.x, dz = dest.z - bot.entity.position.z;
      bot.look(Math.atan2(-dx, -dz), 0, true).catch(() => {});
    }
    const dir = stuckCount % 2 === 0 ? 'left' : 'right';
    bot.setControlState('forward', true);
    bot.setControlState('jump', true);
    bot.setControlState(dir, true);
    setTimeout(() => {
      if (!alive) return;
      safeClearControl(bot, 'forward');
      safeClearControl(bot, 'jump');
      safeClearControl(bot, dir);
    }, 450);
  }

  function checkStuck(dest) {
    const now = Date.now();
    if (now < recoverUntil || !bot.entity) return true;
    const pos = bot.entity.position;
    if (!stuckPos || pos.distanceTo(stuckPos) > 0.45) {
      stuckPos = pos.clone();
      stuckSince = now;
      return false;
    }
    if (dest && pos.distanceTo(dest) > 3.0 && now - stuckSince > 2200) {
      triggerUnstick(dest);
      return true;
    }
    return false;
  }

  function setDebouncedGoal(kind, dest, range = 2) {
    const now = Date.now();
    const rx = Math.floor(dest.x), ry = Math.floor(dest.y), rz = Math.floor(dest.z);
    const key = `${kind}:${rx},${ry},${rz}`;
    const moved = !lastGoalPos || lastGoalPos.distanceTo(dest) >= 2.5;
    if (bot.pathfinder.goal && lastGoalKey === key) return;
    if (bot.pathfinder.goal && !moved && now - lastGoalSetAt < 1200) return;
    if (bot.pathfinder.goal && now - lastGoalSetAt < 650) return;

    lastGoalPos = dest.clone();
    lastGoalKey = key;
    lastGoalSetAt = now;
    if (kind === 'near') {
      bot.pathfinder.setGoal(new GoalNear(rx, ry, rz, range), false);
    } else {
      bot.pathfinder.setGoal(new GoalXZ(rx, rz), false);
    }
  }

  function tickSprintJump() {
    if (!config.sprintJump || !bot.entity || boatActive || inSwim || bot.entity.isInWater) return;
    const now = Date.now(), pos = bot.entity.position;
    if (lastSamplePos && now - lastSampleAt < 350 && pos.distanceTo(lastSamplePos) > 2.4 && bot.entity.onGround) rubberbandUntil = now + 4000;
    lastSamplePos = pos.clone(); lastSampleAt = now;
    if (now < rubberbandUntil || !bot.pathfinder?.isMoving?.()) return;
    bot.setControlState('sprint', true);
    if (bot.entity.onGround && now - lastJumpAt > 460 && (bot.food ?? 20) > 6 && isAir(bot.blockAt(pos.offset(0, 2.2, 0))) && !isHazardBlock(bot.blockAt(pos.offset(0, -1, 0)))) {
      lastJumpAt = now;
      bot.setControlState('jump', true);
      setTimeout(() => { if (alive) safeClearControl(bot, 'jump'); }, 105);
    }
  }

  function pickSearchTarget(prefName = null) {
    const now = Date.now();
    if (lastClue && now - lastClue.at < 35000) {
      if (bot.entity.position.distanceTo(lastClue.pos) <= 5) lastClue = null;
      else return lastClue.pos;
    }
    const cands = [...mem.values()].filter(m => m.lastPos && now - m.lastSeenAt < (config.trackTimeoutMs || 60000) * 3)
      .sort((a, b) => (prefName && (a.username === prefName || a.configName === prefName) ? -1 : prefName && (b.username === prefName || b.configName === prefName) ? 1 : b.lastSeenAt - a.lastSeenAt));
    if (cands.length) {
      const m = cands[0];
      if (bot.entity.position.distanceTo(m.lastPos) > 8) return m.lastPos;
      const vLen = Math.hypot(m.vel.x, m.vel.z);
      if (vLen > 0.4 && (now - m.lastSeenAt) < 120000) {
        const push = Math.min(72, Math.max(24, ((now - m.lastSeenAt) / 1000) * 3.5));
        return new Vec3(m.lastPos.x + (m.vel.x / vLen) * push, bot.entity.position.y, m.lastPos.z + (m.vel.z / vLen) * push);
      }
    }
    if (now - lastClueScanAt > 2500) {
      lastClueScanAt = now;
      const cb = bot.findBlock({ matching: b => Boolean(b?.position && CLUE_BLOCKS.has(b.name) && !isRecentBotEdit(bot, b.position, 60000)), maxDistance: 32 });
      if (cb && bot.entity.position.distanceTo(cb.position) > 6 &&
          bot.findBlocks({ point: cb.position, matching: b => VILLAGE_MARKERS.has(b?.name), maxDistance: 16, count: 4 }).length < 4) {
        return cb.position;
      }
    }
    if (!searchGoal || now - searchGoalAt > 14000 || bot.entity.position.distanceTo(searchGoal) < 8) {
      searchAngle += 1.05;
      searchStep = Math.min(config.searchRadius || 140, 42 + ((searchStep + 22) % 96));
      searchGoal = new Vec3(bot.entity.position.x + Math.cos(searchAngle) * searchStep, bot.entity.position.y, bot.entity.position.z + Math.sin(searchAngle) * searchStep);
      searchGoalAt = now;
    }
    return searchGoal;
  }

  async function chaseTarget(target, { strategy = 'HUNT' } = {}) {
    if (!alive || !bot.entity) return false;
    if (portalUntil > 0) {
      if (Date.now() < portalUntil) { stopPathfinder(bot); bot.clearControlStates(); return true; }
      portalUntil = 0;
    }
    if (strategy === 'AMBUSH_PORTAL') {
      const p = [...mem.values()].find(m => m.lastPortalPos)?.lastPortalPos || bot.findBlock({ matching: b => b?.name === 'nether_portal', maxDistance: 32 })?.position;
      if (p) {
        if (bot.entity.position.distanceTo(p) <= 1.8) {
          portalDimBefore = bot.game?.dimension || 'overworld';
          portalUntil = Date.now() + 6500;
          stopPathfinder(bot); bot.clearControlStates(); currentMode = 'PORTAL_CROSS';
          onStatus('Holding in portal to follow runner...');
          return true;
        }
        setDebouncedGoal('near', p, 1);
        currentMode = 'PORTAL_APPROACH';
        return true;
      }
    }

    let dest = null;
    if (target?.entity?.position) {
      dest = target.entity.position.clone();
      if (strategy === 'CUT_OFF' && target.velocity) {
        const spd = Math.hypot(target.velocity.x, target.velocity.z);
        if (spd > 0.6 && target.distance >= 8 && target.distance <= 40) {
          const lead = Math.min(2.8, target.distance / 7);
          dest = dest.offset(target.velocity.x * lead, 0, target.velocity.z * lead);
        }
      }
    } else {
      dest = pickSearchTarget(target?.username || null);
      currentMode = 'SEARCH';
    }
    if (!dest) return false;

    if (boatActive && bot.vehicle) { boatTarget = dest.clone(); return true; }
    if (hasBoat(bot) && waterAhead(dest, 28) >= 12 && await tryDeployBoat(dest)) return true;
    if (tickSprintSwim(dest)) return true;
    if (await tryBridgeToward(dest)) return true;
    if (checkStuck(dest)) return true;

    if (target?.entity?.position && strategy !== 'CUT_OFF') {
      currentMode = 'CHASE';
      setDebouncedGoal('near', dest, 2);
    } else {
      currentMode = strategy === 'CUT_OFF' ? 'CUT_OFF' : 'SEARCH';
      setDebouncedGoal('xz', dest);
    }
    tickSprintJump();
    return true;
  }

  function stop() {
    stopBoatLoop(); stopSwim(); portalUntil = 0;
    lastGoalPos = null; lastGoalKey = ''; stuckPos = null;
    stopPathfinder(bot);
    currentMode = 'IDLE';
  }
  function destroy() { alive = false; stop(); }

  return {
    updateRunnerObservations,
    getRunnerSnapshots,
    getRecentClueSummary: () => (lastClue && Date.now() - lastClue.at <= 45000 && bot.entity) ? { kind: lastClue.kind, dist: Math.round(bot.entity.position.distanceTo(lastClue.pos)) } : null,
    chaseTarget,
    stop,
    destroy,
    get isInBoat() { return boatActive && Boolean(bot.vehicle); },
    get mode() { return currentMode; }
  };
}
