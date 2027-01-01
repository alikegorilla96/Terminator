import readline from 'node:readline';
import mineflayer from 'mineflayer';
import pathfinderApi from 'mineflayer-pathfinder';
import armorManager from 'mineflayer-armor-manager';

import {
  HAZARD_BLOCKS, createChatReporter, findOnlinePlayer, getGearStatus,
  loadConfig, parseKickReason, sanitizeChatText, sleep, stopPathfinder
} from './src/utils.js';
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
let activeCommandHandler = null;
const recentDisconnects = [];

if (process.stdin && process.stdin.isTTY) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const t = line.trim();
    if (t.startsWith('!') && activeCommandHandler) activeCommandHandler(null, t);
  });
}

function createBotInstance() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

  const opts = {
    host: config.host,
    username: config.username,
    auth: config.auth || 'offline',
    checkTimeoutInterval: 60000,
    respawn: true
  };
  if (config.port) opts.port = config.port;
  if (config.version) opts.version = config.version;

  const bot = mineflayer.createBot(opts);
  let alive = true;
  let fatalKick = false;
  let lastKickReason = '';

  bot.loadPlugin(pathfinder);
  bot.loadPlugin(armorManager);

  const reporter = createChatReporter(bot, { enabled: config.chatStatusUpdates !== false, verbose: config.chatAnnouncements !== false });
  bot.on('botLog', (m) => reporter.send('GEAR', m, { priority: 2 }));

  let brain = null, chase = null, combat = null, survival = null;
  let matchActive = false, headStartEndsAt = 0, headStartTimer = null, announced = new Set();
  let lastGearWindowAt = 0, lastHeartbeatAt = 0, lastMode = '', activeController = 'IDLE';
  let lastCmdKey = '', lastCmdAt = 0;

  function switchController(next) {
    if (activeController === next) return;
    if (activeController === 'CHASE') chase?.stop();
    if (activeController === 'COMBAT' || activeController === 'RETREAT') combat?.stop();
    if (activeController === 'GEAR') { stopPathfinder(bot); try { bot.stopDigging?.(); } catch {} }
    activeController = next;
  }

  function clearHeadStartTimer() {
    if (headStartTimer) { clearInterval(headStartTimer); headStartTimer = null; }
  }

  function startHeadStartCountdown(totalSecs) {
    clearHeadStartTimer();
    announced.clear();
    if (totalSecs <= 0) { headStartEndsAt = 0; return; }
    headStartEndsAt = Date.now() + totalSecs * 1000;
    const marks = [20, 10, 5].filter(m => m < totalSecs);

    headStartTimer = setInterval(() => {
      if (!alive || !matchActive) { clearHeadStartTimer(); return; }
      const remMs = headStartEndsAt - Date.now();
      if (remMs <= 0) {
        clearHeadStartTimer();
        headStartEndsAt = 0;
        switchController('IDLE');
        reporter.send('HUNT', 'Head start over! Hunting now!', { priority: 0, dedup: false });
        const vis = chase?.updateRunnerObservations() || [];
        brain?.maybeThink(snapshot(vis, 'Headstart ended'), { urgent: true, preferSmart: true, onTaunt: t => reporter.send('AI', t, { priority: 3 }) });
        return;
      }
      const secs = Math.ceil(remMs / 1000);
      for (const m of marks) {
        if (secs <= m && !announced.has(m)) {
          announced.add(m);
          reporter.send('HEADSTART', `${m}s left...`, { priority: 0, dedup: false });
        }
      }
    }, 250);
    headStartTimer.unref?.();
  }

  function buildMovements() {
    const m = new Movements(bot);
    m.canDig = true;
    m.allow1by1towers = false;
    m.allowFreeMotion = false;
    m.allowParkour = false; // more reliable on Paper 1.21.11
    m.allowSprinting = true;
    m.canOpenDoors = true;
    m.maxDropDown = 4;
    m.placeCost = 12;
    m.liquidCost = 10;
    // Note: single 'f' in mineflayer-pathfinder; keep only junk blocks so logs are never placed
    m.scafoldingBlocks = ['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack']
      .map(n => bot.registry?.itemsByName?.[n]?.id)
      .filter(id => id !== undefined);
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
    const mined = await mineNextResource(bot, { shouldAbort, gearGoal: goal });
    if (mined && alive && !shouldAbort()) await craftAvailable(bot, { gearGoal: goal });
    return mined;
  }

  const setMode = (mode, detail) => {
    if (mode !== lastMode) { lastMode = mode; reporter.send('MODE', `${mode}: ${detail}`, { priority: 1 }); }
  };

  function matchRunnerByTarget(vis, targetName) {
    if (!targetName) return vis[0] || null;
    const want = String(targetName).toLowerCase();
    return vis.find(r => r.username.toLowerCase() === want || r.configName.toLowerCase() === want) || vis[0] || null;
  }

  async function runMainLoop() {
    while (alive && bot.entity) {
      try {
        if (!matchActive) { switchController('IDLE'); await sleep(400); continue; }
        await survival.maintainEquipment();
        const vis = chase.updateRunnerObservations();
        const now = Date.now();

        if (headStartEndsAt > 0 && now < headStartEndsAt) {
          if (config.gatherDuringHeadStart !== false) {
            switchController('GEAR');
            const didWork = await gearStep('stone', () => !alive || !matchActive || headStartEndsAt === 0 || Date.now() >= headStartEndsAt);
            if (!didWork) await sleep(250);
          } else {
            await sleep(250);
          }
          continue;
        }

        const g = getGearStatus(bot);
        const nearestDist = vis[0]?.distance ?? Infinity;
        if (nearestDist > 6) await survival.maybeEatSafely();

        const decision = brain.maybeThink(snapshot(vis), { onTaunt: t => reporter.send('AI', t, { priority: 3 }) });

        if (now - lastHeartbeatAt >= 35000) {
          lastHeartbeatAt = now;
          const rTxt = vis.length ? vis.map(r => `${r.username}:${Math.round(r.distance)}m`).join(', ') : 'tracking';
          reporter.send('STATUS', `${decision.strategy} | HP:${Math.round(bot.health ?? 20)} Gear:${g.gearScore}/100 (${g.tier}${g.hasShield ? '+Shld' : ''}${g.hasBoat ? '+Boat' : ''}) | ${rTxt}`, { priority: 3 });
        }

        if (vis.length && nearestDist <= (config.combatRange || 16) && decision.strategy !== 'RETREAT_AND_REGROUP') {
          switchController('COMBAT');
          const target = matchRunnerByTarget(vis, decision.target);
          setMode('COMBAT', `Engaging ${target.username} (${Math.round(target.distance)}m)`);
          await combat.engage(target, vis, { aggression: decision.aggression });
          await sleep(80);
          continue;
        }

        if (decision.strategy === 'RETREAT_AND_REGROUP') {
          switchController('RETREAT');
          setMode('RETREAT', decision.reason);
          if (vis.length) {
            combat.tickRetreatAndKite(vis);
            if (nearestDist >= 6) await survival.maybeEatSafely(true);
          } else {
            await gearStep('food', () => !alive || !matchActive || (chase.updateRunnerObservations()[0]?.distance ?? Infinity) <= 14);
          }
          await sleep(120);
          continue;
        }

        const needsStarter = !g.isStarterReady && nearestDist > 10;
        const hasPendingIron = (g.rawIron >= 3 || g.ironIngots >= 2) && nearestDist > 22;
        const wantsGear = needsStarter || hasPendingIron || (decision.strategy === 'GEAR_UP' && nearestDist > 14) || (!g.isWellGeared && nearestDist > 34 && now - lastGearWindowAt > 65000);

        if (wantsGear) {
          switchController('GEAR');
          const goal = needsStarter ? 'stone' : (decision.gearGoal !== 'none' ? decision.gearGoal : 'iron');
          setMode('GEAR_UP', `Upgrading (${goal}, score ${g.gearScore}/100)`);
          const ok = await gearStep(goal, () => !alive || !matchActive || (chase.updateRunnerObservations()[0]?.distance ?? Infinity) <= (needsStarter ? 10 : 16));
          if (ok) { await sleep(150); continue; }
          lastGearWindowAt = now;
        }

        switchController('CHASE');
        const chosen = matchRunnerByTarget(vis, decision.target);
        setMode(decision.strategy, chosen ? `Tracking ${chosen.username} (${Math.round(chosen.distance)}m)` : (decision.reason || 'Searching'));
        await chase.chaseTarget(chosen, { strategy: decision.strategy });
        await sleep(150);
      } catch (err) {
        console.error('[loop error]', err?.message || err);
        await sleep(500);
      }
    }
  }

  function handleCommand(sender, rawText) {
    const text = sanitizeChatText(rawText, 120);
    if (!text.startsWith('!')) return;

    const allowed = new Set([config.owner, ...(config.runners || [])].filter(Boolean).map(s => s.toLowerCase()));
    if (sender && !allowed.has(sender.toLowerCase())) {
      console.log(`[CMD IGNORED] "${sender}" tried "${text}" (add "${sender}" to config.json owner/runners)`);
      return;
    }

    const key = `${sender || 'console'}:${text.toLowerCase()}`, now = Date.now();
    if (key === lastCmdKey && now - lastCmdAt < 900) return;
    lastCmdKey = key; lastCmdAt = now;

    if (!brain || !survival || !chase) {
      reporter.send('CMD', 'Bot is still spawning, try again in 2 seconds.', { priority: 0, dedup: false });
      return;
    }

    const [cmd, ...args] = text.split(/\s+/);
    switch (cmd.toLowerCase()) {
      case '!start': {
        const s = Number.isFinite(Number(args[0])) && Number(args[0]) >= 0 ? Number(args[0]) : (config.headStartSeconds ?? 30);
        matchActive = true; lastMode = '';
        brain.clearOverrides();
        reporter.send('START', s > 0 ? `Manhunt started! ${s}s head start — RUN! Targets: ${(config.runners || []).join(', ')}` : 'Manhunt started! Hunting now!', { priority: 0, dedup: false });
        startHeadStartCountdown(s);
        break;
      }
      case '!stop':
        matchActive = false; headStartEndsAt = 0; clearHeadStartTimer();
        switchController('IDLE'); bot.clearControlStates();
        reporter.send('CMD', 'Manhunt paused. Say !start to resume.', { priority: 0, dedup: false });
        break;
      case '!status': {
        const g = getGearStatus(bot), vis = chase.updateRunnerObservations();
        const r = vis.length ? vis.map(x => `${x.username}:${Math.round(x.distance)}m`).join(', ') : 'none visible';
        const rem = headStartEndsAt > Date.now() ? ` (${Math.ceil((headStartEndsAt - Date.now()) / 1000)}s headstart)` : '';
        reporter.send('STATUS', `${matchActive ? 'ACTIVE' : 'PAUSED'}${rem} | Mode:${chase.mode} | HP:${Math.round(bot.health ?? 20)} Gear:${g.gearScore}/100 | ${r}`, { priority: 0, dedup: false });
        break;
      }
      case '!gear':
        reporter.send('GEAR', survival.getGearSummary(), { priority: 0, dedup: false });
        break;
      case '!brain': {
        const wantPing = /^(ping|test)$/i.test(args[0] || '') || (brain.isLlmReady && brain.currentDecision.updatedAt === 0);
        if (wantPing) {
          reporter.send('BRAIN', 'Testing Groq brain...', { priority: 0, dedup: false });
          const vis = chase.updateRunnerObservations();
          brain.testNow(snapshot(vis, 'Manual !brain check')).then(res => {
            if (alive) reporter.send('BRAIN', res.message, { priority: 0, dedup: false });
          });
        } else {
          reporter.send('BRAIN', brain.getSummary(), { priority: 0, dedup: false });
        }
        break;
      }
      case '!hunt': {
        const a = args.join(' ');
        if (!a || a.toLowerCase() === 'auto') {
          brain.clearOverrides();
          reporter.send('CMD', 'Target lock cleared (auto mode).', { priority: 0, dedup: false });
        } else {
          const online = findOnlinePlayer(bot, a);
          const m = online?.username || (config.runners || []).find(r => r.toLowerCase() === a.toLowerCase()) || a;
          matchActive = true; headStartEndsAt = 0; clearHeadStartTimer();
          brain.setForcedTarget(m);
          reporter.send('CMD', `Locked onto ${m} and hunting now!`, { priority: 0, dedup: false });
        }
        break;
      }
      case '!gearup': {
        const g = (args[0] || 'iron').toLowerCase();
        matchActive = true; headStartEndsAt = 0; clearHeadStartTimer();
        brain.setForcedGearUp(g);
        reporter.send('CMD', `Forced GEAR_UP (${g}) active!`, { priority: 0, dedup: false });
        break;
      }
      case '!verbose': {
        const on = (args[0] || '').toLowerCase() !== 'off';
        reporter.setVerbose(on);
        reporter.send('CMD', `Verbose chat ${on ? 'ON' : 'OFF'}.`, { priority: 0, dedup: false });
        break;
      }
      case '!help':
        reporter.send('CMD', '!start [sec] | !stop | !status | !gear | !brain [ping] | !hunt <name|auto> | !gearup [iron|boat|food] | !verbose on|off', { priority: 0, dedup: false });
        break;
    }
  }

  activeCommandHandler = handleCommand;

  bot.on('chat', (u, m) => { if (u !== bot.username) handleCommand(u, m); });
  bot.on('messagestr', (m) => {
    const clean = sanitizeChatText(m, 260);
    const hit = clean.match(/(?:<([A-Za-z0-9_]{3,16})>|\[([A-Za-z0-9_]{3,16})\]|([A-Za-z0-9_]{3,16})\s*(?::|»|->|>))\s*(![a-zA-Z0-9_ -]+)$/);
    const sender = (hit?.[1] || hit?.[2] || hit?.[3] || '').trim();
    if (sender && sender !== bot.username) handleCommand(sender, hit[4]);
  });

  bot.once('spawn', () => {
    if (!alive) return;
    reconnectAttempts = 0;

    // Critical Paper 1.21.11 hitbox epsilon fix (PrismarineJS/mineflayer#3913):
    // Prevents server movement rejections / 50ms position teleports that glue the bot to 1-block ledges & walls.
    if (bot.physics && bot.physics.playerHalfWidth === 0.3) {
      bot.physics.playerHalfWidth = 0.30000003;
      bot.physics.playerHeight = 1.80000018;
    }

    bot.pathfinder.setMovements(buildMovements());
    bot.pathfinder.thinkTimeout = 5000;
    bot.pathfinder.tickTimeout = 40;
    bot.pathfinder.searchRadius = 64;

    survival = createSurvivalController(bot, { onStatus: m => reporter.send('SURVIVAL', m, { priority: 2 }) });
    chase = createChaseController(bot, config, { onStatus: m => reporter.send('CHASE', m, { priority: 2 }) });
    combat = createCombatController(bot, config, { onStatus: m => reporter.send('PVP', m, { priority: 2 }) });
    brain = createBrain(config.llm, { logger: console, onDecision: d => reporter.send('PLAN', `${d.strategy} (${d.target || 'auto'}) - ${d.reason}`, { priority: 2 }) });

    setTimeout(() => {
      if (!alive) return;
      reporter.send('READY', `Terminator v6.1 online! Brain: ${brain.isLlmReady ? 'Groq 2026' : 'heuristic'} | Say !start or !brain`, { priority: 0, dedup: false });
    }, 1500);
    runMainLoop();
  });

  bot.on('death', () => {
    switchController('IDLE');
    bot.clearControlStates();
    reporter.send('ALERT', 'Terminator died! Respawning...', { priority: 1, dedup: false });
    brain?.recordMemory('Died; need starter gear');
  });

  bot.on('kicked', (reason) => {
    lastKickReason = parseKickReason(reason);
    console.log(`[KICKED BY SERVER] ${lastKickReason}`);
    if (FATAL_KICK_RX.test(lastKickReason)) fatalKick = true;
  });

  bot.on('error', (err) => console.error('[bot error]', err?.message || err));

  bot.on('end', (reason) => {
    if (!alive) return;
    alive = false;
    clearHeadStartTimer();
    reporter.destroy(); combat?.destroy(); chase?.destroy(); survival?.destroy();

    const r = lastKickReason || parseKickReason(reason);
    const now = Date.now();
    recentDisconnects.push(now);
    while (recentDisconnects.length && now - recentDisconnects[0] > 45000) recentDisconnects.shift();

    if (fatalKick) {
      console.log(`[STOPPED] Fatal server kick: "${r}". Fix server/config and restart.`);
      return;
    }
    if (recentDisconnects.length >= 3) {
      console.log(`[STOPPED] Disconnected 3 times in 45s (last reason: "${r}"). Stopping reconnect loop — check server console / allow-flight / version in config.json.`);
      return;
    }
    const delay = Math.min(30000, 5000 * Math.pow(1.5, reconnectAttempts++));
    console.log(`[DISCONNECTED] Reason: "${r}". Reconnecting in ${Math.round(delay / 1000)}s...`);
    reconnectTimer = setTimeout(createBotInstance, delay);
  });
}

createBotInstance();
