/**
 * LoanSharks Submissions bot: a Discord bot for bounty submissions.
 *
 * Players type /submit, pick the bounty from a list read live from the event sheet, and attach a screenshot.
 * The bot works out their team from their Discord team role, checks the bounty with the sheet, posts a receipt
 * in the channel they submitted from, and sends the screenshot to a private review channel with Approve and
 * Reject buttons. Approve adds 1 to the team's claim count on the sheet's Bounties tab, so the website updates
 * by itself; Reject asks the host for a reason. Either way, the player's receipt is updated.
 *
 * Coxmas mode (EVENT_MODE = coxmas) is for the solo Coxmas bingo: players /submit a tile instead of a bounty,
 * the bot finds their RSN from /link (or their Discord name), and Approve adds 1 to their count for that tile
 * on the sheet's Tile Progress table.
 *
 * This file runs as a Cloudflare Worker. Paste it into the Worker's editor (see README.md) and set:
 *   Variables:  DISCORD_APPLICATION_ID   the bot's Application ID
 *               DISCORD_PUBLIC_KEY       the bot's Public Key
 *               REVIEW_CHANNEL_ID        the private channel where hosts approve and reject
 *               HOST_ROLE_ID             the role that may approve and reject (server admins always can)
 *               EVENT_MODE               leave empty for team events; coxmas for Coxmas
 *               BOUNTIES_CSV             team events: the published link of the sheet's Bounties tab, as CSV
 *               PROGRESS_CSV             Coxmas: the published link of the sheet's Tile Progress tab
 *               SHEET_URL                the event sheet script's Web app URL (it ends in /exec)
 *   Secrets:    DISCORD_BOT_TOKEN        the bot's token
 *               SHEET_SECRET             a long random phrase, also saved in the sheet script as BOT_SECRET
 */

const API = 'https://discord.com/api/v10';
const EPHEMERAL = 64;
const NO_PINGS = { parse: [] };
const COLOURS = { pending: 0xe9c046, approved: 0x4fb35a, rejected: 0xd9463e };
const APPROVED_REACTIONS = ['\u{1F988}', '\u{1F916}'];   // shark, robot: added to an approved receipt, in this order
const CACHE_SECONDS = 60;
const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/i;

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'GET') {
      if (new URL(request.url).pathname === '/check') return new Response(await selfCheck(env), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      return new Response('LoanSharks Submissions bot is running. Open /check to test its settings.');
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const body = await request.text();
    if (!(await verified(request, body, env.DISCORD_PUBLIC_KEY))) return new Response('Bad signature', { status: 401 });
    const interaction = JSON.parse(body);
    try {
      return json(await route(interaction, env, ctx));
    } catch (err) {
      console.error(err);
      return json(message('Something went wrong: ' + errorText(err), true));
    }
  },
};

// ------------------------------------------------------------------ routing

async function route(i, env, ctx) {
  if (i.type === 1) return { type: 1 };                                      // Discord's PING when you save the URL
  if (i.type === 4) {   // autocomplete: show a problem as the only choice, so it's visible in Discord
    try { return { type: 8, data: { choices: focused(i) === 'rsn' ? await playerChoices(i, env) : await bountyChoices(i, env) } }; }
    catch (err) { return { type: 8, data: { choices: [{ name: clip('\u26A0\uFE0F ' + errorText(err), 100), value: 'error' }] } }; }
  }
  if (i.type === 2 && i.data.name === 'submit') return submit(i, env, ctx);
  if (i.type === 2 && i.data.name === 'link') return link(i, env, ctx);
  if (i.type === 3) return button(i, env, ctx);
  if (i.type === 5) return rejectReason(i, env, ctx);
  return message('That command isn\'t supported.', true);
}

// ------------------------------------------------------------------ /submit

async function bountyChoices(i, env) {
  const { bounties } = await readEvent(env);
  return choices(bounties.map(b => [b.task, b.task + ' \u00B7 ' + b.label]), optionValue(i, 'bounty') ?? optionValue(i, 'tile'));
}

async function playerChoices(i, env) {
  if (!isCoxmas(env)) return [];
  const { players } = await readProgress(env);
  return choices(players.map(p => [p, p]), optionValue(i, 'rsn'));
}

// The first 25 items containing what's been typed, those starting with it first. Items are [value, label].
function choices(items, typed) {
  typed = norm(typed);
  return items
    .filter(([value]) => !typed || norm(value).includes(typed))
    .sort((a, b) => Number(!norm(a[0]).startsWith(typed)) - Number(!norm(b[0]).startsWith(typed)))
    .slice(0, 25)
    .map(([value, label]) => ({ name: clip(label, 100), value: clip(value, 100) }));
}

function submit(i, env, ctx) {
  // The sheet and Discord's file uploads can take longer than the 3 seconds Discord allows,
  // so reply "thinking..." privately now and finish in the background.
  ctx.waitUntil(finishSubmit(i, env).catch(err => editReply(i, env, '\u26A0\uFE0F ' + errorText(err))));
  return { type: 5, data: { flags: EPHEMERAL } };
}

async function finishSubmit(i, env) {
  if (!i.member) return editReply(i, env, 'Use /submit in the event server, not in a DM.');
  const user = i.member.user;
  const cox = isCoxmas(env);
  const asked = optionValue(i, 'bounty') ?? optionValue(i, 'tile');
  const note = String(optionValue(i, 'note') || '').trim();
  const shot = i.data.resolved?.attachments?.[optionValue(i, 'screenshot')];
  if (!shot) return editReply(i, env, 'Attach a screenshot of the drop.');
  if (!IMAGE_TYPES.test(shot.content_type || '')) return editReply(i, env, 'The screenshot has to be an image (PNG, JPG, GIF or WebP).');

  const { bounties, teams } = await readEvent(env, true);
  const bounty = bounties.find(b => norm(b.task) === norm(asked));
  if (!bounty) return editReply(i, env, cox ? `"${asked}" isn't a Coxmas tile. Pick a tile from the list as you type.`
    : `"${asked}" isn't on the Bounty Board. Pick a bounty from the list as you type.`);
  const id = i.id;
  const player = displayName(i.member);
  const request = { action: 'submit', id, player, playerId: user.id, bounty: bounty.task, note };
  if (cox) {
    // The sheet finds the player's RSN from /link, or from these names if one of them is their RSN.
    request.names = [i.member.nick, user.global_name, user.username].filter(Boolean);
  } else {
    const roleNames = await memberRoleNames(i, env);
    const mine = teams.filter(t => roleNames.some(r => norm(r) === norm(t)));
    if (mine.length === 0) return editReply(i, env, 'You don\'t have a team role yet. Ask a host to give you your team\'s role.');
    if (mine.length > 1) return editReply(i, env, 'You have more than one team role (' + mine.join(', ') + '). Ask a host to fix your roles.');
    request.team = mine[0];
  }
  const checked = await sheet(env, request);
  if (!checked.ok) return editReply(i, env, '\u26A0\uFE0F ' + checked.error);

  const image = await download(shot);
  const receipt = await discord(env, 'POST', `/channels/${i.channel_id}/messages`, {
    content: `\u{1F4E5} <@${user.id}> submitted **${checked.bounty}** for **${checked.team}**. Waiting for a host to check it.`,
    allowed_mentions: NO_PINGS,
  }, image);
  const review = await discord(env, 'POST', `/channels/${env.REVIEW_CHANNEL_ID}/messages`, {
    embeds: [reviewEmbed({ ...checked, player, playerId: user.id, note, receiptUrl: messageUrl(i.guild_id, i.channel_id, receipt.id) }, cox)],
    components: [reviewButtons(`${id}:${i.channel_id}:${receipt.id}`)],
    allowed_mentions: NO_PINGS,
  }, image);
  await sheet(env, { action: 'links', id, review: messageUrl(i.guild_id, env.REVIEW_CHANNEL_ID, review.id), receipt: messageUrl(i.guild_id, i.channel_id, receipt.id) }).catch(() => {});
  return editReply(i, env, cox
    ? `\u2705 Sent **${checked.bounty}** for review as **${checked.team}**. You have ${progress(checked)} so far. You'll see the result on your receipt.`
    : `\u2705 Sent **${checked.bounty}** for review. Your team has ${claims(checked)} so far. You'll see the result on your receipt.`);
}

function reviewEmbed(s, cox) {
  const fields = cox ? [
    { name: 'RSN', value: s.team, inline: true },
    { name: 'Discord', value: `<@${s.playerId}> (${s.player})`, inline: true },
    { name: 'Progress', value: progress(s), inline: true },
  ] : [
    { name: 'Team', value: s.team, inline: true },
    { name: 'Player', value: `<@${s.playerId}> (${s.player})`, inline: true },
    { name: 'Pays', value: `${s.reward} ${s.rewardLabel.toLowerCase()}`, inline: true },
    { name: 'Team claims', value: claims(s), inline: true },
  ];
  if (s.note) fields.push({ name: 'Note', value: clip(s.note, 1000) });
  fields.push({ name: 'Receipt', value: s.receiptUrl });
  const footer = cox ? 'Check the screenshot shows the drop and that it meets the tile\'s rule.' : 'Check the drop and the Wise Old Man passphrase in the screenshot.';
  return { title: s.bounty, color: COLOURS.pending, fields, footer: { text: footer } };
}

// ------------------------------------------------------------------ /link (Coxmas)

function link(i, env, ctx) {
  if (!isCoxmas(env)) return message('You don\'t need /link in this event: your team role is used.', true);
  ctx.waitUntil(finishLink(i, env).catch(err => editReply(i, env, '\u26A0\uFE0F ' + errorText(err))));
  return { type: 5, data: { flags: EPHEMERAL } };
}

async function finishLink(i, env) {
  if (!i.member) return editReply(i, env, 'Use /link in the event server, not in a DM.');
  const rsn = String(optionValue(i, 'rsn') || '').trim();
  const done = await sheet(env, { action: 'link', playerId: i.member.user.id, player: displayName(i.member), rsn });
  if (!done.ok) return editReply(i, env, '\u26A0\uFE0F ' + done.error);
  return editReply(i, env, `\u2705 You're linked to **${done.team}**. Your /submit drops now count on ${done.team}'s board.`);
}

function reviewButtons(ref) {
  return { type: 1, components: [
    { type: 2, style: 3, label: 'Approve', custom_id: 'approve:' + ref },
    { type: 2, style: 4, label: 'Reject', custom_id: 'reject:' + ref },
  ] };
}

// ------------------------------------------------------------------ Approve and Reject

function button(i, env, ctx) {
  const [action, id, channel, receipt] = String(i.data.custom_id).split(':');
  if (!isHost(i.member, env)) return message('Only hosts can approve or reject submissions.', true);
  if (action === 'approve') {
    ctx.waitUntil(finishApprove(i, env, id, channel, receipt).catch(err => followUp(i, env, '\u26A0\uFE0F ' + errorText(err))));
    return { type: 6 };   // "working on it": the review message is edited when the sheet answers
  }
  if (action === 'reject') {
    return { type: 9, data: {
      custom_id: `rejectreason:${id}:${channel}:${receipt}`,
      title: 'Reject this submission',
      components: [{ type: 1, components: [{ type: 4, custom_id: 'reason', label: 'Reason (the player sees this)', style: 2,
        min_length: 3, max_length: 300, required: true, placeholder: 'For example: the passphrase isn\'t visible in the screenshot.' }] }],
    } };
  }
  return message('Unknown button.', true);
}

async function finishApprove(i, env, id, channel, receipt) {
  const reviewer = displayName(i.member);
  const done = await sheet(env, { action: 'approve', id, reviewer });
  if (!done.ok) return followUp(i, env, '\u26A0\uFE0F ' + done.error);
  if (isCoxmas(env)) {
    const finished = done.count >= done.limit ? ' Tile complete!' : '';
    await editReview(i, env, 'approved', `\u2705 Approved by ${reviewer} \u00B7 ${done.team} now has ${progress(done)}`);
    await editReceipt(env, channel, receipt,
      `\u2705 <@${done.playerId}>'s **${done.bounty}** for **${done.team}** was approved: now ${progress(done)}.${finished}`);
    await celebrate(i, env, channel, receipt);
    return;
  }
  await editReview(i, env, 'approved', `\u2705 Approved by ${reviewer} \u00B7 team now has ${claims(done)}`);
  await editReceipt(env, channel, receipt,
    `\u2705 <@${done.playerId}>'s **${done.bounty}** for **${done.team}** was approved: +${done.reward} ${done.rewardLabel.toLowerCase()}.`);
  await celebrate(i, env, channel, receipt);
}

function rejectReason(i, env, ctx) {
  const [, id, channel, receipt] = String(i.data.custom_id).split(':');
  if (!isHost(i.member, env)) return message('Only hosts can approve or reject submissions.', true);
  const reason = i.data.components[0].components[0].value.trim();
  ctx.waitUntil(finishReject(i, env, id, channel, receipt, reason).catch(err => followUp(i, env, '\u26A0\uFE0F ' + errorText(err))));
  return { type: 6 };
}

async function finishReject(i, env, id, channel, receipt, reason) {
  const reviewer = displayName(i.member);
  const done = await sheet(env, { action: 'reject', id, reviewer, reason });
  if (!done.ok) return followUp(i, env, '\u26A0\uFE0F ' + done.error);
  await editReview(i, env, 'rejected', `\u274C Rejected by ${reviewer}: ${reason}`);
  await editReceipt(env, channel, receipt,
    `\u274C <@${done.playerId}>'s **${done.bounty}** for **${done.team}** wasn't approved: ${reason}\nFix it and /submit again.`);
}

async function editReview(i, env, status, line) {
  const embed = { ...(i.message.embeds?.[0] || {}), color: COLOURS[status] };
  embed.fields = [...(embed.fields || []), { name: status === 'approved' ? 'Approved' : 'Rejected', value: clip(line, 1000) }];
  delete embed.footer;
  await discord(env, 'PATCH', `/webhooks/${env.DISCORD_APPLICATION_ID}/${i.token}/messages/@original`, { embeds: [embed], components: [] });
}

async function editReceipt(env, channel, receipt, content) {
  if (!channel || !receipt) return;
  await discord(env, 'PATCH', `/channels/${channel}/messages/${receipt}`, { content, allowed_mentions: NO_PINGS });
}

// Reacts to an approved receipt. The approval is already saved by now, so a failure here only tells the host.
async function celebrate(i, env, channel, receipt) {
  if (!channel || !receipt) return;
  try {
    for (const emoji of APPROVED_REACTIONS) {
      await discord(env, 'PUT', `/channels/${channel}/messages/${receipt}/reactions/${encodeURIComponent(emoji)}/@me`);
    }
  } catch (err) {
    await followUp(i, env, '\u26A0\uFE0F The submission was approved, but I couldn\'t react to the receipt. Check that I have Add Reactions and Read Message History in that channel. ' + errorText(err));
  }
}

function isHost(member, env) {
  if (!member) return false;
  const perms = BigInt(member.permissions || '0');
  return member.roles.includes(env.HOST_ROLE_ID) || (perms & 0x8n) !== 0n || (perms & 0x20n) !== 0n;   // Administrator, Manage Server
}

// ------------------------------------------------------------------ the event sheet

const cache = {};

// The Bounties tab, as published: Task in column A, the reward (Rolls or Shots) in D, the Limit in E,
// and one column per team from G onward, headed by the team's name.
async function readBounties(env, fresh = false) {
  if (!env.BOUNTIES_CSV) throw new Error('BOUNTIES_CSV isn\'t set in the Worker\'s settings.');
  if (!fresh && cache.bounties && Date.now() - cache.bounties.at < CACHE_SECONDS * 1000) return cache.bounties;
  const response = await fetch(csvLink(env.BOUNTIES_CSV, 'BOUNTIES_CSV'));
  if (!response.ok) throw new Error('The Bounties tab couldn\'t be read (' + response.status + '). Check BOUNTIES_CSV.');
  const text = await response.text();
  if (/^\s*</.test(text)) throw new Error('BOUNTIES_CSV gives a web page, not CSV. Use File > Share > Publish to web, pick the Bounties tab and Comma-separated values (.csv).');
  const rows = csvRows(text);
  const head = rows[0] || [];
  if (norm(head[0]) !== 'task') throw new Error('BOUNTIES_CSV isn\'t the Bounties tab: its first column should be headed Task. In Publish to web, pick the Bounties tab, not Entire document.');
  const read = {
    at: Date.now(),
    teams: head.slice(6).map(s => s.trim()).filter(Boolean),
    bounties: rows.slice(1).filter(r => (r[0] || '').trim()).map(r => {
      const reward = Number(r[3]) || 0, rewardLabel = (head[3] || 'Rolls').trim();
      return { task: r[0].trim(), reward, rewardLabel, limit: Number(r[4]) || 0, label: reward + ' ' + rewardLabel.toLowerCase() };
    }),
  };
  cache.bounties = read;
  return read;
}

const readEvent = (env, fresh) => (isCoxmas(env) ? readProgress(env, fresh) : readBounties(env, fresh));

// Coxmas: the Tile Progress table, as published. Player names sit under a cell saying Tile Progress, and
// each tile has a column headed by its name holding counts like 0/3. Tile columns are the ones whose first
// player has a count in them, so other columns (Wish list, sign-ups) are left alone.
async function readProgress(env, fresh = false) {
  if (!env.PROGRESS_CSV) throw new Error('PROGRESS_CSV isn\'t set in the Worker\'s settings.');
  if (!fresh && cache.progress && Date.now() - cache.progress.at < CACHE_SECONDS * 1000) return cache.progress;
  const response = await fetch(csvLink(env.PROGRESS_CSV, 'PROGRESS_CSV'));
  if (!response.ok) throw new Error('The Tile Progress tab couldn\'t be read (' + response.status + '). Check PROGRESS_CSV.');
  const text = await response.text();
  if (/^\s*</.test(text)) throw new Error('PROGRESS_CSV gives a web page, not CSV. Use the Publish to web link for the Tile Progress tab.');
  const rows = csvRows(text);
  const key = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const h = rows.findIndex(r => r.some(c => key(c) === 'tileprogress'));
  if (h < 0) throw new Error('PROGRESS_CSV isn\'t the Tile Progress tab: no cell in it says Tile Progress.');
  const head = rows[h], nameCol = head.findIndex(c => key(c) === 'tileprogress');
  const first = rows.slice(h + 1).find(r => (r[nameCol] || '').trim());
  const tileCols = head.map((_, c) => c).filter(c => c !== nameCol && (head[c] || '').trim() && first && FRACTION.test((first[c] || '').trim()));
  if (!tileCols.length) throw new Error('The Tile Progress tab has no tile counts like 0/3 under the tile names.');
  const players = [];
  for (const r of rows.slice(h + 1)) {
    const name = (r[nameCol] || '').trim();
    if (!name || key(name) === 'total') break;
    if (FRACTION.test((r[tileCols[0]] || '').trim())) players.push(name);
  }
  const read = {
    at: Date.now(), teams: [], players,
    bounties: tileCols.map(c => {
      const goal = Number(FRACTION.exec(first[c].trim())[2]);
      return { task: head[c].trim(), limit: goal, label: goal === 1 ? '1 drop' : goal + ' drops' };
    }),
  };
  cache.progress = read;
  return read;
}

async function sheet(env, body) {
  if (!env.SHEET_URL) throw new Error('SHEET_URL isn\'t set in the Worker\'s settings.');
  const response = await fetch(env.SHEET_URL, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ bot: true, secret: env.SHEET_SECRET, mode: isCoxmas(env) ? 'coxmas' : 'teams', ...body }),
  });
  const text = await response.text();
  try { return JSON.parse(text); } catch { throw new Error('The sheet script didn\'t answer properly. Check SHEET_URL and that it is deployed.'); }
}

// ------------------------------------------------------------------ Discord

async function memberRoleNames(i, env) {
  if (!cache.roles || Date.now() - cache.roles.at > CACHE_SECONDS * 1000) {
    const roles = await discord(env, 'GET', `/guilds/${i.guild_id}/roles`);
    cache.roles = { at: Date.now(), names: new Map(roles.map(r => [r.id, r.name])) };
  }
  return i.member.roles.map(id => cache.roles.names.get(id)).filter(Boolean);
}

async function download(attachment) {
  const response = await fetch(attachment.url);
  if (!response.ok) throw new Error('The screenshot couldn\'t be downloaded from Discord. Try again.');
  return { name: attachment.filename || 'screenshot.png', type: attachment.content_type, data: await response.arrayBuffer() };
}

// Calls Discord's API as the bot. With a file, the message is sent as multipart form data.
async function discord(env, method, path, payload, file) {
  // Discord refuses requests (error 40333) unless the User-Agent starts with "DiscordBot".
  const headers = { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN, 'User-Agent': 'DiscordBot (LoanSharks-Submissions, 1.0)' };
  let body;
  if (file) {
    body = new FormData();
    body.append('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: file.name }] }));
    body.append('files[0]', new Blob([file.data], { type: file.type }), file.name);
  } else if (payload) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  // Webhook edits (the interaction's own messages) use the interaction token, not the bot token.
  if (path.startsWith('/webhooks/')) delete headers.Authorization;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(API + path, { method, headers, body });
    if (response.status === 429) {   // rate limited: wait as long as Discord asks, then retry
      const wait = Number((await response.json().catch(() => ({}))).retry_after || 1);
      await new Promise(r => setTimeout(r, Math.min(wait, 5) * 1000));
      continue;
    }
    if (!response.ok) throw new Error(`Discord said ${response.status} to ${method} ${path.split('/').slice(0, 3).join('/')}: ${(await response.text()).slice(0, 200)}`);
    return response.status === 204 ? null : response.json();
  }
  throw new Error('Discord is rate limiting the bot. Try again in a minute.');
}

function editReply(i, env, content) {
  return discord(env, 'PATCH', `/webhooks/${env.DISCORD_APPLICATION_ID}/${i.token}/messages/@original`, { content, allowed_mentions: NO_PINGS });
}

function followUp(i, env, content) {
  return discord(env, 'POST', `/webhooks/${env.DISCORD_APPLICATION_ID}/${i.token}`, { content, flags: EPHEMERAL, allowed_mentions: NO_PINGS });
}

// Discord signs every request; anything that fails the check is refused.
async function verified(request, body, publicKey) {
  const signature = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  if (!signature || !timestamp || !publicKey) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hex(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hex(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ /check

// A settings check for the host, opened in a browser. It never shows the secrets themselves.
async function selfCheck(env) {
  const cox = isCoxmas(env);
  const lines = ['LoanSharks Submissions bot: settings check', ''];
  if (env.EVENT_MODE && !cox) lines.push('FIX   EVENT_MODE should be empty for team events, or coxmas for Coxmas.');
  lines.push('Event: ' + (cox ? 'Coxmas (solo tiles, /link and /submit)' : 'team bounties (/submit)'), '');
  const need = ['DISCORD_APPLICATION_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_BOT_TOKEN', 'REVIEW_CHANNEL_ID', 'HOST_ROLE_ID', cox ? 'PROGRESS_CSV' : 'BOUNTIES_CSV', 'SHEET_URL', 'SHEET_SECRET'];
  for (const name of need) lines.push((env[name] ? 'OK    ' : 'FIX   ') + name + (env[name] ? ' is set' : ' is MISSING'));
  lines.push('');
  if (env.DISCORD_PUBLIC_KEY && !/^[0-9a-f]{64}$/i.test(env.DISCORD_PUBLIC_KEY.trim())) lines.push('FIX   DISCORD_PUBLIC_KEY should be 64 letters and numbers: copy it again from General Information.');
  if (cox && env.PROGRESS_CSV) {
    try {
      const { bounties, players } = await readProgress(env, true);
      lines.push(`OK    Tile Progress tab: ${bounties.length} tiles (${bounties.map(b => b.task).join(', ')}), ${players.length} players`);
    } catch (err) { lines.push('FIX   ' + errorText(err)); }
  }
  if (!cox && env.BOUNTIES_CSV) {
    try {
      const { bounties, teams } = await readBounties(env, true);
      lines.push(bounties.length ? `OK    Bounties tab: ${bounties.length} bounties, teams: ${teams.join(', ') || 'none named yet'}` : 'FIX   Bounties tab read, but it has no bounties. Is BOUNTIES_CSV the Bounties tab, published as CSV?');
    } catch (err) { lines.push('FIX   ' + errorText(err)); }
  }
  if (env.DISCORD_BOT_TOKEN) {
    try {
      const me = await discord(env, 'GET', '/users/@me');
      lines.push('OK    Bot token works: signed in as ' + me.username);
    } catch (err) { lines.push('FIX   Bot token: ' + errorText(err)); }
  }
  if (env.SHEET_URL) {
    try {
      const answer = await sheet(env, { action: 'ping' });
      const outdated = answer.error === 'Unknown bot action.' || (cox && !(answer.modes || []).includes('coxmas'));
      lines.push(outdated ? 'FIX   Sheet script answers and the secrets match, but its bot.gs is out of date: paste in the latest and deploy a new version.'
        : answer.ok ? 'OK    Sheet script answers and the secrets match' + (cox ? `, and it sees ${answer.players} players on Tile Progress` : '')
        : 'FIX   Sheet script: ' + answer.error);
    } catch (err) { lines.push('FIX   ' + errorText(err)); }
  }
  lines.push('', 'Then in the Discord Developer Portal, General Information: Interactions Endpoint URL must be this Worker\'s address, saved.');
  return lines.join('\n');
}

// ------------------------------------------------------------------ small helpers

// Turns a "Publish to web" link into its CSV form, so a pubhtml link pasted by mistake still works.
function csvLink(link, setting) {
  const url = new URL(String(link).trim());
  if (url.pathname.includes('/edit')) throw new Error(setting + ' is the sheet\'s editing link. Use its Publish to web link instead.');
  // The websites' own links end in /pubhtml or /pubhtml/sheet; the CSV link ends in /pub.
  if (/\/pubhtml(\/sheet)?$/.test(url.pathname)) url.pathname = url.pathname.replace(/\/pubhtml(\/sheet)?$/, '/pub');
  if (url.pathname.endsWith('/pub')) { url.searchParams.set('single', 'true'); url.searchParams.set('output', 'csv'); url.searchParams.delete('headers'); }
  url.searchParams.set('t', String(Date.now()));
  return url.toString();
}

function optionValue(i, name) {
  const find = options => {
    for (const o of options || []) {
      if (o.name === name) return o.value;
      const inner = find(o.options);
      if (inner !== undefined) return inner;
    }
  };
  return find(i.data?.options);
}

// The name of the option being typed in, for autocomplete.
function focused(i) {
  const find = options => {
    for (const o of options || []) {
      if (o.focused) return o.name;
      const inner = find(o.options);
      if (inner) return inner;
    }
  };
  return find(i.data?.options);
}

const message = (content, ephemeral) => ({ type: 4, data: { content, flags: ephemeral ? EPHEMERAL : 0, allowed_mentions: NO_PINGS } });
const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const norm = s => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '\u2026' : s);
const displayName = member => member.nick || member.user.global_name || member.user.username;
const messageUrl = (guild, channel, id) => `https://discord.com/channels/${guild}/${channel}/${id}`;
const progress = s => `${s.count} of ${s.limit}`;
const isCoxmas = env => norm(env.EVENT_MODE) === 'coxmas';
const FRACTION = /^(\d+)\s*\/\s*(\d+)$/;
const claims = s => s.limit ? `${s.count} of ${s.limit} claims` : `${s.count} ${s.count === 1 ? 'claim' : 'claims'}`;
const errorText = err => String((err && err.message) || err);
const hex = s => new Uint8Array(String(s).trim().match(/.{2}/g).map(b => parseInt(b, 16)));

function csvRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (quoted) {
      if (c === '"' && text[k + 1] === '"') { field += '"'; k++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}
