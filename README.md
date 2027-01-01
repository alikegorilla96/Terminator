# Minecraft Manhunt Terminator v6.1 (Java 1.21.11)

Lean Mineflayer `4.39.1` Manhunt hunter bot for **Minecraft Java 1.21.11** (Aternos Paper) with a Groq 2026 tactical brain.

## What's Fixed in v6
- **No more standing still / glued to ledges:** Applies the Paper 1.21.11 client hitbox epsilon fix (`playerHalfWidth = 0.30000003`, `playerHeight = 1.80000018`) and replaces broken `GoalFollow` + 140ms goal resets with debounced `GoalNear` + automatic stuck-recovery.
- **Working wood/stone/iron gathering & sheep hunting:** Removed stale `mineflayer-collectblock` and `mineflayer-pvp` plugins in favor of direct `GoalNear` + `bot.dig` + `entity.name === 'item'` drop pickup + direct mob chase-and-attack.
- **Pure Java 1.21.11:** Stripped out inactive Bedrock/Floodgate code to keep the codebase lean and focused.
- **Gap bridging and swimming recovery:** Uses grounded scaffold placement across missing footing, looks upward when surfacing, and keeps the bot's bridge blocks to dirt and stone-based blocks.

## Setup (Aternos Paper 1.21.11)
1. In Aternos **Options**, keep the server authentication setting matched to the bot account. For Microsoft-authenticated accounts, use `"auth": "microsoft"` in `config.json`; use a separate account for the bot. Enable **Allow Flight** to prevent false movement kicks.
2. Run `npm install` (cleanly drops old unused plugins).
3. Copy `config.example.json` to `config.json` and fill in your Aternos host/port, runners, and Groq API key.
4. Run `npm run check && npm test`
5. Run `npm start`

## Commands (In-Game Chat or PowerShell Console)
- `!start [seconds]` — Start the manhunt (default 30s head start, synced countdown)
- `!stop` — Pause the bot
- `!status` — Mode, HP, gearScore, and runner distances
- `!gear` — Detailed weapons, armor, shield, boat, MLG water, food
- `!brain [ping]` — Live Groq brain test / active model, latency, quota, and strategy
- `!hunt <name|auto>` — Lock onto a runner immediately
- `!gearup [stone|iron|shield|boat|food]` — Force an immediate gear upgrade
- `!verbose on|off` — Toggle detailed in-game chat updates
- `!help` — List commands
