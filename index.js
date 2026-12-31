import mineflayer from 'mineflayer';
import pathfinderApi from 'mineflayer-pathfinder';
import { plugin as collectBlockPlugin } from 'mineflayer-collectblock';
import { plugin as pvpPlugin } from 'mineflayer-pvp';
import armorManager from 'mineflayer-armor-manager';
import { loader as autoEatPlugin } from 'mineflayer-auto-eat';

import { HAZARD_BLOCKS, createChatReporter, getGearStatus, loadConfig, parseKickReason, sleep } from './src/utils.js';
import { createBrain } from './src/brain.js';
import { craftAvailable, smeltAvailable } from './src/crafting.js';
import { fillWaterBucket, mineNextResource } from './src/mining.js';
import { createChaseController } from './src/chase.js';
import { createCombatController } from './src/combat.js';
import { createSurvivalController } from './src/survival.js';

const { pathfinder, Movements } = pathfinderApi;
const config = loadConfig(new URL('./config.json', import.meta.url));
const FATAL_KICK_RX = /already (logged|connected)|banned|whitelist|not white-listed|outdated|invalid session|failed to verify/i;

let reconnectAttempts = 0;
let reconnectTimer = null;

function createBotInstance() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

  const opts = { host: config.host, username: config.username, auth: config.auth || 'offline' };
  if (config.port) opts.port = config.port;
  if (config.version) opts.version = config.version;

  // Local instance + alive flag completely prevents zombie loops across reconnects!
  const bot = mineflayer.createBot(opts);
  let alive = true;
  let fatalKick = false;

  // Paper 1.21.11 hitbox fix (#3913): eliminates rubberbanding on hills, water exits, and sprint-jumps
  if (bot.physics && bot.physics.playerHalfWidth === 0.3) {
    bot.physics.playerHalfWidth = 0.30000003;
    bot.physics.playerHeight = 1.80000018;
  }

  bot.loadPlugin(pathfinder);
  bot.loadPlugin(collectBlockPlugin);
  bot.loadPlugin(pvpPlugin);
  bot.loadPlugin(armorManager);
  bot.loadPlugin(autoEatPlugin);

  const reporter = createChatReporter(bot, { enabled: config.chatStatusUpdates !== false, verbose: config.chatAnnouncements !== false });
  bot.on('botLog', (m) => reporter.send('GEAR', m, { priority: 2 }));

  let brain = null, chase = null, combat = null, survival = null;
  let matchActive = false, headStartEndsAt = 0, announced = new Set();
  let lastGearWindowAt = 0, lastHeartbeatAt = 0, lastMode = '';
  let lastCmdKey = '', lastCmdAt = 0;

  function buildMovements() {
    const m = new Movements(bot);
    m.canDig = true; m.allow1by1towers = true; m.allowFreeMotion = false;
    m.allowParkour = true; m.allowSprinting = true; m.maxDropDown = 4;
    m.placeCost = 12; m.liquidCost = 10;
    for (const name of HAZARD_BLOCKS) {
      const id = bot.registry?.blocksByName?.[name]?.id;
      if (id !== undefined) m.blocksToAvoid.add(id);
    }
    return m;
  }

  function snapshot(vis, event = null) {
    const g = getGearStatus(bot);
    return {
      bot: {
        hp: Math.round(bot.health ?? 20), health: Math.round(bot.health ?? 20), food: Math.round(bot.food ?? 20),
        dim: bot.game?.dimension || 'overworld', inWater: Boolean(bot.entity?.isInWater), inBoat: Boolean(chase?.isInBoat),
        gearScore: g.gearScore, tier: g.tier, weaponRank: g.weaponRank, pickRank: g.pickRank,
        armor: g.armorPieces, hasShield: g.hasShield, hasWater: g.hasWater, hasBoat: g.hasBoat,
        foodCount: g.foodCount, rawIron: g.rawIron, ironIngots: g.ironIngots, blocks: g.blocksCount
      },
      runners: chase?.getRunnerSnapshots() || [],
      clue: chase?.getRecentClueSummary() || null,
      event
    };
  }

  async function gearStep(goal, shouldAbort) {
    if (!alive || shouldAbort()) return false;
    if (await craftAvailable(bot, { gearGoal: goal })) return true;
    if (!alive || shouldAbort()) return false;
    if (await fillWaterBucket(bot)) return true;
    if (!alive || shouldAbort()) return false;
    if (await smeltAvailable(bot, shouldAbort)) { await craftAvailable(bot, { gearGoal: goal }); return true; }
    if (!alive || shouldAbort()) return false;
    const mined = await mineNextResource(bot, { collectBlock: bot.collectBlock, shouldAbort, gearGoal: goal });
    if (mined && alive && !shouldAbort()) await craftAvailable(bot, { gearGoal: goal });
    return mined;
  }

  const setMode = (mode, detail) => {
    if (mode !== lastMode) { lastMode = mode; reporter.send('MODE', `${mode}: ${detail}`, { priority: 1 }); }
  };

  async function runMainLoop() {
    while (alive && bot.entity) {
      try {
        if (!matchActive) { await sleep(400); continue; }
        await survival.maintainEquipment();
        const vis = chase.updateRunnerObservations();
        const now = Date.now();

        // Phase 1: Head start (announce at 30/20/10/5s so PowerShell & MC chat stay 100% in sync!)
        if (now < headStartEndsAt) {
          const secs = Math.ceil((headStartEndsAt - now) / 1000);
          for (const mark of [30, 20, 10, 5]) {
            if (secs <= mark && secs > mark - 2 && !announced.has(mark)) {
              announced.add(mark);
              reporter.send('HEADSTART', `${secs}s left...`, { priority: 0, dedup: false });
            }
          }
          if (config.gatherDuringHeadStart !== false) await gearStep('stone', () => !alive || !matchActive || Date.now() >= headStartEndsAt);
          else await sleep(250);
          continue;
        }

        if (headStartEndsAt > 0) {
          headStartEndsAt = 0;
          bot.pathfinder?.setGoal(null);
          try { bot.stopDigging?.(); } catch {}
          reporter.send('HUNT', 'Head start over! Hunting now!', { priority: 0, dedup: false });
          brain.maybeThink(snapshot(vis, 'Headstart ended'), { urgent: true, preferSmart: true, onTaunt: t => reporter.send('AI', t, { priority: 3 }) });
        }

        // Phase 2: Hunt + Smart Gearing
        const g = getGearStatus(bot);
        const nearestDist = vis[0]?.distance ?? Infinity;
        const decision = brain.maybeThink(snapshot(vis), { onTaunt: t => reporter.send('AI', t, { priority: 3 }) });

        if (now - lastHeartbeatAt >= 35000) {
          lastHeartbeatAt = now;
          const rTxt = vis.length ? vis.map(r => `${r.username}:${Math.round(r.distance)}m`).join(', ') : 'tracking';
          reporter.send('STATUS', `${decision.strategy} | HP:${Math.round(bot.health ?? 20)} Gear:${g.gearScore}/100 (${g.tier}${g.hasShield ? '+Shld' : ''}${g.hasBoat ? '+Boat' : ''}) | ${rTxt}`, { priority: 3 });
        }

        if (vis.length && nearestDist <= (config.combatRange || 16) && decision.strategy !== 'RETREAT_AND_REGROUP') {
          chase.stop();
          const target = vis.find(r => r.username === decision.target) || vis[0];
          setMode('COMBAT', `Engaging ${target.username} (${Math.round(target.distance)}m)`);
          await combat.engage(target, vis, { aggression: decision.aggression });
          await sleep(60);
          continue;
        }

        if (decision.strategy === 'RETREAT_AND_REGROUP') {
          chase.stop();
          setMode('RETREAT', decision.reason);
          if (vis.length) combat.tickRetreatAndKite(vis);
          else await gearStep('food', () => !alive || !matchActive || (chase.updateRunnerObservations()[0]?.distance ?? Infinity) <= 14);
          await sleep(120);
          continue;
        }

        const needsStarter = !g.isStarterReady && nearestDist > 10;
        const hasPendingIron = (g.rawIron >= 3 || g.ironIngots >= 2) && nearestDist > 22;
        const wantsGear = needsStarter || hasPendingIron || (decision.strategy === 'GEAR_UP' && nearestDist > 14) || (!g.isWellGeared && nearestDist > 34 && now - lastGearWindowAt > 65000);

        if (wantsGear) {
          combat.stop(); chase.stop();
          const goal = needsStarter ? 'stone' : (decision.gearGoal !== 'none' ? decision.gearGoal : 'iron');
          setMode('GEAR_UP', `Upgrading (${goal}, score ${g.gearScore}/100)`);
          const ok = await gearStep(goal, () => !alive || !matchActive || (chase.updateRunnerObservations()[0]?.distance ?? Infinity) <= (needsStarter ? 10 : 16));
          if (ok) { await sleep(150); continue; }
          lastGearWindowAt = now;
        }

        combat.stop();
        const chosen = vis.find(r => r.username === decision.target) || vis[0] || null;
        setMode(decision.strategy, chosen ? `Tracking ${chosen.username} (${Math.round(chosen.distance)}m)` : (decision.reason || 'Searching'));
        await chase.chaseTarget(chosen, { strategy: decision.strategy });
        await sleep(140);
      } catch (err) {
        console.error('[loop error]', err?.message || err);
        await sleep(500);
      }
    }
  }

  function handleCommand(sender, rawText) {
    const text = String(rawText || '').trim();
    if (!text.startsWith('!')) return;
    const allowed = new Set([String(config.owner || '').toLowerCase(), ...(config.runners || []).map(r => String(r).toLowerCase())]);
    if (sender && !allowed.has(sender.toLowerCase())) return;
    const key = `${sender || ''}:${text}`, now = Date.now();
    if (key === lastCmdKey && now - lastCmdAt < 800) return;
    lastCmdKey = key; lastCmdAt = now;

    const [cmd, ...args] = text.split(/\s+/);
    switch (cmd.toLowerCase()) {
      case '!start': {
        const s = Number.isFinite(Number(args[0])) && Number(args[0]) >= 0 ? Number(args[0]) : (config.headStartSeconds ?? 30);
        matchActive = true; announced.clear(); lastMode = '';
        headStartEndsAt = s > 0 ? Date.now() + s * 1000 : 0;
        brain.clearOverrides();
        reporter.send('CMD', `Manhunt started! Head start: ${s}s. Targets: ${(config.runners || []).join(', ')}`, { priority: 0, dedup: false });
        break;
      }
      case '!stop':
        matchActive = false; headStartEndsAt = 0; combat?.stop(); chase?.stop(); bot.clearControlStates();
        reporter.send('CMD', 'Manhunt paused. Say !start to resume.', { priority: 0, dedup: false });
        break;
      case '!status': {
        const g = getGearStatus(bot), vis = chase?.updateRunnerObservations() || [];
        const r = vis.length ? vis.map(x => `${x.username}:${Math.round(x.distance)}m`).join(', ') : 'none visible';
        reporter.send('STATUS', `${matchActive ? 'ACTIVE' : 'PAUSED'} | Mode:${chase?.mode || 'IDLE'} | HP:${Math.round(bot.health ?? 20)} Gear:${g.gearScore}/100 | ${r}`, { priority: 0, dedup: false });
        break;
      }
      case '!gear': reporter.send('GEAR', survival.getGearSummary(), { priority: 0, dedup: false }); break;
      case '!brain': reporter.send('BRAIN', brain.getSummary(), { priority: 0, dedup: false }); break;
      case '!hunt': {
        const a = args[0];
        if (!a || a.toLowerCase() === 'auto') { brain.clearOverrides(); reporter.send('CMD', 'Target lock cleared.', { priority: 0, dedup: false }); }
        else { const m = (config.runners || []).find(r => r.toLowerCase() === a.toLowerCase()) || a; brain.setForcedTarget(m); reporter.send('CMD', `Locked onto ${m}!`, { priority: 0, dedup: false }); }
        break;
      }
      case '!gearup': {
        const g = (args[0] || 'iron').toLowerCase();
        brain.setForcedGearUp(g);
        reporter.send('CMD', `Forced GEAR_UP (${g})!`, { priority: 0, dedup: false });
        break;
      }
      case '!verbose': {
        const on = (args[0] || '').toLowerCase() !== 'off';
        reporter.setVerbose(on);
        reporter.send('CMD', `Verbose chat ${on ? 'ON' : 'OFF'}.`, { priority: 0, dedup: false });
        break;
      }
      case '!help':
        reporter.send('CMD', '!start [sec] | !stop | !status | !gear | !brain | !hunt <name|auto> | !gearup [iron|boat|food] | !verbose on|off', { priority: 0, dedup: false });
        break;
    }
  }

  bot.on('chat', (u, m) => { if (u !== bot.username) handleCommand(u, m); });
  bot.on('messagestr', (m) => {
    const hit = String(m || '').match(/(?:<([A-Za-z0-9_.]{3,16})>|([A-Za-z0-9_.]{3,16})\s*[:»>])\s*(![a-zA-Z0-9_ .-]+)$/);
    if (hit && (hit[1] || hit[2]) !== bot.username) handleCommand(hit[1] || hit[2], hit[3]);
  });

  bot.once('spawn', () => {
    if (!alive) return;
    reconnectAttempts = 0;
    bot.pathfinder.setMovements(buildMovements());
    survival = createSurvivalController(bot, { onStatus: m => reporter.send('SURVIVAL', m, { priority: 2 }) });
    survival.configureAutoEat();
    chase = createChaseController(bot, config, { onStatus: m => reporter.send('CHASE', m, { priority: 2 }) });
    combat = createCombatController(bot, config, { onStatus: m => reporter.send('PVP', m, { priority: 2 }) });
    brain = createBrain(config.llm, { logger: console, onDecision: d => reporter.send('PLAN', `${d.strategy} (${d.target || 'auto'}) - ${d.reason}`, { priority: 2 }) });
    reporter.send('READY', `Terminator v4 online! Brain: ${brain.isLlmReady ? 'Groq 2026' : 'heuristic'} | Say !start`, { priority: 0, dedup: false });
    runMainLoop();
  });

  bot.on('death', () => {
    combat?.stop(); chase?.stop();
    reporter.send('ALERT', 'Terminator died! Respawning...', { priority: 1, dedup: false });
    brain?.recordMemory('Died; need starter gear');
  });

  bot.on('kicked', (reason) => {
    const msg = parseKickReason(reason);
    console.log(`[kicked] ${msg}`);
    if (FATAL_KICK_RX.test(msg)) fatalKick = true;
  });

  bot.on('error', (err) => console.error('[bot error]', err?.message || err));

  bot.on('end', (reason) => {
    if (!alive) return;
    alive = false;
    reporter.destroy(); combat?.destroy(); chase?.destroy(); survival?.destroy();
    const r = parseKickReason(reason);
    if (fatalKick) {
      console.log(`[end] Stopped reconnecting after fatal kick (${r}). Fix server/auth config and restart.`);
      return;
    }
    const delay = Math.min(30000, 4000 * Math.pow(1.5, reconnectAttempts++));
    console.log(`[end] Disconnected (${r}). Reconnecting in ${Math.round(delay / 1000)}s...`);
    reconnectTimer = setTimeout(createBotInstance, delay);
  });
}

createBotInstance();