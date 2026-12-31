import { createBot } from 'mineflayer';
import pathfinderApi from 'mineflayer-pathfinder';
import pvp from 'mineflayer-pvp';
import collectBlockPlugin from 'mineflayer-collectblock';
import armorManager from 'mineflayer-armor-manager';
import { loader as autoEat } from 'mineflayer-auto-eat';
import config from './config.json' with { type: 'json' };
import { installSurvival } from './src/survival.js';
import { installCombat } from './src/combat.js';
import { installChase } from './src/chase.js';

const bot = createBot({
  host: config.host, port: config.port, version: config.version || undefined,
  username: config.username, auth: config.auth || 'offline', autoRespawn: true
});
bot.loadPlugin(pathfinderApi.pathfinder);
bot.loadPlugin(pvp.plugin);
bot.loadPlugin(collectBlockPlugin.plugin);
bot.loadPlugin(armorManager);
bot.loadPlugin(autoEat);

let running = false;
let startedAt = 0;
let mode = 'STOPPED';
const runners = new Set(config.runners.map(n => n.toLowerCase()));
const logger = { log: (...a) => console.log('[chase]', ...a) };
let survival, combat, chase;

bot.on('botLog', line => console.log('[survival]', line));
bot.once('spawn', () => {
  const movements = new pathfinderApi.Movements(bot);
  movements.allowParkour = true;
  movements.allowSprinting = true;
  movements.canDig = true;
  movements.allow1by1towers = true;
  bot.pathfinder.setMovements(movements);
  survival = installSurvival(bot, { collectBlock: bot.collectBlock });
  combat = installCombat(bot);
  chase = installChase(bot, { logger });
  bot.autoEat?.enableAuto();
  bot.armorManager?.equipAll?.().catch(() => {});
  console.log(`Spawned as ${bot.username}. Use !start to begin.`);
});

function nearestRunner() {
  const entries = Object.values(bot.entities).filter(e => e.type === 'player' && e.username && runners.has(e.username.toLowerCase()) && e.isValid);
  entries.sort((a,b) => bot.entity.position.distanceTo(a.position)-bot.entity.position.distanceTo(b.position));
  return entries[0] || null;
}

bot.on('chat', (username, message) => {
  if (username === bot.username) return;
  if (username !== config.owner && username !== 'Server') return;
  if (message === '!start') {
    running = true; startedAt = Date.now(); bot.chat(`Manhunt started. ${config.headStartSeconds}s head start.`);
  } else if (message === '!stop') {
    running = false; mode = 'STOPPED'; combat?.stop(); chase?.stop(); bot.chat('Manhunt stopped.');
  } else if (message === '!status') bot.chat(`Terminator ${mode}; ${running ? 'active' : 'stopped'}.`);
});

setInterval(async () => {
  if (!running || !bot.entity || !survival || !combat || !chase) return;
  try {
    // Priority: stabilize health/hunger, engage visible runner, pursue cached runner, then gather.
    if (bot.health <= 8 || bot.food <= 6) { mode = 'SURVIVAL'; bot.pvp.stop(); bot.autoEat?.enableAuto(); return; }
    if (Date.now() - startedAt < config.headStartSeconds * 1000) { mode = 'SURVIVAL'; await survival.gather(); return; }
    const target = nearestRunner();
    if (target) {
      bot._trackedEntity = target;
      chase.setTarget(target);
      const distance = bot.entity.position.distanceTo(target.position);
      if (distance <= 25) { mode = 'COMBAT'; chase.follow(target); await combat.attack(target); }
      else { mode = 'CHASE'; chase.follow(target); }
      return;
    }
    if (chase.lastPortal) { mode = 'CHASE'; return; }
    mode = 'GATHER'; await survival.gather();
  } catch (error) { console.error(`[${mode}]`, error); }
}, 500);

bot.on('death', () => {
  mode = 'SURVIVAL'; combat?.stop(); chase?.stop();
  // Vanilla respawn packet; normal server inventory/drop rules remain in force.
  setTimeout(() => { try { bot._client.write('client_command', { actionId: 0 }); } catch {} }, 1000);
});
bot.on('kicked', reason => console.error('Kicked:', reason));
bot.on('error', error => console.error('Bot error:', error));
bot.on('end', reason => { running = false; console.error('Disconnected:', reason); });
