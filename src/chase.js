import pathfinderApi from 'mineflayer-pathfinder';
import {
  UP,
  SCAFFOLD_NAMES,
  equipBestToolForBlock,
  findItems,
  isHazardBlock,
  isLiquidBlock,
  posKey,
  safeClearControl,
  sleep
} from './utils.js';

const { GoalFollow, GoalNear, GoalXZ } = pathfinderApi.goals;

const CLUE_BLOCKS = new Set([
  'nether_portal',
  'end_portal',
  'crafting_table',
  'furnace',
  'lit_furnace',
  'torch',
  'wall_torch',
  'campfire',
  'chest'
]);

export function forwardOffsetFromYaw(yaw, distance = 1.2) {
  // In Mineflayer: yaw = 0 faces -Z, positive yaw turns toward -X
  return {
    x: -Math.sin(yaw) * distance,
    z: -Math.cos(yaw) * distance
  };
}

export function headingToCompass(dx, dz) {
  const len = Math.hypot(dx, dz);
  if (len < 0.05) return null;
  // In Minecraft: -Z is North, +Z is South, +X is East, -X is West
  const angle = Math.atan2(dx, -dz); // 0 = N, PI/2 = E, PI = S, -PI/2 = W
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round(((angle / (Math.PI / 4)) + 8) % 8);
  return dirs[idx];
}

/**
 * Checks whether it is safe to sprint-jump right now without hitting a low
 * ceiling (which causes rubberbanding on Paper/Aternos) or leaping into lava/cliffs.
 */
export function canSafelySprintJump(bot) {
  if (!bot?.entity || !bot.blockAt) return false;
  if (!bot.entity.onGround || bot.entity.isInWater || bot.entity.isInLava) return false;
  if (bot.targetDigBlock) return false;
  if ((bot.food ?? 20) <= 6) return false;

  const pos = bot.entity.position;
  const fwd = forwardOffsetFromYaw(bot.entity.yaw, 1.3);

  // Require headroom above bot and 1.3 blocks ahead
  const ceilHere = bot.blockAt(pos.offset(0, 2, 0));
  const ceilAhead = bot.blockAt(pos.offset(fwd.x, 2, fwd.z));
  if ((ceilHere && ceilHere.boundingBox === 'block') || (ceilAhead && ceilAhead.boundingBox === 'block')) {
    return false;
  }

  // Don't leap blindly into lava, fire, or water directly ahead
  const feetAhead = bot.blockAt(pos.offset(fwd.x, 0, fwd.z));
  const belowAhead = bot.blockAt(pos.offset(fwd.x, -1, fwd.z));
  if (isHazardBlock(feetAhead) || isHazardBlock(belowAhead) || isLiquidBlock(feetAhead)) {
    return false;
  }

  // Avoid leaping off >3-block cliffs
  let hasLanding = false;
  for (let dy = -1; dy >= -3; dy--) {
    const b = bot.blockAt(pos.offset(fwd.x, dy, fwd.z));
    if (b && b.boundingBox === 'block') {
      hasLanding = true;
      break;
    }
    if (isHazardBlock(b)) return false;
  }
  return hasLanding;
}

/**
 * Finds the nearest dry solid shore block with 2 blocks of air clearance above it.
 */
export function findNearestShore(bot, maxRadius = 16) {
  if (!bot?.entity || !bot.blockAt) return null;
  const origin = bot.entity.position.floored();
  let best = null;
  let bestDist = Infinity;

  for (let r = 2; r <= maxRadius; r += 2) {
    for (let dx = -r; dx <= r; dx += 2) {
      for (let dz = -r; dz <= r; dz += 2) {
        if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
        for (let dy = 2; dy >= -1; dy--) {
          const groundPos = origin.offset(dx, dy, dz);
          const ground = bot.blockAt(groundPos);
          if (!ground || ground.boundingBox !== 'block' || isHazardBlock(ground)) continue;
          const above1 = bot.blockAt(groundPos.offset(0, 1, 0));
          const above2 = bot.blockAt(groundPos.offset(0, 2, 0));
          if (above1 && above1.boundingBox === 'empty' && !isLiquidBlock(above1) &&
              above2 && above2.boundingBox === 'empty' && !isLiquidBlock(above2)) {
            const dist = origin.distanceTo(groundPos);
            if (dist < bestDist) {
              bestDist = dist;
              best = groundPos.offset(0, 1, 0);
            }
            break;
          }
        }
      }
    }
    if (best) break;
  }
  return best;
}

export function installChase(bot, {
  logger = console,
  runnerNames = [],
  sprintJump = true,
  trackTimeoutMs = 60000,
  searchRadius = 120
} = {}) {
  const runnerSet = new Set(runnerNames.map(n => n.toLowerCase()));
  const runnerMemory = new Map(); // lowerName -> { username, id, position, heading: {x,z}, lastSeenAt, lastPortal, extrapolationStep }
  const visitedClues = new Set();

  let lastPos = null;
  let stuckCount = 0;
  let chasing = false;
  let closingIn = false;
  let currentTargetId = null;
  let sprintJumpAirborne = false;
  let waterRescueUntil = 0;

  let activeWaypoint = null; // { x, y, z, kind, runnerKey, setAt }
  let searchStep = 0;
  let searchAnchor = null;

  function ensureRecord(username) {
    const key = username.toLowerCase();
    let rec = runnerMemory.get(key);
    if (!rec) {
      rec = {
        username,
        id: null,
        position: null,
        heading: { x: 0, z: 0 },
        lastSeenAt: 0,
        lastPortal: null,
        extrapolationStep: 0
      };
      runnerMemory.set(key, rec);
    }
    return rec;
  }

  /**
   * Called every tick (including during headstart!) to keep live positions
   * and smoothed escape headings for ALL runners.
   */
  function observeRunners(visibleEntities) {
    const now = Date.now();
    for (const entity of visibleEntities) {
      if (!entity?.username || !entity.position) continue;
      const key = entity.username.toLowerCase();
      if (runnerSet.size > 0 && !runnerSet.has(key)) continue;

      const rec = ensureRecord(entity.username);
      rec.id = entity.id;

      if (rec.position) {
        const dx = entity.position.x - rec.position.x;
        const dz = entity.position.z - rec.position.z;
        const stepDist = Math.hypot(dx, dz);
        if (stepDist > 0.15 && stepDist < 20) {
          const nx = dx / stepDist;
          const nz = dz / stepDist;
          // Smooth heading so jitter doesn't throw off escape direction
          const sx = rec.heading.x * 0.6 + nx * 0.4;
          const sz = rec.heading.z * 0.6 + nz * 0.4;
          const slen = Math.hypot(sx, sz) || 1;
          rec.heading = { x: sx / slen, z: sz / slen };
        }
      }

      rec.position = entity.position.clone();
      rec.lastSeenAt = now;
      rec.lastPortal = null;
      rec.extrapolationStep = 0;
    }
  }

  function follow(entity) {
    if (!entity?.position) return;
    observeRunners([entity]);
    activeWaypoint = null;
    searchAnchor = entity.position.clone();
    searchStep = 0;

    if (Date.now() < waterRescueUntil) return;

    // Avoid re-setting GoalFollow every tick when already chasing the same target
    if (chasing && currentTargetId === entity.id) return;
    chasing = true;
    currentTargetId = entity.id;
    bot.pathfinder.setGoal(new GoalFollow(entity, 1.5), true);
  }


  /**
   * Leads a fleeing runner along their movement heading to cut them off
   * instead of trailing directly behind their footsteps.
   */
  function intercept(entity) {
    if (!entity?.position || !bot.entity) return;
    observeRunners([entity]);
    activeWaypoint = null;
    searchAnchor = entity.position.clone();
    searchStep = 0;

    if (Date.now() < waterRescueUntil) return;

    const rec = runnerMemory.get(entity.username.toLowerCase());
    const dist = bot.entity.position.distanceTo(entity.position);
    const hLen = rec ? Math.hypot(rec.heading.x, rec.heading.z) : 0;

    if (hLen > 0.25 && dist >= 9 && dist <= 40) {
      const leadDist = Math.min(14, Math.max(5, dist * 0.42));
      const ix = entity.position.x + rec.heading.x * leadDist;
      const iz = entity.position.z + rec.heading.z * leadDist;
      chasing = true;
      currentTargetId = null;
      bot.pathfinder.setGoal(new GoalXZ(ix, iz), true);
      return;
    }

    follow(entity);
  }

  function pause() {
    chasing = false;
    currentTargetId = null;
  }

  function setClosingIn(active) {
    closingIn = Boolean(active);
  }

  function clearTracking() {
    runnerMemory.clear();
    visitedClues.clear();
    activeWaypoint = null;
    searchAnchor = null;
    searchStep = 0;
  }

  function stop() {
    chasing = false;
    closingIn = false;
    currentTargetId = null;
    activeWaypoint = null;
    sprintJumpAirborne = false;
    bot.pathfinder?.setGoal(null);
    safeClearControl(bot, 'sprint');
    safeClearControl(bot, 'jump');
    safeClearControl(bot, 'forward');
  }

  function getBestTrackableRecord(preferredName = null) {
    const now = Date.now();
    if (preferredName) {
      const pref = runnerMemory.get(preferredName.toLowerCase());
      if (pref && (pref.lastPortal || (pref.position && now - pref.lastSeenAt < trackTimeoutMs * 2))) {
        return pref;
      }
    }
    let best = null;
    for (const rec of runnerMemory.values()) {
      if (!rec.lastPortal && !rec.position) continue;
      if (!rec.lastPortal && now - rec.lastSeenAt > trackTimeoutMs * 2) continue;
      if (!best || (rec.lastPortal && !best.lastPortal) || rec.lastSeenAt > best.lastSeenAt) {
        best = rec;
      }
    }
    return best;
  }

  function findUnvisitedClue() {
    if (!bot.entity || !bot.findBlock) return null;
    const placed = bot._placedBlocks || new Set();
    const block = bot.findBlock({
      matching: b => {
        // Mineflayer can invoke findBlock matchers with an unloaded/null block
        // while scanning section boundaries. Ignore those entries safely.
        if (!b?.position || !CLUE_BLOCKS.has(b.name)) return false;
        const k = posKey(b.position);
        return !placed.has(k) && !visitedClues.has(k);
      },
      maxDistance: 36
    });
    return block || null;
  }

  function pickNextWaypoint(preferredName = null) {
    if (!bot.entity) return null;
    const now = Date.now();
    const rec = getBestTrackableRecord(preferredName);

    // Stage 1: Portal sighting
    if (rec?.lastPortal) {
      return {
        x: rec.lastPortal.x,
        y: rec.lastPortal.y,
        z: rec.lastPortal.z,
        kind: 'PORTAL',
        runnerKey: rec.username.toLowerCase(),
        range: 0,
        setAt: now
      };
    }

    // Stage 2: Last known position -> Extrapolate along escape heading!
    if (rec?.position) {
      if (rec.extrapolationStep === 0) {
        rec.extrapolationStep = 1;
        return {
          x: rec.position.x,
          y: rec.position.y,
          z: rec.position.z,
          kind: 'LAST_KNOWN',
          runnerKey: rec.username.toLowerCase(),
          range: 3,
          setAt: now
        };
      }

      const hLen = Math.hypot(rec.heading.x, rec.heading.z);
      if (hLen > 0.2 && rec.extrapolationStep <= 2) {
        const dist = rec.extrapolationStep === 1 ? 45 : 90;
        rec.extrapolationStep += 1;
        const targetX = rec.position.x + rec.heading.x * dist;
        const targetZ = rec.position.z + rec.heading.z * dist;
        logger.log(
          `Extrapolating ${rec.username}'s trail ${dist}m ${headingToCompass(rec.heading.x, rec.heading.z) || ''} -> (${Math.round(targetX)}, ${Math.round(targetZ)})`
        );
        return {
          x: targetX,
          y: null,
          z: targetZ,
          kind: 'EXTRAPOLATE',
          runnerKey: rec.username.toLowerCase(),
          range: 6,
          setAt: now
        };
      }
    }

    // Stage 3: Player-made clue nearby (torches, crafting tables, furnaces, portals)
    const clue = findUnvisitedClue();
    if (clue) {
      visitedClues.add(posKey(clue.position));
      logger.log(`Investigating player clue (${clue.name}) at ${clue.position}`);
      return {
        x: clue.position.x,
        y: clue.position.y,
        z: clue.position.z,
        kind: 'CLUE',
        runnerKey: null,
        range: 3,
        setAt: now
      };
    }

    // Stage 4: Expanding spiral search around last known anchor or spawn
    if (!searchAnchor) {
      searchAnchor = (rec?.position || bot.entity.position).clone();
    }
    const ring = Math.min(3, Math.floor(searchStep / 6));
    const radii = [35, 65, 95, Math.max(100, searchRadius)];
    const radius = radii[ring];
    const angle = (searchStep % 6) * (Math.PI / 3) + ring * 0.5;
    searchStep = (searchStep + 1) % 24;

    const sx = searchAnchor.x + Math.cos(angle) * radius;
    const sz = searchAnchor.z + Math.sin(angle) * radius;
    logger.log(`Sweeping search sector #${searchStep} -> (${Math.round(sx)}, ${Math.round(sz)})`);
    return {
      x: sx,
      y: null,
      z: sz,
      kind: 'SPIRAL_SEARCH',
      runnerKey: null,
      range: 8,
      setAt: now
    };
  }

  /**
   * Pursues last known runner positions, escape headings, clues, or an active
   * expanding search pattern so the bot NEVER gets stuck mining forever.
   */
  function pursueOrSearch(preferredName = null) {
    if (!bot.entity) return false;
    if (Date.now() < waterRescueUntil) return true;

    const now = Date.now();
    if (activeWaypoint) {
      const dx = bot.entity.position.x - activeWaypoint.x;
      const dz = bot.entity.position.z - activeWaypoint.z;
      const horizDist = Math.hypot(dx, dz);
      const arrived = activeWaypoint.y !== null
        ? Math.hypot(dx, bot.entity.position.y - activeWaypoint.y, dz) <= (activeWaypoint.range + 1.5)
        : horizDist <= (activeWaypoint.range + 2);
      const expired = now - activeWaypoint.setAt > Math.min(trackTimeoutMs, 22000);

      if (arrived || expired) {
        if (activeWaypoint.kind === 'PORTAL' && activeWaypoint.runnerKey) {
          const rec = runnerMemory.get(activeWaypoint.runnerKey);
          if (rec) rec.lastPortal = null;
        }
        activeWaypoint = null;
      }
    }

    if (!activeWaypoint) {
      activeWaypoint = pickNextWaypoint(preferredName);
      if (!activeWaypoint) return false;

      chasing = true;
      currentTargetId = null;
      if (activeWaypoint.y !== null) {
        bot.pathfinder.setGoal(
          new GoalNear(activeWaypoint.x, activeWaypoint.y, activeWaypoint.z, activeWaypoint.range),
          true
        );
      } else {
        bot.pathfinder.setGoal(new GoalXZ(activeWaypoint.x, activeWaypoint.z), true);
      }
    }

    return true;
  }

  function getRunnerSnapshots(visibleEntities = []) {
    const now = Date.now();
    const visibleByKey = new Map();
    for (const e of visibleEntities) {
      if (e?.username) visibleByKey.set(e.username.toLowerCase(), e);
    }

    const allNames = new Set([
      ...runnerNames,
      ...[...runnerMemory.values()].map(r => r.username)
    ]);

    const result = [];
    for (const name of allNames) {
      const key = name.toLowerCase();
      const vis = visibleByKey.get(key);
      const rec = runnerMemory.get(key);
      if (vis && bot.entity) {
        const mainHand = vis.equipment?.[0]?.name || 'unknown';
        const offHand = vis.equipment?.[1]?.name || 'none';
        result.push({
          username: vis.username,
          visible: true,
          distance: Math.round(bot.entity.position.distanceTo(vis.position)),
          yDiff: Math.round(vis.position.y - bot.entity.position.y),
          heldItem: mainHand,
          hasShield: mainHand === 'shield' || offHand === 'shield',
          heading: rec ? headingToCompass(rec.heading.x, rec.heading.z) : null,
          lastPortal: false,
          lastKnownSecAgo: 0
        });
      } else {
        result.push({
          username: rec?.username || name,
          visible: false,
          distance: rec?.position && bot.entity ? Math.round(bot.entity.position.distanceTo(rec.position)) : null,
          yDiff: null,
          heldItem: null,
          hasShield: false,
          heading: rec ? headingToCompass(rec.heading.x, rec.heading.z) : null,
          lastPortal: Boolean(rec?.lastPortal),
          lastKnownSecAgo: rec?.lastSeenAt ? Math.round((now - rec.lastSeenAt) / 1000) : null
        });
      }
    }
    return result;
  }

  // Real-time sprint-jumping & water buoyancy controller on every physics tick
  function onPhysicsTick() {
    if (!bot.entity) return;

    // 1. Water buoyancy: NEVER sink or drown while in water
    if (bot.entity.isInWater) {
      sprintJumpAirborne = false;
      try { bot.setControlState('jump', true); } catch {}
      if (chasing || closingIn) {
        try { bot.setControlState('sprint', (bot.food ?? 20) > 6); } catch {}
      }
      return;
    }

    // 2. Active sprint-jumping during chase, search, or closing distance in combat
    if (!sprintJump || (!chasing && !closingIn)) {
      if (sprintJumpAirborne) {
        sprintJumpAirborne = false;
        safeClearControl(bot, 'jump');
      }
      return;
    }

    const vx = bot.entity.velocity?.x || 0;
    const vz = bot.entity.velocity?.z || 0;
    const horizSpeed = Math.hypot(vx, vz);

    if ((bot.food ?? 20) > 6 && horizSpeed > 0.08 && !bot.targetDigBlock) {
      try { bot.setControlState('sprint', true); } catch {}
    }

    if (bot.entity.onGround) {
      if (horizSpeed > 0.13 && canSafelySprintJump(bot)) {
        try {
          bot.setControlState('jump', true);
          sprintJumpAirborne = true;
        } catch {}
      } else if (sprintJumpAirborne) {
        sprintJumpAirborne = false;
        safeClearControl(bot, 'jump');
      }
    } else if (sprintJumpAirborne) {
      // Release jump once airborne so it never stays stuck on landing
      sprintJumpAirborne = false;
      safeClearControl(bot, 'jump');
    }
  }

  async function escapeWater(now) {
    logger.log('Stuck in water — executing water escape maneuver');
    waterRescueUntil = Date.now() + 2500;

    // If a riverbank block right ahead is blocking our climb out, dig a 1-block ramp
    const fwd = forwardOffsetFromYaw(bot.entity.yaw, 1.2);
    const feetAhead = bot.blockAt(now.offset(fwd.x, 0, fwd.z));
    const headAhead = bot.blockAt(now.offset(fwd.x, 1, fwd.z));
    const bankBlock =
      (headAhead && headAhead.boundingBox === 'block' && bot.canDigBlock(headAhead) && headAhead) ||
      (feetAhead && feetAhead.boundingBox === 'block' && bot.canDigBlock(feetAhead) && feetAhead);

    if (bankBlock) {
      await equipBestToolForBlock(bot, bankBlock);
      await bot.dig(bankBlock).catch(() => {});
    }

    // Swim directly toward nearest dry shore block
    const shore = findNearestShore(bot, 18);
    if (shore) {
      bot.pathfinder?.setGoal(new GoalNear(shore.x, shore.y, shore.z, 1), true);
      try {
        await bot.lookAt(shore.offset(0.5, 0.5, 0.5), true);
        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
        bot.setControlState('sprint', true);
        await sleep(1100);
      } catch {} finally {
        safeClearControl(bot, 'forward');
        safeClearControl(bot, 'jump');
      }
    } else {
      // Open ocean: force swim forward + jump toward current yaw
      try {
        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
        bot.setControlState('sprint', true);
        await sleep(1200);
      } catch {} finally {
        safeClearControl(bot, 'forward');
        safeClearControl(bot, 'jump');
      }
    }
    // Force waypoint refresh after escaping water
    currentTargetId = null;
    activeWaypoint = null;
  }

  async function stuckCheck() {
    if (!chasing || !bot.entity) return;
    const now = bot.entity.position;
    if (lastPos && now.distanceTo(lastPos) < 1.2) {
      stuckCount += 1;

      // Dedicated water-stuck handler
      if (bot.entity.isInWater) {
        await escapeWater(now);
        lastPos = bot.entity.position.clone();
        return;
      }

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
            await sleep(150);
            await bot.placeBlock(under, UP);
          } catch {} finally {
            safeClearControl(bot, 'jump');
          }
        }
      }

      // If stuck 2+ intervals in a row, reset pathfinder goal & nudge sideways
      if (stuckCount >= 2) {
        stuckCount = 0;
        currentTargetId = null;
        activeWaypoint = null;
        bot.pathfinder?.setGoal(null);
        const side = Math.random() < 0.5 ? 'left' : 'right';
        try {
          bot.setControlState(side, true);
          bot.setControlState('jump', true);
          await sleep(300);
        } catch {} finally {
          safeClearControl(bot, side);
          safeClearControl(bot, 'jump');
        }
      }
    } else {
      stuckCount = 0;
    }
    lastPos = now.clone();
  }

  function onEntityGone(entity) {
    if (!entity?.username || !entity.position) return;
    const key = entity.username.toLowerCase();
    if (runnerSet.size > 0 && !runnerSet.has(key)) return;

    const rec = ensureRecord(entity.username);
    rec.position = entity.position.clone();
    rec.lastSeenAt = Date.now();
    rec.extrapolationStep = 0;

    const portal = bot.findBlock({
      matching: b => b.name === 'nether_portal' || b.name === 'end_portal',
      maxDistance: 32,
      point: rec.position
    });
    if (portal) {
      rec.lastPortal = portal.position.clone();
      logger.log(`Runner ${entity.username} entered ${portal.name} at ${rec.lastPortal}`);
    } else {
      rec.lastPortal = null;
      const dir = headingToCompass(rec.heading.x, rec.heading.z);
      logger.log(
        `Runner ${entity.username} left sight at (${Math.round(rec.position.x)}, ${Math.round(rec.position.z)})` +
        (dir ? ` heading ${dir}` : '')
      );
    }
  }

  bot.on('physicsTick', onPhysicsTick);
  bot.on('entityGone', onEntityGone);

  // Reset portal tracking after dimension switch / respawn
  bot.on('spawn', () => {
    activeWaypoint = null;
    for (const rec of runnerMemory.values()) {
      rec.lastPortal = null;
    }
  });

  const watchdog = setInterval(stuckCheck, 2000);
  watchdog.unref?.();

  return {
    observeRunners,
    follow,
    intercept,
    pause,
    stop,
    setClosingIn,
    pursueOrSearch,
    clearTracking,
    getRunnerSnapshots,
    get activeModeDetail() { return activeWaypoint?.kind || (chasing ? 'FOLLOW' : 'IDLE'); },
    get hasActiveLead() { return Boolean(getBestTrackableRecord()); },
    destroy() {
      clearInterval(watchdog);
      bot.off?.('physicsTick', onPhysicsTick);
      bot.off?.('entityGone', onEntityGone);
    }
  };
}

