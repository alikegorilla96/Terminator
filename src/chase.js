import pathfinderApi from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import {
  UP,
  findBoatItem,
  hasBoat,
  isHazardBlock,
  isRecentBotEdit,
  safeClearControl,
  sleep
} from './utils.js';

const { GoalNear, GoalFollow, GoalXZ } = pathfinderApi.goals;

const PLAYER_CLUE_BLOCKS = new Set([
  'crafting_table',
  'furnace',
  'lit_furnace',
  'torch',
  'wall_torch',
  'cobblestone',
  'nether_portal',
  'oak_planks',
  'spruce_planks',
  'birch_planks',
  'jungle_planks',
  'acacia_planks',
  'dark_oak_planks',
  'cherry_planks',
  'mangrove_planks',
  'pale_oak_planks',
  'end_portal',
  'end_portal_frame'
]);

const VILLAGE_MARKER_BLOCKS = new Set([
  'hay_block',
  'composter',
  'bell',
  'lectern',
  'barrel',
  'blast_furnace',
  'smoker',
  'cartography_table',
  'fletching_table',
  'loom',
  'grindstone'
]);

const SUSPICIOUS_SOUND_REGEX = /block\.(stone|wood|deepslate|gravel|dirt|sand|metal|chest|wooden_door|iron_door)\.(break|place|open|close)|entity\.player\.(hurt|swim|splash|attack)|block\.portal\.(trigger|travel)|item\.flintandsteel/;

function isWaterBlock(block) {
  return Boolean(block && (block.name === 'water' || block.name === 'flowing_water'));
}

function isSolidBlock(block) {
  return Boolean(block && block.boundingBox === 'block' && !isWaterBlock(block));
}

function isAirLike(block) {
  return !block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air';
}

function isBoatEntity(entity) {
  const n = (entity?.name || entity?.displayName || '').toLowerCase();
  return n.includes('boat') || n.includes('raft');
}

function vectorToCompass(dx, dz) {
  const len = Math.hypot(dx, dz);
  if (len < 0.05) return null;
  const angle = Math.atan2(dz, dx) * (180 / Math.PI); // 0=E, 90=S, -90=N, 180=W
  const dirs = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'];
  const idx = Math.round(((angle + 360) % 360) / 45) % 8;
  return dirs[idx];
}

export function createChaseController(bot, config, { onStatus = () => {} } = {}) {
  const runnerNames = new Set(config.runners || []);
  const runnerMemory = new Map();
  let lastClue = null; // { pos, kind, at, priority }
  let currentMode = 'IDLE';

  // Sprint-jump & rubberband awareness
  let lastPosSample = null;
  let lastPosSampleAt = 0;
  let rubberbandCooldownUntil = 0;
  let lastSprintJumpAt = 0;

  // True 1.13+ sprint-swim state (fixes Mineflayer #4212 stale oxygenLevel)
  let inManualSwim = false;
  let submergedSince = 0;
  let surfacingUntil = 0;
  let waterStuckSince = 0;
  let lastWaterProgressPos = null;

  // Real #4222 boat packet controller state
  let boatInterval = null;
  let boatMountedAt = 0;
  let boatTargetPos = null;
  let boatVelocity = new Vec3(0, 0, 0);
  let lastBoatAttemptAt = 0;
  let boatActive = false;

  // Portal transition lock (Java 1.21.11 survival portal delay = 4s)
  let portalHoldUntil = 0;
  let portalDimensionBefore = null;

  // Frontier search spiral state
  let searchAngle = Math.random() * Math.PI * 2;
  let searchRadiusStep = 0;
  let activeSearchGoal = null;
  let activeSearchGoalAt = 0;

  // --- Sensory Fusion Listeners ---

  function recordClue(pos, kind, priority = 1) {
    if (!pos || !bot.entity) return;
    if (isRecentBotEdit(bot, pos, 5000)) return;
    const dist = bot.entity.position.distanceTo(pos);
    if (dist < 2.2 || dist > 96) return;
    const now = Date.now();
    if (!lastClue || priority >= lastClue.priority || now - lastClue.at > 15000) {
      lastClue = { pos: pos.clone(), kind, at: now, priority };
    }
  }

  // 1. Sound effect packet listener (coords are fixed-point / 8 in Java protocol)
  bot._client?.on?.('sound_effect', (pkt) => {
    try {
      if (!bot.entity || !pkt) return;
      const soundName = String(pkt.soundName || pkt.sound || '');
      if (soundName && !SUSPICIOUS_SOUND_REGEX.test(soundName)) return;
      if (typeof pkt.x !== 'number' || typeof pkt.y !== 'number' || typeof pkt.z !== 'number') return;
      const pos = new Vec3(pkt.x / 8, pkt.y / 8, pkt.z / 8);
      if (bot.entity.position.distanceTo(pos) < 2.8) return;
      recordClue(pos, `sound:${soundName || 'activity'}`, 2);
    } catch {}
  });

  // 2. Live block-breaking progress listener
  bot.on?.('blockBreakProgressObserved', (block, stage, entity) => {
    try {
      if (!block?.position || !bot.entity) return;
      if (entity && entity.id === bot.entity.id) return;
      recordClue(block.position, `mining:${block.name}`, 3);
    } catch {}
  });

  // 3. Block update listener (runner torches, crafting tables, bridges, portals)
  bot.on?.('blockUpdate', (oldBlock, newBlock) => {
    try {
      if (!newBlock?.position || !bot.entity) return;
      if (oldBlock && oldBlock.name === newBlock.name) return;
      if (!PLAYER_CLUE_BLOCKS.has(newBlock.name)) return;
      if (isRecentBotEdit(bot, newBlock.position, 5000)) return;
      const prio = newBlock.name === 'nether_portal' ? 4 : 2;
      recordClue(newBlock.position, `placed:${newBlock.name}`, prio);
    } catch {}
  });

  // 4. Server passenger dismount listener (catches forced boat exits immediately)
  bot._client?.on?.('set_passengers', (pkt) => {
    try {
      if (!boatActive || !bot.entity || !pkt) return;
      const passengers = Array.isArray(pkt.passengers) ? pkt.passengers : [];
      if (bot.vehicle && pkt.entityId === bot.vehicle.id && !passengers.includes(bot.entity.id)) {
        stopBoatLoop();
      }
    } catch {}
  });

  // 5. Post-portal step-out on dimension change
  bot.on?.('spawn', () => {
    stopBoatLoop();
    inManualSwim = false;
    submergedSince = 0;
    if (portalHoldUntil > 0 && portalDimensionBefore && bot.game?.dimension !== portalDimensionBefore) {
      portalHoldUntil = 0;
      portalDimensionBefore = null;
      onStatus(`Portal crossed into ${bot.game?.dimension || 'new dimension'}!`);
      // Step 2-3 blocks out of portal frame so we don't re-trigger it
      setTimeout(() => {
        try {
          bot.setControlState('forward', true);
          bot.setControlState('sprint', true);
          setTimeout(() => {
            safeClearControl(bot, 'forward');
            safeClearControl(bot, 'sprint');
          }, 650);
        } catch {}
      }, 300);
    }
  });

  // --- Runner Observation & Velocity Tracking ---

  function updateRunnerObservations() {
    const now = Date.now();
    const visible = [];

    for (const name of runnerNames) {
      const player = bot.players?.[name];
      const entity = player?.entity;
      let mem = runnerMemory.get(name) || {
        username: name,
        lastPos: null,
        lastSeenAt: 0,
        velocity: new Vec3(0, 0, 0),
        heading: null,
        dimension: bot.game?.dimension || 'overworld',
        lastPortalPos: null,
        hasShield: false
      };

      if (entity && entity.position) {
        const pos = entity.position.clone();
        if (mem.lastPos && now - mem.lastSeenAt > 120 && now - mem.lastSeenAt < 4000) {
          const dt = (now - mem.lastSeenAt) / 1000;
          const vx = (pos.x - mem.lastPos.x) / dt;
          const vz = (pos.z - mem.lastPos.z) / dt;
          // Exponential smoothing for stable velocity/heading
          mem.velocity = new Vec3(
            mem.velocity.x * 0.5 + vx * 0.5,
            0,
            mem.velocity.z * 0.5 + vz * 0.5
          );
          const comp = vectorToCompass(mem.velocity.x, mem.velocity.z);
          if (comp) mem.heading = comp;
        }
        mem.lastPos = pos;
        mem.lastSeenAt = now;
        mem.dimension = bot.game?.dimension || 'overworld';

        // Check if runner is standing in or right next to a portal
        const nearPortal = bot.findBlock({
          point: pos,
          matching: b => b?.name === 'nether_portal' || b?.name === 'end_portal',
          maxDistance: 5
        });
        if (nearPortal) {
          mem.lastPortalPos = nearPortal.position.clone();
        }

        // Check if runner has shield equipped in offhand/hand
        const eq = entity.equipment || [];
        mem.hasShield = eq.some(e => e && e.name === 'shield');

        visible.push({
          username: name,
          entity,
          pos,
          distance: bot.entity.position.distanceTo(pos),
          velocity: mem.velocity.clone(),
          heading: mem.heading,
          hasShield: mem.hasShield
        });
      }

      runnerMemory.set(name, mem);
    }

    visible.sort((a, b) => a.distance - b.distance);
    return visible;
  }

  function getRunnerSnapshots() {
    const now = Date.now();
    const out = [];
    for (const name of runnerNames) {
      const player = bot.players?.[name];
      const entity = player?.entity;
      const mem = runnerMemory.get(name);
      if (entity && entity.position && bot.entity) {
        out.push({
          username: name,
          visible: true,
          distance: Math.round(bot.entity.position.distanceTo(entity.position)),
          yDiff: Math.round(entity.position.y - bot.entity.position.y),
          heading: mem?.heading || null,
          hasShield: Boolean(mem?.hasShield),
          lastPortal: Boolean(mem?.lastPortalPos),
          lastKnownSecAgo: 0
        });
      } else {
        out.push({
          username: name,
          visible: false,
          distance: mem?.lastPos && bot.entity ? Math.round(bot.entity.position.distanceTo(mem.lastPos)) : null,
          yDiff: null,
          heading: mem?.heading || null,
          hasShield: Boolean(mem?.hasShield),
          lastPortal: Boolean(mem?.lastPortalPos),
          lastKnownSecAgo: mem?.lastSeenAt ? Math.round((now - mem.lastSeenAt) / 1000) : null
        });
      }
    }
    return out;
  }

  function getRecentClueSummary() {
    if (!lastClue || Date.now() - lastClue.at > 45000 || !bot.entity) return null;
    return {
      kind: lastClue.kind,
      dist: Math.round(bot.entity.position.distanceTo(lastClue.pos)),
      secAgo: Math.round((Date.now() - lastClue.at) / 1000)
    };
  }

  // --- Water Crossing Detection & True 1.13+ Sprint-Swim ---

  function countWaterAhead(targetPos, maxCheck = 26) {
    if (!bot.entity || !targetPos) return 0;
    const start = bot.entity.position;
    const dx = targetPos.x - start.x;
    const dz = targetPos.z - start.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 4) return 0;
    const ux = dx / dist;
    const uz = dz / dist;
    const limit = Math.min(maxCheck, Math.floor(dist));
    let waterCount = 0;
    for (let step = 2; step <= limit; step += 2) {
      const x = Math.floor(start.x + ux * step);
      const z = Math.floor(start.z + uz * step);
      const y = Math.floor(start.y);
      const b0 = bot.blockAt(new Vec3(x, y, z));
      const b1 = bot.blockAt(new Vec3(x, y - 1, z));
      if (isWaterBlock(b0) || isWaterBlock(b1)) {
        waterCount += 2;
      } else if (waterCount > 0) {
        break;
      }
    }
    return waterCount;
  }

  function stopManualSwim() {
    if (!inManualSwim) return;
    inManualSwim = false;
    submergedSince = 0;
    safeClearControl(bot, 'forward');
    safeClearControl(bot, 'sprint');
    safeClearControl(bot, 'jump');
  }

  /**
   * True 1.13-1.21.11 sprint-swimming (~5.61 m/s vs ~2.0 m/s dog-paddling).
   * Bypasses mineflayer-pathfinder (which refuses underwater nodes) and guards
   * against Mineflayer #4212 stale oxygenLevel via an 8s submersion timer.
   */
  function tickSprintSwim(targetPos) {
    if (!bot.entity || !targetPos) return false;
    const pos = bot.entity.position;
    const inWater = Boolean(bot.entity.isInWater);
    if (!inWater) {
      stopManualSwim();
      waterStuckSince = 0;
      lastWaterProgressPos = null;
      return false;
    }

    const now = Date.now();
    const dx = targetPos.x - pos.x;
    const dz = targetPos.z - pos.z;
    const horizDist = Math.hypot(dx, dz);

    // Check if there is solid land immediately ahead (shore climb-out!)
    const ux = horizDist > 0.1 ? dx / horizDist : 0;
    const uz = horizDist > 0.1 ? dz / horizDist : 0;
    const aheadFoot = bot.blockAt(new Vec3(Math.floor(pos.x + ux * 1.1), Math.floor(pos.y), Math.floor(pos.z + uz * 1.1)));
    const aheadHead = bot.blockAt(new Vec3(Math.floor(pos.x + ux * 1.1), Math.floor(pos.y + 1), Math.floor(pos.z + uz * 1.1)));
    const blockAbove = bot.blockAt(pos.offset(0, 1.5, 0));
    const headUnderwater = isWaterBlock(bot.blockAt(pos.offset(0, 1.2, 0)));

    // Only hijack from pathfinder when open water is ahead (not stuck against shore wall)
    const waterAhead = countWaterAhead(targetPos, 14);
    const atShoreWall = isSolidBlock(aheadFoot) && !isWaterBlock(aheadFoot);
    if (atShoreWall && !isSolidBlock(aheadHead)) {
      // Climbing onto shore: jump + forward out of water
      if (!inManualSwim) {
        bot.pathfinder?.setGoal(null);
        bot.pathfinder?.stop?.();
        inManualSwim = true;
      }
      const yaw = Math.atan2(-dx, -dz);
      bot.look(yaw, 0.05, true).catch(() => {});
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
      bot.setControlState('jump', true);
      return true;
    }

    if (waterAhead < 4 && horizDist < 6) {
      stopManualSwim();
      return false;
    }

    // Track water-stuck escalation (if barely moved in 4s, let pathfinder climb out)
    if (!lastWaterProgressPos || pos.distanceTo(lastWaterProgressPos) > 1.8) {
      lastWaterProgressPos = pos.clone();
      waterStuckSince = now;
    } else if (now - waterStuckSince > 4500) {
      stopManualSwim();
      return false;
    }

    // Take clean ownership from pathfinder
    if (!inManualSwim) {
      bot.pathfinder?.setGoal(null);
      bot.pathfinder?.stop?.();
      inManualSwim = true;
      currentMode = 'SPRINT_SWIM';
    }

    if (headUnderwater) {
      if (!submergedSince) submergedSince = now;
    } else {
      submergedSince = 0;
    }

    // Breath guard: surface if oxygen <= 8 OR submerged > 8s (handles stale oxygenLevel #4212)
    const lowAir = (bot.oxygenLevel ?? 20) <= 8 || (submergedSince > 0 && now - submergedSince > 8000);
    if (lowAir && now >= surfacingUntil) {
      surfacingUntil = now + 1800;
    }

    const yaw = Math.atan2(-dx, -dz);
    if (now < surfacingUntil) {
      bot.look(yaw, 0.45, true).catch(() => {});
      bot.setControlState('forward', true);
      bot.setControlState('sprint', false);
      bot.setControlState('jump', true);
    } else if (!headUnderwater && isWaterBlock(bot.blockAt(pos.offset(0, -0.5, 0)))) {
      // Dive slightly to enter horizontal 1.13+ sprint-swim pose (NEVER hold jump!)
      bot.look(yaw, -0.28, true).catch(() => {});
      bot.setControlState('jump', false);
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
    } else {
      // Horizontal high-speed sprint-swim (pitch ~0, jump=false, forward=true, sprint=true)
      const pitch = isSolidBlock(blockAbove) ? -0.1 : 0.0;
      bot.look(yaw, pitch, true).catch(() => {});
      bot.setControlState('jump', false);
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
    }

    return true;
  }

  // --- Real #4222 Boat Packet Controller ---

  function stopBoatLoop() {
    if (boatInterval) {
      clearInterval(boatInterval);
      boatInterval = null;
    }
    boatActive = false;
    boatTargetPos = null;
    boatVelocity = new Vec3(0, 0, 0);
  }

  async function dismountAndRecoverBoat(safeToRecover = false) {
    stopBoatLoop();
    const prevBoat = bot.vehicle;
    try {
      if (bot.vehicle) {
        await Promise.race([bot.dismount(), sleep(1500)]);
      }
    } catch {}
    try {
      bot._client?.write?.('steer_boat', { leftPaddle: false, rightPaddle: false });
    } catch {}

    // Optionally break and reclaim boat if not in active close PvP
    if (safeToRecover && prevBoat && prevBoat.isValid && bot.entity &&
        bot.entity.position.distanceTo(prevBoat.position) <= 4.5) {
      try {
        for (let i = 0; i < 4 && prevBoat.isValid; i++) {
          bot.attack(prevBoat);
          await sleep(180);
        }
      } catch {}
    }
  }

  /**
   * Drives a 50ms packet loop while mounted in a boat to bypass Mineflayer #4222
   * (where bot.on('mount') pauses physicsTick and bot.moveVehicle moves 0.00 blocks).
   */
  function startBoatPacketLoop() {
    stopBoatLoop();
    boatActive = true;
    boatMountedAt = Date.now();
    boatVelocity = new Vec3(0, 0, 0);
    currentMode = 'BOAT_CHASE';

    bot.pathfinder?.setGoal(null);
    bot.pathfinder?.stop?.();

    boatInterval = setInterval(() => {
      if (!boatActive || !bot.entity || !bot.vehicle || !boatTargetPos) {
        stopBoatLoop();
        return;
      }

      const vPos = bot.vehicle.position || bot.entity.position;
      const dx = boatTargetPos.x - vPos.x;
      const dz = boatTargetPos.z - vPos.z;
      const horizDist = Math.hypot(dx, dz);

      // Dismount if close to target or if mounted > 25s with no progress
      if (horizDist <= 6.5 || Date.now() - boatMountedAt > 25000) {
        dismountAndRecoverBoat(horizDist > 10).catch(() => {});
        return;
      }

      const ux = dx / horizDist;
      const uz = dz / horizDist;

      // Check solid shore block right ahead of boat
      const aheadPos = new Vec3(Math.floor(vPos.x + ux * 1.6), Math.floor(vPos.y), Math.floor(vPos.z + uz * 1.6));
      const aheadUp = new Vec3(Math.floor(vPos.x + ux * 1.6), Math.floor(vPos.y + 1), Math.floor(vPos.z + uz * 1.6));
      if (isSolidBlock(bot.blockAt(aheadPos)) || isSolidBlock(bot.blockAt(aheadUp))) {
        dismountAndRecoverBoat(horizDist > 12).catch(() => {});
        return;
      }

      // Vanilla IN_WATER boat physics: friction 0.9, accel 0.04 blocks/tick (~8 m/s max)
      boatVelocity.x = boatVelocity.x * 0.9 + ux * 0.04;
      boatVelocity.z = boatVelocity.z * 0.9 + uz * 0.04;
      const speed = Math.hypot(boatVelocity.x, boatVelocity.z);
      const maxPerTick = 0.39; // ~7.8 blocks/sec (safe under Paper boat anticheat)
      if (speed > maxPerTick) {
        boatVelocity.x = (boatVelocity.x / speed) * maxPerTick;
        boatVelocity.z = (boatVelocity.z / speed) * maxPerTick;
      }

      const nextX = vPos.x + boatVelocity.x;
      const nextZ = vPos.z + boatVelocity.z;
      // Keep boat floating on water surface
      const waterHere = bot.blockAt(new Vec3(Math.floor(nextX), Math.floor(vPos.y), Math.floor(nextZ)));
      const waterAbove = bot.blockAt(new Vec3(Math.floor(nextX), Math.floor(vPos.y + 1), Math.floor(nextZ)));
      let nextY = vPos.y;
      if (isWaterBlock(waterAbove)) nextY += 0.08;
      else if (!isWaterBlock(waterHere)) nextY = Math.floor(vPos.y) + 0.05;

      // Update local vehicle position & send raw protocol packets
      vPos.x = nextX;
      vPos.y = nextY;
      vPos.z = nextZ;

      const yawRad = Math.atan2(-dx, -dz);
      const yawDeg = (-Math.atan2(dx, dz) * 180) / Math.PI;

      try {
        bot._client.write('steer_boat', { leftPaddle: true, rightPaddle: true });
        bot._client.write('look', { yaw: yawDeg, pitch: 0, onGround: false });
        bot._client.write('vehicle_move', {
          x: nextX,
          y: nextY,
          z: nextZ,
          yaw: yawDeg,
          pitch: 0
        });
        bot.entity.yaw = yawRad;
      } catch {
        stopBoatLoop();
      }
    }, 50);
    boatInterval.unref?.();
  }

  async function tryDeployBoat(targetPos) {
    if (boatActive || bot.vehicle) return true;
    const now = Date.now();
    if (now - lastBoatAttemptAt < 10000) return false;
    if (!hasBoat(bot)) return false;

    const waterWidth = countWaterAhead(targetPos, 28);
    if (waterWidth < 12) return false;

    const boatItem = findBoatItem(bot);
    if (!boatItem) return false;

    // Find a water surface block near the bot toward targetPos
    const waterBlock = bot.findBlock({
      matching: b => Boolean(b?.position && isWaterBlock(b) && isAirLike(bot.blockAt(b.position.plus(UP)))),
      maxDistance: 5
    });
    if (!waterBlock) return false;

    lastBoatAttemptAt = now;
    stopManualSwim();
    bot.pathfinder?.setGoal(null);
    bot.pathfinder?.stop?.();

    try {
      await bot.equip(boatItem, 'hand');
      await bot.lookAt(waterBlock.position.offset(0.5, 1.0, 0.5), true);
      try {
        await Promise.race([
          bot.placeEntity(waterBlock, UP),
          sleep(2500).then(() => { throw new Error('placeEntity timeout'); })
        ]);
      } catch {
        bot.activateItem();
      }

      await sleep(350);
      const boatEnt = bot.nearestEntity(e =>
        isBoatEntity(e) && e.position && bot.entity.position.distanceTo(e.position) <= 5.5
      );
      if (!boatEnt) return false;

      await Promise.race([
        bot.mount(boatEnt),
        sleep(2500).then(() => { throw new Error('mount timeout'); })
      ]);

      if (bot.vehicle) {
        boatTargetPos = targetPos.clone();
        onStatus(`Deployed ${boatItem.name} across ${waterWidth}m water!`);
        startBoatPacketLoop();
        return true;
      }
    } catch {
      // Fall back cleanly to sprint-swim
    }
    return false;
  }

  // --- Rubberband-Aware Sprint-Jump on Land ---

  function tickSprintJump() {
    if (!config.sprintJump || !bot.entity || boatActive || inManualSwim || bot.entity.isInWater) return;
    const now = Date.now();
    const pos = bot.entity.position;

    if (lastPosSample && now - lastPosSampleAt < 350) {
      // Detect Paper rubberband snap-back (instant backward jump > 1.5m while moving forward)
      const moved = pos.distanceTo(lastPosSample);
      if (moved > 2.4 && bot.entity.onGround) {
        rubberbandCooldownUntil = now + 4000;
      }
    }
    lastPosSample = pos.clone();
    lastPosSampleAt = now;

    if (now < rubberbandCooldownUntil) return;
    if (!bot.pathfinder?.isMoving?.()) return;

    bot.setControlState('sprint', true);
    if (bot.entity.onGround && now - lastSprintJumpAt > 420 && (bot.food ?? 20) > 6) {
      // Don't sprint-jump when ceiling is low (2-high tunnel) or right next to lava
      const headClear = isAirLike(bot.blockAt(pos.offset(0, 2.2, 0)));
      const belowSafe = !isHazardBlock(bot.blockAt(pos.offset(0, -1, 0)));
      if (headClear && belowSafe) {
        lastSprintJumpAt = now;
        bot.setControlState('jump', true);
        setTimeout(() => safeClearControl(bot, 'jump'), 110);
      }
    }
  }

  // --- Village Suppression & Frontier Search ---

  function isVillageArea(pos) {
    const markers = bot.findBlocks({
      point: pos,
      matching: b => VILLAGE_MARKER_BLOCKS.has(b?.name),
      maxDistance: 18,
      count: 4
    });
    return markers.length >= 4;
  }

  function pickSearchTarget(preferredRunnerName = null) {
    const now = Date.now();

    // 1. Fresh sensory clue (sound, live mining, placed block) takes top priority
    if (lastClue && now - lastClue.at < 35000) {
      if (bot.entity.position.distanceTo(lastClue.pos) <= 5) {
        lastClue = null;
      } else {
        return { pos: lastClue.pos, label: `clue (${lastClue.kind})` };
      }
    }

    // 2. Last known runner position + extrapolate along their recorded escape heading
    const candidates = [...runnerMemory.values()]
      .filter(m => m.lastPos && now - m.lastSeenAt < (config.trackTimeoutMs || 60000) * 3)
      .sort((a, b) => {
        if (preferredRunnerName) {
          if (a.username === preferredRunnerName) return -1;
          if (b.username === preferredRunnerName) return 1;
        }
        return b.lastSeenAt - a.lastSeenAt;
      });

    if (candidates.length > 0) {
      const m = candidates[0];
      const ageSec = (now - m.lastSeenAt) / 1000;
      const distToLast = bot.entity.position.distanceTo(m.lastPos);
      if (distToLast > 8) {
        return { pos: m.lastPos, label: `${m.username}'s last pos` };
      }
      // Already reached lastPos -> extrapolate along escape velocity vector!
      const vLen = Math.hypot(m.velocity.x, m.velocity.z);
      if (vLen > 0.4 && ageSec < 120) {
        const pushDist = Math.min(75, Math.max(24, ageSec * 3.5));
        const extrap = new Vec3(
          m.lastPos.x + (m.velocity.x / vLen) * pushDist,
          bot.entity.position.y,
          m.lastPos.z + (m.velocity.z / vLen) * pushDist
        );
        return { pos: extrap, label: `${m.username}'s ${m.heading || 'escape'} trail` };
      }
    }

    // 3. Scan for non-village player-placed blocks (torches, crafting tables, furnaces)
    const clueBlock = bot.findBlock({
      matching: b => Boolean(b?.position && PLAYER_CLUE_BLOCKS.has(b.name) && !isRecentBotEdit(bot, b.position, 60000)),
      maxDistance: 48
    });
    if (clueBlock && !isVillageArea(clueBlock.position) &&
        bot.entity.position.distanceTo(clueBlock.position) > 6) {
      return { pos: clueBlock.position, label: `trail block (${clueBlock.name})` };
    }

    // 4. Expanding frontier spiral sweep
    if (!activeSearchGoal || now - activeSearchGoalAt > 14000 ||
        bot.entity.position.distanceTo(activeSearchGoal) < 8) {
      searchAngle += 1.05; // ~60 degrees per leg
      searchRadiusStep = Math.min(config.searchRadius || 140, 42 + ((searchRadiusStep + 22) % 100));
      activeSearchGoal = new Vec3(
        bot.entity.position.x + Math.cos(searchAngle) * searchRadiusStep,
        bot.entity.position.y,
        bot.entity.position.z + Math.sin(searchAngle) * searchRadiusStep
      );
      activeSearchGoalAt = now;
    }

    return { pos: activeSearchGoal, label: `frontier sweep (${Math.round(searchRadiusStep)}m)` };
  }

  // --- Main Chase Step ---

  async function chaseTarget(target, { strategy = 'HUNT' } = {}) {
    if (!bot.entity) return false;

    // Portal hold-still guard (4s Java survival portal delay)
    if (portalHoldUntil > 0) {
      if (Date.now() < portalHoldUntil) {
        bot.pathfinder?.setGoal(null);
        bot.clearControlStates();
        return true;
      }
      portalHoldUntil = 0;
    }

    // Handle AMBUSH_PORTAL strategy
    if (strategy === 'AMBUSH_PORTAL') {
      const portalMem = [...runnerMemory.values()].find(m => m.lastPortalPos);
      const portalPos = portalMem?.lastPortalPos ||
        bot.findBlock({ matching: b => b?.name === 'nether_portal', maxDistance: 48 })?.position;
      if (portalPos) {
        const dist = bot.entity.position.distanceTo(portalPos);
        if (dist <= 1.8) {
          portalDimensionBefore = bot.game?.dimension || 'overworld';
          portalHoldUntil = Date.now() + 6500;
          bot.pathfinder?.setGoal(null);
          bot.clearControlStates();
          currentMode = 'PORTAL_CROSS';
          onStatus('Holding inside portal to follow runner...');
          return true;
        }
        bot.pathfinder.setGoal(new GoalNear(portalPos.x, portalPos.y, portalPos.z, 1), true);
        currentMode = 'PORTAL_APPROACH';
        return true;
      }
    }

    // Determine target position (visible runner, cut-off intercept point, or search target)
    let destPos = null;
    if (target && target.entity && target.entity.position) {
      destPos = target.entity.position.clone();
      if (strategy === 'CUT_OFF' && target.velocity) {
        const speed = Math.hypot(target.velocity.x, target.velocity.z);
        if (speed > 0.6 && target.distance >= 8 && target.distance <= 40) {
          const leadSec = Math.min(2.8, target.distance / 7.0);
          destPos = destPos.offset(target.velocity.x * leadSec, 0, target.velocity.z * leadSec);
        }
      }
    } else {
      const picked = pickSearchTarget(target?.username || null);
      destPos = picked.pos;
      currentMode = 'SEARCH';
    }

    if (!destPos) return false;

    // If currently in a boat, update target and let packet loop drive
    if (boatActive && bot.vehicle) {
      boatTargetPos = destPos.clone();
      return true;
    }

    // Try deploying boat across wide water (>= 12 blocks)
    if (hasBoat(bot) && countWaterAhead(destPos, 28) >= 12) {
      const launched = await tryDeployBoat(destPos);
      if (launched) return true;
    }

    // True 1.13+ sprint-swim when in water
    if (tickSprintSwim(destPos)) {
      return true;
    }

    // Standard land chase via pathfinder + rubberband-safe sprint-jump
    if (target && target.entity && target.entity.position && strategy !== 'CUT_OFF') {
      currentMode = 'CHASE';
      bot.pathfinder.setGoal(new GoalFollow(target.entity, 2), true);
    } else {
      currentMode = strategy === 'CUT_OFF' ? 'CUT_OFF' : 'SEARCH';
      bot.pathfinder.setGoal(new GoalXZ(Math.floor(destPos.x), Math.floor(destPos.z)), true);
    }

    tickSprintJump();
    return true;
  }

  function stop() {
    stopBoatLoop();
    stopManualSwim();
    portalHoldUntil = 0;
    bot.pathfinder?.setGoal(null);
    currentMode = 'IDLE';
  }

  return {
    updateRunnerObservations,
    getRunnerSnapshots,
    getRecentClueSummary,
    chaseTarget,
    stop,
    dismountAndRecoverBoat,
    get isInBoat() { return boatActive && Boolean(bot.vehicle); },
    get isSwimming() { return inManualSwim; },
    get mode() { return currentMode; }
  };
}
