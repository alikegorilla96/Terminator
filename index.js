import { createBot } from 'mineflayer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pathfinderApi from 'mineflayer-pathfinder';
import pvp from 'mineflayer-pvp';
import collectBlockPlugin from 'mineflayer-collectblock';
import armorManager from 'mineflayer-armor-manager';
import { loader as autoEat } from 'mineflayer-auto-eat';
import { loadConfig, hasFood, getGearStatus, SCAFFOLD_NAMES } from './src/utils.js';
import { installSurvival } from './src/survival.js';
import { installCombat, selectBestTarget, defendNearbyHostile } from './src/combat.js';
import { installChase } from './src/chase.js';
import { createBrain } from './src/brain.js';

const config = loadConfig(new URL('./config.json', import.meta.url));

const botOptions = {
  host: config.host,
  username: config.username,
  auth: config.auth || 'offline',
  autoRespawn: true
};

// Keep the bot's Microsoft tokens separate from the Minecraft Launcher account cache.
if (botOptions.auth === 'microsoft') {
  botOptions.profilesFolder = path.join(fileURLToPath(new URL('.', import.meta.url)), '.auth-cache');
}

// Only pass port when explicitly set; omitting port lets Mineflayer resolve Aternos DNS SRV records
if (config.port) {
  botOptions.port = config.port;
}
if (config.version) {
  botOptions.version = String(config.version);
}

console.log(
  `Connecting to ${botOptions.host}${botOptions.port ? `:${botOptions.port}` : ' (auto SRV port)'} ` +
  `as ${botOptions.username} (auth=${botOptions.auth}, version=${botOptions.version || 'auto'})...`
);

const bot = createBot(botOptions);

bot.loadPlugin(pathfinderApi.pathfinder);
bot.loadPlugin(pvp.plugin);
bot.loadPlugin(collectBlockPlugin.plugin);
bot.loadPlugin(armorManager);
bot.loadPlugin(autoEat);

let running = false;
let startedAt = 0;
let headStartOverAnnounced = false;
let mode = 'STOPPED';
let tickTimer = null;
let tickBusy = false;
let lastGatherWindowStart = 0;
let gatherCooldownUntil = 0;
let prevVisibleCount = 0;

const runners = new Set(config.runners.map(n => n.toLowerCase()));
const ownerLower = (config.owner || '').toLowerCase();
const logger = { log: (...args) => console.log('[chase]', ...args) };
const brain = createBrain(config.llm, { logger: console });

let survival = null;
let combat = null;
let chase = null;

function announce(msg) {
  console.log('[terminator]', msg);
  if (config.chatAnnouncements) {
    try { bot.chat(msg); } catch {}
  }
}

function configureMovements() {
  const movements = new pathfinderApi.Movements(bot);
  movements.allowParkour = true;
  movements.canOpenDoors = true;
  movements.allowSprinting = true;
  movements.canDig = true;
  movements.allow1by1towers = true;
  movements.maxDropDown = 4;
  // Discourage wading into water unnecessarily while still allowing water crossings when chasing
  movements.liquidCost = 12;

  const scaffoldIds = [];
  for (const name of SCAFFOLD_NAMES) {
    const item = bot.registry?.itemsByName?.[name];
    if (item) scaffoldIds.push(item.id);
  }
  if (scaffoldIds.length > 0) {
    movements.scafoldingBlocks = scaffoldIds;
  }
  bot.pathfinder.setMovements(movements);
}

bot.on('botLog', line => console.log('[survival]', line));

bot.once('spawn', () => {
  configureMovements();
  survival = installSurvival(bot, { collectBlock: bot.collectBlock });
  chase = installChase(bot, {
    logger,
    runnerNames: config.runners,
    sprintJump: config.sprintJump !== false,
    trackTimeoutMs: config.trackTimeoutMs,
    searchRadius: config.searchRadius
  });
  combat = installCombat(bot, { chase });

  try { bot.autoEat?.enableAuto?.(); } catch {}
  bot.armorManager?.equipAll?.().catch(() => {});
  console.log(
    `Spawned as ${bot.username} (protocol ${bot.version}). ` +
    `Owner (${config.owner}) can run !start, !stop, !status, !gear, !brain, !hunt <name|auto>, or !help.`
  );
  scheduleTick();
});

bot.on('spawn', () => {
  if (survival) {
    configureMovements();
  }
});

function getVisibleRunners() {
  if (!bot.entity) return [];
  const byId = new Map();

  for (const e of Object.values(bot.entities || {})) {
    if (e && e.type === 'player' && e.username && runners.has(e.username.toLowerCase()) && e.isValid && e.position) {
      byId.set(e.id, e);
    }
  }
  for (const p of Object.values(bot.players || {})) {
    const e = p?.entity;
    if (e && p.username && runners.has(p.username.toLowerCase()) && e.isValid && e.position) {
      byId.set(e.id, e);
    }
  }

  return [...byId.values()].sort(
    (a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)
  );
}

function buildBrainSnapshot(visibleRunners, eventHint = null) {
  const gear = getGearStatus(bot);
  const pos = bot.entity?.position;
  return {
    event: eventHint,
    bot: {
      health: Math.round(bot.health ?? 20),
      food: Math.round(bot.food ?? 20),
      dimension: bot.game?.dimension || 'overworld',
      inWater: Boolean(bot.entity?.isInWater),
      secondsSinceStart: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0,
      pos: pos ? [Math.round(pos.x), Math.round(pos.y), Math.round(pos.z)] : null,
      ...gear
    },
    runners: chase ? chase.getRunnerSnapshots(visibleRunners) : []
  };
}

bot.on('chat', (username, message) => {
  if (username === bot.username) return;
  if (username.toLowerCase() !== ownerLower && username !== 'Server') return;

  const trimmed = message.trim();
  const cmd = trimmed.toLowerCase();

  if (cmd === '!start') {
    running = true;
    startedAt = Date.now();
    headStartOverAnnounced = false;
    lastGatherWindowStart = 0;
    gatherCooldownUntil = 0;
    chase?.clearTracking();
    brain.setForcedTarget(null);
    announce(`Manhunt started! ${config.headStartSeconds}s head start for ${config.runners.join(' & ')}.`);
  } else if (cmd === '!stop') {
    running = false;
    mode = 'STOPPED';
    combat?.stop();
    chase?.stop();
    chase?.clearTracking();
    announce('Manhunt stopped.');
  } else if (cmd === '!status') {
    const visible = getVisibleRunners();
    const targetInfo = visible.length > 0
      ? visible.map(e => `${e.username}(${Math.round(bot.entity.position.distanceTo(e.position))}m)`).join(', ')
      : `none in sight (${chase?.activeModeDetail || 'IDLE'})`;
    announce(`Terminator [${mode}] | ${running ? 'active' : 'stopped'} | ${targetInfo}`);
  } else if (cmd === '!gear') {
    announce(survival ? survival.getGearSummary() : 'Not spawned yet.');
  } else if (cmd === '!brain') {
    announce(brain.getSummary());
  } else if (cmd.startsWith('!hunt')) {
    const arg = trimmed.slice(5).trim();
    if (!arg || arg.toLowerCase() === 'auto') {
      brain.setForcedTarget(null);
      announce('Target lock cleared (auto).');
    } else {
      const match = config.runners.find(r => r.toLowerCase() === arg.toLowerCase());
      if (match) {
        brain.setForcedTarget(match);
        announce(`Locked onto ${match}!`);
      } else {
        announce(`Unknown runner "${arg}". Configured runners: ${config.runners.join(', ')}`);
      }
    }
  } else if (cmd === '!help') {
    announce('Commands: !start, !stop, !status, !gear, !brain, !hunt <name|auto>, !help');
  }
});

async function runTick() {
  if (!running || !bot.entity || !survival || !combat || !chase) return;
  if (survival.isClutching) return;

  try {
    // Always observe visible runners (even during headstart!) so we record their escape directions
    const visibleRunners = getVisibleRunners();
    chase.observeRunners(visibleRunners);

    // 0. Quick self-defense if a creeper/mob is right on top of us and no runner is in melee
    if (!visibleRunners.some(r => bot.entity.position.distanceTo(r.position) <= 6)) {
      if (await defendNearbyHostile(bot, { combat })) return;
    }

    // 1. Emergency heal/retreat
    if ((bot.health <= config.retreatHealth || bot.food <= 6) && hasFood(bot)) {
      mode = 'RETREAT';
      chase.pause();
      if (visibleRunners[0] && bot.entity.position.distanceTo(visibleRunners[0].position) < 16) {
        combat.retreatFrom(visibleRunners[0]);
      } else {
        combat.stop();
      }
      await survival.eatIfNeeded();
      return;
    }

    // 2. Head start phase (immediately aborts gathering the second head start ends!)
    const headStartMs = config.headStartSeconds * 1000;
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs < headStartMs) {
      mode = 'HEADSTART';
      if (config.gatherDuringHeadStart) {
        await survival.gather({
          shouldAbort: () => !running || (Date.now() - startedAt >= headStartMs)
        });
      }
      return;
    }

    let eventHint = null;
    if (!headStartOverAnnounced) {
      headStartOverAnnounced = true;
      eventHint = 'Headstart just ended! Begin hunting runners immediately.';
      announce('Head start is over — hunting!');
    } else if (prevVisibleCount > 0 && visibleRunners.length === 0) {
      eventHint = 'Lost sight of all runners.';
    } else if (prevVisibleCount === 0 && visibleRunners.length > 0) {
      eventHint = `Spotted runner(s): ${visibleRunners.map(r => r.username).join(', ')}`;
    }
    prevVisibleCount = visibleRunners.length;

    // 3. Consult strategic LLM brain (non-blocking; instant fallback if disabled/unconfigured)
    const snapshot = buildBrainSnapshot(visibleRunners, eventHint);
    const decision = brain.maybeThink(snapshot, {
      urgent: Boolean(eventHint),
      onTaunt: taunt => announce(taunt)
    });

    // 4. Strategic retreat when LLM recommends regrouping and we have food
    if (decision.strategy === 'RETREAT_AND_REGROUP' && hasFood(bot) && bot.health < 16) {
      mode = 'RETREAT';
      chase.pause();
      if (visibleRunners[0]) {
        combat.retreatFrom(visibleRunners[0]);
      }
      await survival.eatIfNeeded();
      return;
    }

    // 5. Active combat / chase when at least one runner is visible
    if (visibleRunners.length > 0) {
      const target = selectBestTarget(bot, visibleRunners, {
        preferredName: decision.target,
        currentTargetId: combat.target?.id
      });

      if (target) {
        const distance = bot.entity.position.distanceTo(target.position);
        const allowBriefGear =
          decision.strategy === 'GEAR_UP' &&
          distance > 26 &&
          Date.now() > gatherCooldownUntil;

        if (!allowBriefGear) {
          lastGatherWindowStart = 0;
          const effectiveCombatRange =
            decision.aggression === 'aggressive' ? config.combatRange + 4 :
            decision.aggression === 'cautious' ? Math.max(8, config.combatRange - 4) :
            config.combatRange;

          if (distance <= effectiveCombatRange) {
            mode = 'COMBAT';
            chase.pause();
            await combat.attack(target);
          } else if (decision.strategy === 'CUT_OFF') {
            mode = 'INTERCEPT';
            combat.stop();
            chase.intercept(target);
          } else {
            mode = 'CHASE';
            combat.stop();
            chase.follow(target);
          }
          return;
        }
      }
    }

    // 6. Capped tactical gear-up (never allowed to mine forever; max 22s then forced 45s hunt/search)
    if (decision.strategy === 'GEAR_UP' && Date.now() > gatherCooldownUntil) {
      if (!lastGatherWindowStart) lastGatherWindowStart = Date.now();
      if (Date.now() - lastGatherWindowStart < 22000) {
        mode = 'GATHER';
        combat.stop();
        chase.pause();
        const didGather = await survival.gather({
          gearGoal: decision.gearGoal,
          shouldAbort: () => !running || getVisibleRunners().some(
            r => bot.entity.position.distanceTo(r.position) < 22
          )
        });
        if (didGather) return;
      } else {
        lastGatherWindowStart = 0;
        gatherCooldownUntil = Date.now() + 45000;
      }
    }

    // 7. Never give up: pursue portal -> last known pos -> escape heading -> player clues -> spiral search!
    mode = chase.hasActiveLead ? 'TRACKING' : 'SEARCH';
    combat.stop();
    chase.pursueOrSearch(decision.target);
  } catch (error) {
    console.error(`[${mode}]`, error);
  }
}

function scheduleTick() {
  if (tickTimer) clearTimeout(tickTimer);
  tickTimer = setTimeout(async () => {
    if (!tickBusy) {
      tickBusy = true;
      try {
        await runTick();
      } finally {
        tickBusy = false;
      }
    }
    scheduleTick();
  }, 250);
  tickTimer.unref?.();
}

bot.on('death', () => {
  mode = 'RESPAWNING';
  lastGatherWindowStart = 0;
  gatherCooldownUntil = 0;
  combat?.stop();
  chase?.stop();
  setTimeout(() => {
    try { bot.respawn?.(); } catch {}
  }, 1000);
});

bot.on('kicked', reason => {
  const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
  console.error('Kicked:', text);
  if (/verify username|not authenticated|invalid session/i.test(text)) {
    console.error('Hint: On Aternos, enable "Cracked" in Options for offline bots, OR set "auth": "microsoft" in config.json.');
  } else if (/outdated|version|protocol/i.test(text)) {
    console.error('Hint: Server version mismatch! Set Aternos to a supported version (e.g. 1.21.4 or 1.21.11) and match "version" in config.json.');
  }
});

bot.on('error', error => {
  console.error('Bot error:', error.message || error);
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(error.message || '')) {
    console.error('Hint: Make sure your Aternos server is Online, set "port": null (or use the exact DynIP + port from Aternos Connect).');
  }
});

bot.on('end', reason => {
  running = false;
  if (tickTimer) clearTimeout(tickTimer);
  chase?.destroy?.();
  console.error('Disconnected:', reason);
});
