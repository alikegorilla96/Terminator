import { createBot } from 'mineflayer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pathfinderApi from 'mineflayer-pathfinder';
import pvp from 'mineflayer-pvp';
import collectBlockPlugin from 'mineflayer-collectblock';
import armorManager from 'mineflayer-armor-manager';
import { loader as autoEat } from 'mineflayer-auto-eat';
import { loadConfig, hasFood, SCAFFOLD_NAMES } from './src/utils.js';
import { installSurvival } from './src/survival.js';
import { installCombat } from './src/combat.js';
import { installChase } from './src/chase.js';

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
let mode = 'STOPPED';
let tickTimer = null;
let tickBusy = false;

const runners = new Set(config.runners.map(n => n.toLowerCase()));
const ownerLower = (config.owner || '').toLowerCase();
const logger = { log: (...args) => console.log('[chase]', ...args) };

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
  movements.allowSprinting = true;
  movements.canDig = true;
  movements.allow1by1towers = true;
  movements.maxDropDown = 4;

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
  combat = installCombat(bot);
  chase = installChase(bot, { logger });

  try { bot.autoEat?.enableAuto?.(); } catch {}
  bot.armorManager?.equipAll?.().catch(() => {});
  console.log(`Spawned as ${bot.username} (protocol ${bot.version}). Owner (${config.owner}) can run !start, !stop, !status, !gear, or !help.`);
  scheduleTick();
});

bot.on('spawn', () => {
  if (survival) {
    configureMovements();
  }
});

function nearestRunner() {
  if (!bot.entity) return null;
  const entries = Object.values(bot.entities).filter(
    e => e && e.type === 'player' && e.username && runners.has(e.username.toLowerCase()) && e.isValid && e.position
  );
  entries.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  return entries[0] || null;
}

bot.on('chat', (username, message) => {
  if (username === bot.username) return;
  if (username.toLowerCase() !== ownerLower && username !== 'Server') return;

  const cmd = message.trim().toLowerCase();
  if (cmd === '!start') {
    running = true;
    startedAt = Date.now();
    chase?.clearTracking();
    announce(`Manhunt started! ${config.headStartSeconds}s head start.`);
  } else if (cmd === '!stop') {
    running = false;
    mode = 'STOPPED';
    combat?.stop();
    chase?.stop();
    chase?.clearTracking();
    announce('Manhunt stopped.');
  } else if (cmd === '!status') {
    const target = nearestRunner();
    const targetInfo = target
      ? `target=${target.username} (${Math.round(bot.entity.position.distanceTo(target.position))}m)`
      : 'no runner in sight';
    announce(`Terminator [${mode}] | ${running ? 'active' : 'stopped'} | ${targetInfo}`);
  } else if (cmd === '!gear') {
    announce(survival ? survival.getGearSummary() : 'Not spawned yet.');
  } else if (cmd === '!help') {
    announce('Commands: !start, !stop, !status, !gear, !help');
  }
});

async function runTick() {
  if (!running || !bot.entity || !survival || !combat || !chase) return;
  if (survival.isClutching) return;

  try {
    if ((bot.health <= config.retreatHealth || bot.food <= 6) && hasFood(bot)) {
      mode = 'RETREAT';
      combat.stop();
      chase.pause();
      await survival.eatIfNeeded();
      return;
    }

    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs < config.headStartSeconds * 1000) {
      mode = 'HEADSTART';
      if (config.gatherDuringHeadStart) {
        await survival.gather({ shouldAbort: () => !running });
      }
      return;
    }

    const target = nearestRunner();
    if (target) {
      bot._trackedEntity = target;
      chase.setTarget(target);
      const distance = bot.entity.position.distanceTo(target.position);

      if (distance <= config.combatRange) {
        mode = 'COMBAT';
        chase.pause();
        await combat.attack(target);
      } else {
        mode = 'CHASE';
        combat.stop();
        chase.follow(target);
      }
      return;
    }

    if (chase.lastPortal || chase.lastKnownPos) {
      mode = 'TRACKING';
      combat.stop();
      const stillTracking = chase.pursueLastKnown();
      if (stillTracking) return;
    }

    mode = 'GATHER';
    combat.stop();
    await survival.gather({
      shouldAbort: () => !running || Boolean(nearestRunner())
    });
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
  combat?.stop();
  chase?.stop();
  chase?.clearTracking();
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

