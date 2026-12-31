import mineflayer from 'mineflayer';
import pathfinderApi from 'mineflayer-pathfinder';
import { plugin as collectBlockPlugin } from 'mineflayer-collectblock';
import { plugin as pvpPlugin } from 'mineflayer-pvp';
import armorManager from 'mineflayer-armor-manager';
import { loader as autoEatPlugin } from 'mineflayer-auto-eat';

import {
  HAZARD_BLOCKS,
  countItems,
  createChatReporter,
  getGearStatus,
  hasBoat,
  loadConfig,
  sleep
} from './src/utils.js';
import { createBrain } from './src/brain.js';
import { craftAvailable, smeltAvailable } from './src/crafting.js';
import { fillWaterBucket, mineNextResource } from './src/mining.js';
import { createChaseController } from './src/chase.js';
import { createCombatController } from './src/combat.js';
import { createSurvivalController } from './src/survival.js';

const { pathfinder, Movements } = pathfinderApi;
const config = loadConfig(new URL('./config.json', import.meta.url));

let bot = null;
let reconnectAttempts = 0;

function createBotInstance() {
  const botOpts = {
    host: config.host,
    username: config.username,
    auth: config.auth || 'offline'
  };
  if (config.port) botOpts.port = config.port;
  if (config.version) botOpts.version = config.version;

  bot = mineflayer.createBot(botOpts);

  // CRITICAL Paper 1.21.11 hitbox fix (Mineflayer #3913 / pathfinder PR #364):
  // Eliminates server rubberbanding on 1-block hills, water exits, and sprint-jumps.
  if (bot.physics && bot.physics.playerHalfWidth === 0.3) {
    bot.physics.playerHalfWidth = 0.30000003;
    bot.physics.playerHeight = 1.80000018;
  }

  bot.loadPlugin(pathfinder);
  bot.loadPlugin(collectBlockPlugin);
  bot.loadPlugin(pvpPlugin);
  bot.loadPlugin(armorManager);
  bot.loadPlugin(autoEatPlugin);

  const reporter = createChatReporter(bot, {
    enabled: config.chatStatusUpdates !== false,
    verbose: config.chatAnnouncements !== false
  });

  bot.on('botLog', (msg) => {
    reporter.send('GEAR', msg, { priority: 2, chat: true });
  });

  let brain = null;
  let chase = null;
  let combat = null;
  let survival = null;

  let matchActive = false;
  let headStartEndsAt = 0;
  let headStartAnnounced = new Set();
  let mainLoopRunning = false;
  let gearWindowUntil = 0;
  let lastGearWindowAt = 0;
  let lastHeartbeatAt = 0;
  let lastModeReported = '';

  function buildMovements() {
    const m = new Movements(bot);
    m.canDig = true;
    m.allow1by1towers = true;
    m.allowFreeMotion = false;
    m.allowParkour = true;
    m.allowSprinting = true;
    m.maxDropDown = 4;
    // Prevent excessive bridging on descents & prefer dry land over wading
    m.placeCost = 12;
    m.liquidCost = 10;

    // Populate blocksToAvoid with all environmental hazards
    for (const name of HAZARD_BLOCKS) {
      const def = bot.registry?.blocksByName?.[name];
      if (def) m.blocksToAvoid.add(def.id);
    }
    return m;
  }

  function buildSnapshot(visibleRunners, eventNote = null) {
    const g = getGearStatus(bot);
    return {
      bot: {
        hp: Math.round(bot.health ?? 20),
        health: Math.round(bot.health ?? 20),
        food: Math.round(bot.food ?? 20),
        dim: bot.game?.dimension || 'overworld',
        inWater: Boolean(bot.entity?.isInWater),
        inBoat: Boolean(chase?.isInBoat),
        gearScore: g.gearScore,
        tier: g.tier,
        weaponRank: g.weaponRank,
        pickRank: g.pickRank,
        armor: g.armorPieces,
        hasShield: g.hasShield,
        hasWater: g.hasWater,
        hasBoat: g.hasBoat,
        foodCount: g.foodCount,
        rawIron: g.rawIron,
        ironIngots: g.ironIngots,
        blocks: g.blocksCount
      },
      runners: chase ? chase.getRunnerSnapshots() : [],
      clue: chase ? chase.getRecentClueSummary() : null,
      event: eventNote
    };
  }

  async function runGearStep(goal, shouldAbort) {
    if (shouldAbort()) return false;
    if (await craftAvailable(bot, { gearGoal: goal })) return true;
    if (shouldAbort()) return false;
    if (await fillWaterBucket(bot)) return true;
    if (shouldAbort()) return false;
    if (await smeltAvailable(bot, shouldAbort)) {
      await craftAvailable(bot, { gearGoal: goal });
      return true;
    }
    if (shouldAbort()) return false;
    const mined = await mineNextResource(bot, {
      collectBlock: bot.collectBlock,
      shouldAbort,
      gearGoal: goal
    });
    if (mined && !shouldAbort()) {
      await craftAvailable(bot, { gearGoal: goal });
    }
    return mined;
  }

  function announceMode(mode, detail) {
    if (mode === lastModeReported) return;
    lastModeReported = mode;
    reporter.send('MODE', `${mode}: ${detail}`, { priority: 1, chat: true });
  }

  function maybeHeartbeat(visibleRunners) {
    const now = Date.now();
    if (now - lastHeartbeatAt < 35000) return;
    lastHeartbeatAt = now;
    const g = getGearStatus(bot);
    const rText = visibleRunners.length > 0
      ? visibleRunners.map(r => `${r.username}:${Math.round(r.distance)}m`).join(', ')
      : 'no visual (tracking)';
    const strat = brain?.currentDecision?.strategy || 'HUNT';
    reporter.send(
      'STATUS',
      `${strat} | HP:${Math.round(bot.health ?? 20)} Gear:${g.gearScore}/100 (${g.tier}${g.hasShield ? '+Shld' : ''}${g.hasBoat ? '+Boat' : ''}) | ${rText}`,
      { priority: 3, chat: true }
    );
  }

  async function runMainLoop() {
    if (mainLoopRunning) return;
    mainLoopRunning = true;

    while (bot && bot.entity) {
      try {
        if (!matchActive) {
          await sleep(400);
          continue;
        }

        await survival.maintainEquipment();
        const visibleRunners = chase.updateRunnerObservations();
        const now = Date.now();

        // --- PHASE 1: HEAD START ---
        if (now < headStartEndsAt) {
          const secsLeft = Math.ceil((headStartEndsAt - now) / 1000);
          if ([30, 15, 10, 5, 3, 2, 1].includes(secsLeft) && !headStartAnnounced.has(secsLeft)) {
            headStartAnnounced.add(secsLeft);
            reporter.send('HEADSTART', `${secsLeft}s left...`, { priority: 1, chat: true });
          }
          if (config.gatherDuringHeadStart !== false) {
            await runGearStep('stone', () => !matchActive || Date.now() >= headStartEndsAt);
          } else {
            await sleep(250);
          }
          continue;
        }

        // Transition out of head start
        if (headStartEndsAt > 0) {
          headStartEndsAt = 0;
          bot.pathfinder?.setGoal(null);
          try { bot.stopDigging?.(); } catch {}
          reporter.send('HUNT', 'Head start over! Hunting runners now!', { priority: 1, chat: true });
          brain.maybeThink(buildSnapshot(visibleRunners, 'Headstart ended'), {
            urgent: true,
            preferSmart: true,
            onTaunt: (t) => reporter.send('AI', t, { priority: 3, chat: true })
          });
        }

        // --- PHASE 2: ACTIVE HUNT + SMART GEARING ---
        const g = getGearStatus(bot);
        const nearestDist = visibleRunners[0]?.distance ?? Infinity;

        // Consult Groq brain asynchronously (respects commitmentSeconds hysteresis + rate limits)
        const decision = brain.maybeThink(buildSnapshot(visibleRunners), {
          urgent: false,
          onTaunt: (t) => reporter.send('AI', t, { priority: 3, chat: true })
        });

        maybeHeartbeat(visibleRunners);

        // Emergency: runner is right in our face (<= combatRange) -> FIGHT!
        const combatRange = config.combatRange || 16;
        if (visibleRunners.length > 0 && nearestDist <= combatRange &&
            decision.strategy !== 'RETREAT_AND_REGROUP') {
          chase.stop();
          const chosen = visibleRunners.find(r => r.username === decision.target) || visibleRunners[0];
          announceMode('COMBAT', `Engaging ${chosen.username} (${Math.round(chosen.distance)}m)`);
          await combat.engage(chosen, visibleRunners, { aggression: decision.aggression });
          await sleep(60);
          continue;
        }

        // Low-HP retreat/kite
        if (decision.strategy === 'RETREAT_AND_REGROUP') {
          chase.stop();
          announceMode('RETREAT', decision.reason);
          if (visibleRunners.length > 0) {
            combat.tickRetreatAndKite(visibleRunners);
          } else {
            await runGearStep('food', () => !matchActive || (chase.updateRunnerObservations()[0]?.distance ?? Infinity) <= 14);
          }
          await sleep(120);
          continue;
        }

        // Smart Gear-Up Gate:
        // 1. Always finish starter stone tools/weapon if runners are > 10m away
        // 2. Honor LLM GEAR_UP strategy or smelt raw iron when runners are > 22m away (capped in 25s bursts)
        const needsStarter = !g.isStarterReady && nearestDist > 10;
        const hasPendingIron = (g.rawIron >= 3 || g.ironIngots >= 2) && nearestDist > 22;
        const llmWantsGear = decision.strategy === 'GEAR_UP' && nearestDist > 14;
        const wantsOpportunisticGear = !g.isWellGeared && nearestDist > 34 && now - lastGearWindowAt > 65000;

        if (needsStarter || hasPendingIron || llmWantsGear || wantsOpportunisticGear) {
          if (now > gearWindowUntil) {
            gearWindowUntil = now + (needsStarter ? 35000 : 25000);
            lastGearWindowAt = now;
          }
          combat.stop();
          chase.stop();
          const goal = needsStarter ? 'stone' : (decision.gearGoal !== 'none' ? decision.gearGoal : 'iron');
          announceMode('GEAR_UP', `Upgrading (${goal}, score ${g.gearScore}/100)`);
          const didWork = await runGearStep(goal, () => {
            if (!matchActive) return true;
            const vis = chase.updateRunnerObservations();
            return (vis[0]?.distance ?? Infinity) <= (needsStarter ? 10 : 16);
          });
          if (!didWork) {
            // No nearby resources found — immediately pivot back to hunting/searching!
            gearWindowUntil = 0;
            lastGearWindowAt = now;
          } else {
            await sleep(150);
            continue;
          }
        }

        // --- CHASE / CUT_OFF / AMBUSH_PORTAL / SEARCH ---
        combat.stop();
        const chosenTarget = visibleRunners.find(r => r.username === decision.target) || visibleRunners[0] || null;
        if (chosenTarget) {
          announceMode(decision.strategy, `Tracking ${chosenTarget.username} (${Math.round(chosenTarget.distance)}m)`);
        } else {
          announceMode(decision.strategy, decision.reason || 'Searching for runners');
        }
        await chase.chaseTarget(chosenTarget, { strategy: decision.strategy });
        await sleep(140);
      } catch (err) {
        console.error('[loop error]', err?.message || err);
        await sleep(500);
      }
    }

    mainLoopRunning = false;
  }

  // --- Owner Command Handler (supports both raw `chat` and formatted `messagestr` for Paper/Ranks) ---
  let lastCmdKey = '';
  let lastCmdAt = 0;

  function handleCommand(sender, rawText) {
    const text = String(rawText || '').trim();
    if (!text.startsWith('!')) return;

    const allowedSenders = new Set([
      String(config.owner || '').toLowerCase(),
      ...(config.runners || []).map(r => String(r).toLowerCase())
    ]);
    if (sender && !allowedSenders.has(sender.toLowerCase())) return;

    // Deduplicate if both `chat` and `messagestr` fire for the same message
    const cmdKey = `${sender || ''}:${text}`;
    const now = Date.now();
    if (cmdKey === lastCmdKey && now - lastCmdAt < 800) return;
    lastCmdKey = cmdKey;
    lastCmdAt = now;

    const [cmdRaw, ...args] = text.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();

    if (cmd === '!start') {
      const customSecs = Number(args[0]);
      const headSecs = Number.isFinite(customSecs) && customSecs >= 0
        ? customSecs
        : (config.headStartSeconds ?? 30);
      matchActive = true;
      headStartAnnounced.clear();
      headStartEndsAt = headSecs > 0 ? Date.now() + headSecs * 1000 : 0;
      lastModeReported = '';
      brain.clearOverrides();
      reporter.send('CMD', `Manhunt started! Head start: ${headSecs}s. Targets: ${(config.runners || []).join(', ')}`, { priority: 0 });
      return;
    }

    if (cmd === '!stop') {
      matchActive = false;
      headStartEndsAt = 0;
      combat?.stop();
      chase?.stop();
      bot.clearControlStates();
      reporter.send('CMD', 'Manhunt paused. Say !start to resume.', { priority: 0 });
      return;
    }

    if (cmd === '!status') {
      const g = getGearStatus(bot);
      const vis = chase?.updateRunnerObservations() || [];
      const rInfo = vis.length > 0
        ? vis.map(r => `${r.username}:${Math.round(r.distance)}m`).join(', ')
        : 'none visible';
      reporter.send(
        'STATUS',
        `${matchActive ? 'ACTIVE' : 'PAUSED'} | Mode:${chase?.mode || 'IDLE'} | HP:${Math.round(bot.health ?? 20)} Food:${Math.round(bot.food ?? 20)} | Gear:${g.gearScore}/100 | Runners:${rInfo}`,
        { priority: 0 }
      );
      return;
    }

    if (cmd === '!gear') {
      reporter.send('GEAR', survival.getGearSummary(), { priority: 0 });
      return;
    }

    if (cmd === '!brain') {
      reporter.send('BRAIN', brain.getSummary(), { priority: 0 });
      return;
    }

    if (cmd === '!hunt') {
      const targetArg = args[0];
      if (!targetArg || targetArg.toLowerCase() === 'auto') {
        brain.clearOverrides();
        reporter.send('CMD', 'Target lock cleared (auto mode).', { priority: 0 });
      } else {
        const matched = (config.runners || []).find(r => r.toLowerCase() === targetArg.toLowerCase()) || targetArg;
        brain.setForcedTarget(matched);
        reporter.send('CMD', `Target locked onto ${matched}!`, { priority: 0 });
      }
      return;
    }

    if (cmd === '!gearup') {
      const goal = (args[0] || 'iron').toLowerCase();
      brain.setForcedGearUp(goal);
      reporter.send('CMD', `Switching to GEAR_UP (${goal})!`, { priority: 0 });
      return;
    }

    if (cmd === '!verbose') {
      const flag = (args[0] || '').toLowerCase();
      if (flag === 'off') {
        reporter.setVerbose(false);
        reporter.send('CMD', 'In-game chat verbose mode OFF (commands & major alerts only).', { priority: 0 });
      } else {
        reporter.setVerbose(true);
        reporter.send('CMD', 'In-game chat verbose mode ON.', { priority: 0 });
      }
      return;
    }

    if (cmd === '!help') {
      reporter.send('CMD', 'Commands: !start [sec] | !stop | !status | !gear | !brain | !hunt <name|auto> | !gearup [iron|boat|food] | !verbose on|off', { priority: 0 });
    }
  }

  bot.on('chat', (username, message) => {
    if (username === bot.username) return;
    handleCommand(username, message);
  });

  bot.on('messagestr', (message) => {
    // Handles rank-prefixed Paper/Essentials chat like "[VIP] Steve: !start" or "&lt;Steve&gt; !start"
    const match = String(message || '').match(/(?:<([A-Za-z0-9_]{3,16})>|([A-Za-z0-9_]{3,16})\s*[:»>])\s*(![a-zA-Z0-9_ .-]+)$/);
    if (!match) return;
    const sender = match[1] || match[2];
    const cmdText = match[3];
    if (sender && sender !== bot.username) {
      handleCommand(sender, cmdText);
    }
  });

  bot.once('spawn', () => {
    reconnectAttempts = 0;
    bot.pathfinder.setMovements(buildMovements());

    survival = createSurvivalController(bot, {
      onStatus: (m) => reporter.send('SURVIVAL', m, { priority: 2, chat: true })
    });
    survival.configureAutoEat();

    chase = createChaseController(bot, config, {
      onStatus: (m) => reporter.send('CHASE', m, { priority: 2, chat: true })
    });

    combat = createCombatController(bot, config, {
      onStatus: (m) => reporter.send('PVP', m, { priority: 2, chat: true })
    });

    brain = createBrain(config.llm, {
      logger: console,
      onDecision: (d) => {
        reporter.send('PLAN', `${d.strategy} (${d.target || 'auto'}) - ${d.reason}`, { priority: 2, chat: true });
      }
    });

    reporter.send(
      'READY',
      `Terminator v4 online! Brain: ${brain.isLlmReady ? 'Groq 2026 pool' : 'heuristic'} | Say !start to begin.`,
      { priority: 0, chat: true }
    );

    runMainLoop();
  });

  bot.on('death', () => {
    combat?.stop();
    chase?.stop();
    reporter.send('ALERT', 'Terminator died! Respawning and re-gearing...', { priority: 1, chat: true });
    brain?.recordMemory('Died; need starter gear');
  });

  bot.on('kicked', (reason) => {
    console.log('[kicked]', reason);
  });

  bot.on('error', (err) => {
    console.error('[bot error]', err?.message || err);
  });

  bot.on('end', () => {
    reporter.destroy();
    combat?.stop();
    chase?.stop();
    const delay = Math.min(30000, 3000 * Math.pow(1.5, reconnectAttempts++));
    console.log(`[end] Disconnected. Reconnecting in ${Math.round(delay / 1000)}s...`);
    setTimeout(createBotInstance, delay);
  });
}

createBotInstance();