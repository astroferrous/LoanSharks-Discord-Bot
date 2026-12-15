# LoanSharks Submissions bot

A Discord bot for drop submissions in LoanSharks events: team bounty events (Pirate Hunt, Landlords, and any event whose sheet has the same Bounties tab), and the solo Coxmas bingo ([Coxmas mode](#coxmas-mode)).

**For players:** type `/submit`, pick the bounty from the list (it searches as you type), attach your screenshot, and send. The bot posts a receipt in the channel. The receipt changes to ✅ or ❌ (with the reason) once a host has checked it.

**For hosts:** each submission lands in a private review channel with the screenshot, the team, the player, what it pays and the team's claims so far. Click **Approve** and the bot adds 1 to that team's column on the sheet's Bounties tab, so the website updates by itself. Click **Reject** and type a reason; the player sees it on their receipt. Every submission is also kept on a private **Submissions** tab in the sheet.

The bot refuses a submission before it reaches you when:
- the player has no team role, or more than one;
- the bounty isn't on the Bounties tab;
- the team has already claimed it as many times as its Limit allows;
- the file isn't an image.

## How it fits together

| Piece | Where it runs | File |
|---|---|---|
| The bot | A free Cloudflare Worker | `worker.js` |
| The sheet's side | The event sheet's Apps Script, next to the site's own script | `sheet/bot.gs` |
| Coxmas's web address | The Coxmas sheet's Apps Script, next to `bot.gs` | `sheet/coxmas-endpoint.gs` |
| The `/submit` command (and `/link` for Coxmas) | Registered from your PC | `register-commands.ps1` |

Teams come from Discord roles: give each player the role whose name matches their team's name on the Bounties tab. Capitals and extra spaces don't matter.

## Setting it up

You need: admin rights in the Discord server, a free Cloudflare account, and the event sheet set up with its site script already deployed (the Read me tab in the sheet covers that).

### 1. Create the bot in Discord

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**. Name it (for example "LoanSharks Bounties").
2. On **General Information**, copy the **Application ID** and **Public Key**. You'll need both.
3. On **Bot**, click **Reset Token** and copy the token. Keep it private: anyone with it can act as the bot. Leave every Privileged Gateway Intent off; the bot doesn't need them.
4. On **Installation**, untick User Install. Under Guild Install add the scopes `bot` and `applications.commands`, and the permissions **View Channels**, **Send Messages**, **Attach Files**, **Embed Links**, **Add Reactions** and **Read Message History**. Open the Install Link and add the bot to your server.

### 2. Set up the server

1. Make a role for each team, named exactly as the team is named on the sheet, and give players their team's role.
2. Make a **Host** role for the people who approve (server admins can always approve too). Turn on Developer Mode (User Settings → Advanced), then right-click the role → **Copy Role ID**.
3. Make a private **review** channel that only hosts and the bot can see. Right-click it → **Copy Channel ID**.
4. Right-click the server icon → **Copy Server ID**.

### 3. Add the bot's side to the event sheet

1. In the event sheet, open **Extensions → Apps Script**.
2. Click **+** next to Files → **Script**, name it `bot`, and paste in everything from `sheet/bot.gs`.
3. The site's own script (Pirate Hunt's `fire-endpoint.gs` or Landlords' `roll-endpoint.gs`) already has the line that hands bot requests to it. If your copy is older, paste in the current version from the event's repo.
4. **Project Settings** (the gear) → **Script properties** → add `BOT_SECRET` with a long random phrase of your own. Keep it private.
5. **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**. The web app URL stays the same.

### 4. Create the Worker on Cloudflare

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/) go to **Workers & Pages → Create → Create Worker**, name it (for example `loansharks-bounties`) and deploy the starter.
2. Click **Edit code**, delete everything, paste in all of `worker.js`, and **Deploy**.
3. Under **Settings → Variables and Secrets**, add:

   | Name | Type | Value |
   |---|---|---|
   | `DISCORD_APPLICATION_ID` | Text | Application ID from step 1 |
   | `DISCORD_PUBLIC_KEY` | Text | Public Key from step 1 |
   | `REVIEW_CHANNEL_ID` | Text | the review channel's ID |
   | `HOST_ROLE_ID` | Text | the Host role's ID |
   | `BOUNTIES_CSV` | Text | the sheet's published Bounties link, as CSV (File → Share → Publish to web → Bounties → CSV) |
   | `SHEET_URL` | Text | the sheet script's Web app URL (ends in `/exec`) |
   | `DISCORD_BOT_TOKEN` | **Secret** | the bot token from step 1 |
   | `SHEET_SECRET` | **Secret** | the same phrase as `BOT_SECRET` |

4. Copy the Worker's address (`https://loansharks-bounties.<you>.workers.dev`). Opening it should say "LoanSharks Submissions bot is running."

### 5. Connect Discord to the Worker

1. In the Developer Portal → **General Information**, paste the Worker's address into **Interactions Endpoint URL** and **Save**. Discord checks the address straight away; if it refuses, recheck `DISCORD_PUBLIC_KEY`.
2. On your PC, in this folder, run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\register-commands.ps1 -ApplicationId <Application ID> -ServerId <Server ID>
   ```

   It asks for the bot token and registers `/submit` in your server. It shows up straight away.

### 6. Try it

Give yourself a team role, `/submit` a test bounty with any screenshot, approve it in the review channel, and check that the team's count went up on the Bounties tab. Set it back to what it was afterwards.

## Each new event

The Worker and the Discord bot stay the same. For a new event:
1. Add `sheet/bot.gs` and `BOT_SECRET` to the new event sheet, and deploy a new version.
2. In the Worker's settings, change `BOUNTIES_CSV` and `SHEET_URL` to the new sheet's links.
3. Make the new teams' roles.
4. If the last event was Coxmas, clear `EVENT_MODE` and run `register-commands.ps1` again without `-Event coxmas`, so `/submit` asks for a bounty again.

## Coxmas mode

Coxmas is a solo event, so the bot works a little differently:

- **Players** type `/link` once with their RSN, picked from the list of players on the leaderboard. Then `/submit` lists the 9 tiles instead of bounties. Players whose Discord nickname or username is already their RSN can skip `/link`.
- **Hosts** see the RSN, the Discord account and the player's progress on that tile (for example `1 of 3`). **Approve** adds 1 to the player's count on the Tile Progress table (`1/3` becomes `2/3`), so the leaderboard updates by itself. A finished tile can't be submitted or approved again.
- **No team roles** are needed. Each RSN can be linked to one Discord account; the links are kept on a private **Discord links** tab, where a host can fix a wrong one by editing or deleting its row.

### Switching the bot to Coxmas

1. **The sheet.** The Coxmas sheet has no script yet. In the Coxmas sheet open **Extensions → Apps Script**. Paste all of `sheet/coxmas-endpoint.gs` into the first file (replacing what's there), then click **+** → **Script**, name it `bot`, and paste in all of `sheet/bot.gs`.
2. **Project Settings** (the gear) → **Script properties** → add `BOT_SECRET` with the same phrase as the Worker's `SHEET_SECRET`.
3. **Deploy → New deployment** → type **Web app**, Execute as **Me**, Who has access **Anyone** → **Deploy**. Allow access when Google asks, then copy the **Web app URL** (it ends in `/exec`).
4. **The Worker.** In Cloudflare, under **Settings → Variables and Secrets**, set:

   | Name | Value |
   |---|---|
   | `EVENT_MODE` | `coxmas` |
   | `PROGRESS_CSV` | the Tile Progress tab's Publish to web link. The link the Coxmas website already uses works as it is. |
   | `SHEET_URL` | the Web app URL from step 3 |

   Then **Deploy**. `BOUNTIES_CSV` isn't used in Coxmas mode and can stay as it is.
5. Open the Worker's address with `/check` on the end. It should say `Event: Coxmas` and every line should start with `OK`.
6. **The commands.** Run the register script with `-Event coxmas`, so `/submit` asks for a tile and `/link` appears:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\register-commands.ps1 -ApplicationId <Application ID> -ServerId <Server ID> -Event coxmas
   ```

7. **Try it.** `/link` yourself, `/submit` a tile with any screenshot, reject it with the reason `test`, and check the receipt. Rejecting leaves the leaderboard as it was.

The counts on the Tile Progress table stay typed text like `0/3`, so hosts can still change them by hand. Every player needs a count in every tile column (`0/1` rather than blank), as the website already expects.

## Testing

`test/harness.html` (team events) and `test/coxmas.html` (Coxmas mode) run the real `worker.js` and sheet scripts against a pretend Discord server and a pretend sheet. Serve this folder (for example `python -m http.server 8770`) and open `http://localhost:8770/test/harness.html` or `http://localhost:8770/test/coxmas.html`. Every line should show ✔.
