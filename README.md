# Manhunt Terminator Bot

Fair-play Mineflayer Manhunt hunter bot for Minecraft Java Edition. Uses standard survival mechanics — crafting, mining, smelting, PvP, MLG water clutches, and portal tracking — with no cheats or admin commands.

## Aternos Setup Guide (Important!)

Most connection failures on Aternos happen because of **version**, **port**, or **Cracked/Auth** settings:

1. **Pick a Supported Minecraft Version on Aternos**:
   - `mineflayer@4.39.1` supports Java Edition **1.8 through 26.1** (it does **not** support 26.2/26.3+ yet).
   - Set Aternos and your Minecraft Launcher to **Java 1.21.11**. Mineflayer 4.39.1 has data for this version, but not the newer 26.4 protocol that caused `Unsupported protocol version 779`.
   - Put `"version": "1.21.11"` in `config.json`.
2. **Auth / Cracked Setting**:
   - Keep Aternos **Cracked OFF** and set `"auth": "microsoft"`. Sign in with the link/code printed in your terminal. The bot needs its own Minecraft account if you also want to join using your account.
   - Offline auth requires enabling **Cracked** on Aternos. That turns off account-name verification, so players can impersonate names; only use it on a private server where everyone understands that risk.
3. **Host & Port (Aternos SRV / DynIP)**:
   - Start your Aternos server and wait until it says **Online** (green).
   - Set `"host": "yourserver.aternos.me"` and `"port": null` in `config.json` so Mineflayer resolves Aternos's port automatically.
   - If your computer's DNS still fails to connect, click **Connect** on the Aternos Server page and copy the **DynIP** (e.g., `something.aternos.host:48291`) directly into `"host"` — the bot will split the host and port automatically.
4. **Downgrading an existing server**: Back up the world first. Aternos may require a reinstall to downgrade, which can delete the current world.
5. **Whitelist**: If Aternos Whitelist is ON, add the bot's `username` to the whitelist.

## Install & Run

Requires **Node.js 22 or newer**.

```sh
cp config.example.json config.json
# Edit config.json with your Aternos host, version, username, runners, and owner
npm install
npm test
npm start
```

## In-Game Commands (Owner Only)

- `!start` — Starts the Manhunt (waits for `headStartSeconds`, gearing up if `gatherDuringHeadStart` is `true`).
- `!stop` — Stops hunting and clears active goals.
- `!status` — Reports current mode and nearest runner distance.
- `!gear` — Reports health, food, weapons, tools, shield, and water bucket status.
- `!help` — Lists available commands.
