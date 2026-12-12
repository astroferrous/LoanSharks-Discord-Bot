/**
 * LoanSharks Submissions bot: a Discord bot for bounty submissions.
 *
 * Players type /submit, pick the bounty from a list read live from the event sheet, and attach a screenshot.
 * The bot works out their team from their Discord team role, checks the bounty with the sheet, posts a receipt
 * in the channel they submitted from, and sends the screenshot to a private review channel with Approve and
 * Reject buttons. Approve adds 1 to the team's claim count on the sheet's Bounties tab, so the website updates
 * by itself; Reject asks the host for a reason. Either way, the player's receipt is updated.
 *
 * This file runs as a Cloudflare Worker. Paste it into the Worker's editor (see README.md) and set:
 *   Variables:  DISCORD_APPLICATION_ID   the bot's Application ID
 *               DISCORD_PUBLIC_KEY       the bot's Public Key
 *               REVIEW_CHANNEL_ID        the private channel where hosts approve and reject
 *               HOST_ROLE_ID             the role that may approve and reject (server admins always can)
 *               BOUNTIES_CSV             the published link of the event sheet's Bounties tab, as CSV
 *               SHEET_URL                the event sheet script's Web app URL (it ends in /exec)
 *   Secrets:    DISCORD_BOT_TOKEN        the bot's token
 *               SHEET_SECRET             a long random phrase, also saved in the sheet script as BOT_SECRET
 */

const API = 'https://discord.com/api/v10';
const EPHEMERAL = 64;
const NO_PINGS = { parse: [] };
const COLOURS = { pending: 0xe9c046, approved: 0x4fb35a, rejected: 0xd9463e };
const CACHE_SECONDS = 60;
const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/i;

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'GET') return new Response('LoanSharks Submissions bot is running.');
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
  if (i.type === 4) return { type: 8, data: { choices: await bountyChoices(i, env) } };   // autocomplete
  if (i.type === 2 && i.data.name === 'submit') return submit(i, env, ctx);
  if (i.type === 3) return button(i, env, ctx);
  if (i.type === 5) return rejectReason(i, env, ctx);
  return message('That command isn\'t supported.', true);
}

// ------------------------------------------------------------------ /submit

async function bountyChoices(i, env) {
  const typed = norm(optionValue(i, 'bounty'));
  const { bounties } = await readBounties(env);
  return bounties
    .filter(b => !typed || norm(b.task).includes(typed))
    .sort((a, b) => Number(!norm(a.task).startsWith(typed)) - Number(!norm(b.task).startsWith(typed)))
    .slice(0, 25)
    .map(b => ({ name: clip(b.task + ' · ' + b.reward + ' ' + b.rewardLabel.toLowerCase(), 100), value: clip(b.task, 100) }));
}

function submit(i, env, ctx) {
  // The sheet and Discord's file uploads can take longer than the 3 seconds Discord allows,
  // so reply "thinking…" privately now and finish in the background.
  ctx.waitUntil(finishSubmit(i, env).catch(err => editReply(i, env, '⚠️ ' + errorText(err))));
  return { type: 5, data: { flags: EPHEMERAL } };
}

async function finishSubmit(i, env) {
  if (!i.member) return editReply(i, env, 'Use /submit in the event server, not in a DM.');
  const user = i.member.user;
  const asked = optionValue(i, 'bounty');
  const note = String(optionValue(i, 'note') || '').trim();
  const shot = i.data.resolved?.attachments?.[optionValue(i, 'screenshot')];
  if (!shot) return editReply(i, env, 'Attach a screenshot of the drop.');
  if (!IMAGE_TYPES.test(shot.content_type || '')) return editReply(i, env, 'The screenshot has to be an image (PNG, JPG, GIF or WebP).');

  const { bounties, teams } = await readBounties(env, true);
  const bounty = bounties.find(b => norm(b.task) === norm(asked));
  if (!bounty) return editReply(i, env, `"${asked}" isn't on the Bounty Board. Pick a bounty from the list as you type.`);
  const roleNames = await memberRoleNames(i, env);
  const mine = teams.filter(t => roleNames.some(r => norm(r) === norm(t)));
  if (mine.length === 0) return editReply(i, env, 'You don\'t have a team role yet. Ask a host to give you your team\'s role.');
  if (mine.length > 1) return editReply(i, env, 'You have more than one team role (' + mine.join(', ') + '). Ask a host to fix your roles.');
  const team = mine[0];

  const id = i.id;
  const player = displayName(i.member);
  const checked = await sheet(env, { action: 'submit', id, player, playerId: user.id, team, bounty: bounty.task, note });
  if (!checked.ok) return editReply(i, env, '⚠️ ' + checked.error);

  const image = await download(shot);
  const receipt = await discord(env, 'POST', `/channels/${i.channel_id}/messages`, {
    content: `📥 <@${user.id}> submitted **${checked.bounty}** for **${checked.team}**. Waiting for a host to check it.`,
    allowed_mentions: NO_PINGS,
  }, image);
  const review = await discord(env, 'POST', `/channels/${env.REVIEW_CHANNEL_ID}/messages`, {
    embeds: [reviewEmbed({ ...checked, player, playerId: user.id, note, receiptUrl: messageUrl(i.guild_id, i.channel_id, receipt.id) })],
    components: [reviewButtons(`${id}:${i.channel_id}:${receipt.id}`)],
    allowed_mentions: NO_PINGS,
  }, image);
  await sheet(env, { action: 'links', id, review: messageUrl(i.guild_id, env.REVIEW_CHANNEL_ID, review.id), receipt: messageUrl(i.guild_id, i.channel_id, receipt.id) }).catch(() => {});
  return editReply(i, env, `✅ Sent **${checked.bounty}** for review. Your team has ${claims(checked)} so far. You'll see the result on your receipt.`);
}

function reviewEmbed(s) {
  const fields = [
    { name: 'Team', value: s.team, inline: true },
    { name: 'Player', value: `<@${s.playerId}> (${s.player})`, inline: true },
    { name: 'Pays', value: `${s.reward} ${s.rewardLabel.toLowerCase()}`, inline: true },
    { name: 'Team claims', value: claims(s), inline: true },
  ];
  if (s.note) fields.push({ name: 'Note', value: clip(s.note, 1000) });
  fields.push({ name: 'Receipt', value: s.receiptUrl });
  return { title: s.bounty, color: COLOURS.pending, fields, footer: { text: 'Check the drop and the Wise Old Man passphrase in the screenshot.' } };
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
    ctx.waitUntil(finishApprove(i, env, id, channel, receipt).catch(err => followUp(i, env, '⚠️ ' + errorText(err))));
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
  if (!done.ok) return followUp(i, env, '⚠️ ' + done.error);
  await editReview(i, env, 'approved', `✅ Approved by ${reviewer} · team now has ${claims(done)}`);
  await editReceipt(env, channel, receipt,
    `✅ <@${done.playerId}>'s **${done.bounty}** for **${done.team}** was approved: +${done.reward} ${done.rewardLabel.toLowerCase()}.`);
}

function rejectReason(i, env, ctx) {
  const [, id, channel, receipt] = String(i.data.custom_id).split(':');
  if (!isHost(i.member, env)) return message('Only hosts can approve or reject submissions.', true);
  const reason = i.data.components[0].components[0].value.trim();
  ctx.waitUntil(finishReject(i, env, id, channel, receipt, reason).catch(err => followUp(i, env, '⚠️ ' + errorText(err))));
  return { type: 6 };
}

async function finishReject(i, env, id, channel, receipt, reason) {
  const reviewer = displayName(i.member);
  const done = await sheet(env, { action: 'reject', id, reviewer, reason });
  if (!done.ok) return followUp(i, env, '⚠️ ' + done.error);
  await editReview(i, env, 'rejected', `❌ Rejected by ${reviewer}: ${reason}`);
  await editReceipt(env, channel, receipt,
    `❌ <@${done.playerId}>'s **${done.bounty}** for **${done.team}** wasn't approved: ${reason}\nFix it and /submit again.`);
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
  if (!fresh && cache.bounties && Date.now() - cache.bounties.at < CACHE_SECONDS * 1000) return cache.bounties;
  const response = await fetch(env.BOUNTIES_CSV + (env.BOUNTIES_CSV.includes('?') ? '&' : '?') + 't=' + Date.now());
  if (!response.ok) throw new Error('The Bounties tab couldn\'t be read (' + response.status + '). Check BOUNTIES_CSV.');
  const rows = csvRows(await response.text());
  const head = rows[0] || [];
  const read = {
    at: Date.now(),
    teams: head.slice(6).map(s => s.trim()).filter(Boolean),
    bounties: rows.slice(1).filter(r => (r[0] || '').trim()).map(r => ({
      task: r[0].trim(), reward: Number(r[3]) || 0, rewardLabel: (head[3] || 'Rolls').trim(), limit: Number(r[4]) || 0,
    })),
  };
  cache.bounties = read;
  return read;
}

async function sheet(env, body) {
  const response = await fetch(env.SHEET_URL, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ bot: true, secret: env.SHEET_SECRET, ...body }),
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
  const headers = { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN };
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

// ------------------------------------------------------------------ small helpers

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

const message = (content, ephemeral) => ({ type: 4, data: { content, flags: ephemeral ? EPHEMERAL : 0, allowed_mentions: NO_PINGS } });
const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const norm = s => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const displayName = member => member.nick || member.user.global_name || member.user.username;
const messageUrl = (guild, channel, id) => `https://discord.com/channels/${guild}/${channel}/${id}`;
const claims = s => s.limit ? `${s.count} of ${s.limit} claims` : `${s.count} ${s.count === 1 ? 'claim' : 'claims'}`;
const errorText = err => String((err && err.message) || err);
const hex = s => new Uint8Array(String(s).match(/.{2}/g).map(b => parseInt(b, 16)));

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
