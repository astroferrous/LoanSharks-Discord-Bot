# LoanSharks Submissions bot

A Discord bot for bounty submissions in LoanSharks team events (Pirate Hunt, Landlords, and any event whose sheet has the same Bounties tab).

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
| The `/submit` command | Registered once from your PC | `register-commands.ps1` |

Teams come from Discord roles: give each player the role whose name matches their team's name on the Bounties tab. Capitals and extra spaces don't matter.

## Setting it up

You need: admin rights in the Discord server, a free Cloudflare account, and the event sheet set up with its site script already deployed (the Read me tab in the sheet covers that).

### 1. Create the bot in Discord

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**. Name it (for example "LoanSharks Bounties").
2. On **General Information**, copy the **Application ID** and **Public Key**. You'll need both.
3. On **Bot**, click **Reset Token** and copy the token. Keep it private: anyone with it can act as the bot. Leave every Privileged Gateway Intent off; the bot doesn't need them.
4. On **Installation**, untick User Install. Under Guild Install add the scopes `bot` and `applications.commands`, and the permissions **View Channels**, **Send Messages**, **Attach Files** and **Embed Links**. Open the Install Link and add the bot to your server.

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

## Testing

`test/harness.html` runs the real `worker.js` and `sheet/bot.gs` against a pretend Discord server and a pretend sheet. Serve this folder (for example `python -m http.server 8770`) and open `http://localhost:8770/test/harness.html`. Every line should show ✔.
