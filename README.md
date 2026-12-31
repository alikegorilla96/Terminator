# Minecraft Manhunt Terminator (v4.1)

Mineflayer `4.39.1` hunter bot for Minecraft Java `1.21.11` (Paper / Aternos) designed to hunt **2 human runners**.

## Key Features
- **Paper 1.21.11 Hitbox Fix (`#3913`)**: Prevents server rubberbanding on hills, water exits, and sprint-jumps.
- **True 1.13–1.21.11 Sprint-Swimming**: Bypasses pathfinder on open water to dive and sprint-swim at ~5.6 m/s with an 8s breath guard (`#4212` safe).
- **Working Boat Crafting & Packet Steering (`#4222`)**: Crafts boats from matching wood species, places & mounts them across wide water, and steers via a 50ms `steer_boat` + `vehicle_move` packet loop.
- **1v2 PvP Combat FSM**: Hard handoff to manual PvP within 5m, true non-sprint 1.5× falling crits, W-tap knockback resets, axe shield-breaks with 5s `entity_status: 30` disable tracking, 1v2 anti-sandwich escape, and packet-safe `bot.consume()` eating.
- **Smart Gearing Balance**: Deterministic 0–100 `gearScore` ensures starter stone tools, shield-first iron upgrades, wall-clock smelting (`#4217` safe), water bucket MLG clutch, and food without mining forever.
- **Sensory Tracking & Portals**: Tracks runner escape headings, `sound_effect` packets, live mining progress, placed clue blocks (with village suppression), and 4s Nether portal crossing.
- **2026 Groq Free-Tier Strategic Brain**: Rotates `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`, and `openai/gpt-oss-120b` (300 RPD combined) with strict JSON schema decoding and instant heuristic fallback.
- **Aternos-Safe In-Game Chat Reporter**: Sends status updates to both PowerShell and Minecraft chat with 2.2s spacing, 3/10s + 18/60s caps, and dedup.

## Setup
1. `npm install`
2. Copy `config.example.json` to `config.json` and fill in your server host, runners, and Groq API key (`config.json` is gitignored).
3. `npm run check && npm test`
4. `npm start`

## In-Game Commands
- `!start [seconds]` — Start the manhunt (default 30s head start)
- `!stop` — Pause the bot
- `!status` — Print mode, HP, food, gearScore, and runner distances
- `!gear` — Print detailed equipment & inventory summary
- `!brain [ping]` — Print active Groq model, quota, strategy, and lock timer; `!brain ping` tests the live endpoint
- `!hunt <player|auto>` — Lock onto a specific runner or return to auto
- `!gearup [stone|iron|shield|boat|food]` — Force a gear upgrade cycle
- `!verbose on|off` — Toggle detailed in-game chat updates
- `!help` — List commands
