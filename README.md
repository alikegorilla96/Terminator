# Manhunt Terminator Bot (v2.1)

Mineflayer Manhunt hunter bot built to hunt **2+ runners** on Minecraft Java Edition (including Aternos servers). Features multi-runner trail tracking, real sprint-jumping, water-stuck rescue, upgraded PvP (crit-hops, W-tap, offhand shield blocking, axe shield-break), MLG water clutches, and an optional **free/small LLM strategic brain**.

## What Was Fixed & Added

- **Actually Chases After the 30s Head Start**: Passively tracks both runners' positions and escape headings during the head start, aborts gathering the instant the head start ends, and runs a 4-stage pursuit (**Portal -> Last Known Pos -> Escape Heading Extrapolation -> Player Clues [torches/tables/furnaces] -> Expanding Spiral Search**) so it never gets stuck mining forever.
- **No More Getting Stuck in Water**: Holds buoyancy (`jump`) continuously while in water, never lets combat/chase clear `jump` while swimming, raises pathfinder `liquidCost`, and runs a dedicated water-escape maneuver (digs riverbank steps or swims directly to the nearest dry shore).
- **Real Sprint-Jumping**: Actively sprint-jumps during chase, search, and combat close-in whenever headroom and footing ahead are safe (avoids lava, cliffs, and low-ceiling rubberbanding).
- **Free/Small LLM Strategic Brain (`src/brain.js`)**: Runs asynchronously in the background (never lags PvP or MLG clutches) to make big decisions between two runners (`FOCUS_TARGET`, `HUNT_NEAREST`, `GEAR_UP`, `SEARCH_AREA`, `AMBUSH_PORTAL`, `RETREAT_AND_REGROUP`) with optional playful taunts and an automatic zero-setup heuristic fallback.

## Install & Run

Requires **Node.js 22 or newer**.

For Microsoft authentication, use a separate Minecraft account for the bot if you want to play at the same time. Set `username` to that account's exact Minecraft name. The bot stores its sign-in cache in the ignored `.auth-cache/` folder.

```sh
cp config.example.json config.json
# Edit config.json with your Aternos host, version, username, runners, and owner
npm install
npm test
npm start
```

## Optional: Enable the Free LLM Brain

The LLM is disabled in the sample config. To enable Groq, set `llm.enabled` to `true`, use `llama-3.3-70b-versatile` with `llama-3.1-8b-instant` as fallback, and add your key to the local, gitignored `config.json` or set `GROQ_API_KEY` in the environment. Never put an API key in a committed file.

When enabled, the selected service receives the game snapshot, including runner names and positions. If the LLM is disabled, unconfigured, or unavailable, the bot uses its built-in tactical fallback.

Other provider examples:

| Provider | Model Example | Cost | Setup |
| :--- | :--- | :--- | :--- |
| **`groq`** (recommended, fastest) | `llama-3.3-70b-versatile` | Free tier | Get key at `console.groq.com`, set `GROQ_API_KEY` env var or `llm.apiKey` |
| **`gemini`** | `gemini-2.5-flash-lite` | Free tier | Get key at `aistudio.google.com`, set `GEMINI_API_KEY` env var or `llm.apiKey` |
| **`ollama`** (100% local) | `llama3.2:3b` or `qwen2.5:3b` | Free, no key | Run `ollama pull llama3.2:3b` locally |
| **`openrouter`** | `meta-llama/llama-3.2-3b-instruct:free` | Free tier | Get key at `openrouter.ai`, set `OPENROUTER_API_KEY` or `llm.apiKey` |

If an API call times out or rate-limits, the bot falls back to the configured smaller Groq model and then to its built-in tactical fallback.

## In-Game Commands (Owner Only)

- `!start` — Starts the Manhunt (`headStartSeconds` head start, then hunts).
- `!stop` — Stops hunting and clears active goals.
- `!status` — Reports current mode, runner distances, or active search stage.
- `!gear` — Reports health, food, weapons, armor, shield, and water bucket status.
- `!brain` — Shows the LLM brain's current strategy, target, and reasoning.
- `!hunt <player|auto>` — Locks onto a specific runner or returns to automatic targeting.
- `!help` — Lists available commands.
