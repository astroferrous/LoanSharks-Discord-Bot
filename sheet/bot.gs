/**
 * LoanSharks Submissions bot: the event sheet's side.
 *
 * Team events (Pirate Hunt, Landlords): add this as a second file in the event sheet's Apps Script project
 * (next to the site's own script), then add one line at the top of that script's handle(request) function:
 *
 *     if (request.bot) return botRequest(SpreadsheetApp.getActive(), request);
 *
 * Coxmas: the Coxmas sheet has no script of its own, so add this file and coxmas-endpoint.gs to a new
 * Apps Script project made from the sheet (Extensions > Apps Script). See README.md.
 *
 * In Project Settings > Script properties, add BOT_SECRET with the same phrase as the Worker's SHEET_SECRET.
 * Deploy a new version of the web app afterwards (Deploy > Manage deployments > Edit > Version: New version).
 *
 * It keeps every submission on a private Submissions tab (made the first time it's needed; never publish it).
 *
 * Team events: approving adds 1 to the team's column for that bounty on the Bounties tab, exactly as a host
 * would by hand. The Bounties tab needs: Task in column A, the reward (Rolls, Shots...) in D, the Limit in E,
 * and one column per team from G onward headed by the team's name.
 *
 * Coxmas: approving adds 1 to the player's count for that tile on the Tile Progress table (0/3 becomes 1/3).
 * The table is found on whichever tab has a cell saying Tile Progress: player names under it, and one column
 * per tile headed by the tile's name, holding counts like 0/3. Players are matched to their RSN with /link,
 * kept on a private Discord links tab, or by their Discord name if it is their RSN.
 */

const BOT_TABS = { bounties: 'Bounties', submissions: 'Submissions', links: 'Discord links' };
const BOT_MODES = ['teams', 'coxmas'];
const BOT_COLUMNS = ['ID', 'Submitted', 'Player', 'Discord ID', 'Team', 'Bounty', 'Note', 'Status',
  'Reviewer', 'Reviewed', 'Reason', 'Review message', 'Receipt'];
// Coxmas uses the same columns, with headings that suit a solo event.
const COX_HEADINGS = ['ID', 'Submitted', 'Discord name', 'Discord ID', 'RSN', 'Tile', 'Note', 'Status',
  'Reviewer', 'Reviewed', 'Reason', 'Review message', 'Receipt'];
const LINK_HEADINGS = ['Discord ID', 'Discord name', 'RSN', 'Linked'];
const COL = Object.fromEntries(BOT_COLUMNS.map((name, k) => [name, k + 1]));
const FRACTION = /^(\d+)\s*\/\s*(\d+)$/;

function botRequest(book, request) {
  const secret = PropertiesService.getScriptProperties().getProperty('BOT_SECRET');
  if (!secret || String(request.secret) !== secret) {
    Utilities.sleep(1500);
    return { ok: false, error: 'The bot isn\'t allowed to use this sheet. Check BOT_SECRET and SHEET_SECRET match.' };
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: 'The sheet is busy. Try again in a moment.' };
  try {
    const cox = request.mode === 'coxmas';
    if (request.action === 'ping') return cox ? coxPing(book) : { ok: true, modes: BOT_MODES };
    if (request.action === 'submit') return cox ? coxSubmit(book, request) : botSubmit(book, request);
    if (request.action === 'link') return cox ? coxLink(book, request) : { ok: false, error: '/link is only used in Coxmas.' };
    if (request.action === 'links') return botLinks(book, request);
    if (request.action === 'approve') return botReview(book, request, 'Approved');
    if (request.action === 'reject') return botReview(book, request, 'Rejected');
    return { ok: false, error: 'Unknown bot action.' };
  } finally {
    lock.releaseLock();
  }
}

// ------------------------------------------------------------------ team events

// Checks the bounty and team, then records the submission as Pending.
function botSubmit(book, request) {
  const found = botFind(book, request.bounty, request.team);
  if (found.error) return { ok: false, error: found.error };
  if (found.limit && found.count >= found.limit) {
    return { ok: false, error: found.team + ' has already claimed ' + found.bounty + ' ' + found.count + ' of ' + found.limit + ' times.' };
  }
  const recorded = botRecord(book, request, found);
  if (recorded) return recorded;
  return botAnswer(found, { playerId: String(request.playerId) });
}

// Finds the bounty's row and the team's column on the Bounties tab, matching names however they're typed.
function botFind(book, bounty, team) {
  const tab = book.getSheetByName(BOT_TABS.bounties);
  if (!tab) return { error: 'The sheet has no Bounties tab.' };
  const lastRow = tab.getLastRow(), lastCol = tab.getLastColumn();
  if (lastRow < 2 || lastCol < 7) return { error: 'The Bounties tab is empty.' };
  const grid = tab.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  const r = grid.findIndex((row, k) => k > 0 && row[0] && botSame(row[0], bounty));
  if (r < 0) return { error: '"' + bounty + '" isn\'t on the Bounties tab.' };
  const c = grid[0].findIndex((name, k) => k >= 6 && name && botSame(name, team));
  if (c < 0) return { error: 'No team called "' + team + '" on the Bounties tab. Check the team role matches the team name.' };
  const cell = tab.getRange(r + 1, c + 1);
  return {
    bounty: grid[r][0].trim(), team: grid[0][c].trim(), cell,
    count: Number(cell.getValue()) || 0,
    reward: Number(grid[r][3]) || 0, rewardLabel: String(grid[0][3] || 'Rolls').trim(),
    limit: Number(grid[r][4]) || 0,
  };
}

// ------------------------------------------------------------------ Coxmas

function coxPing(book) {
  const table = coxTable(book);
  if (table.error) return { ok: false, error: table.error, modes: BOT_MODES };
  return { ok: true, modes: BOT_MODES, tiles: table.tiles.length, players: table.players.length };
}

// Works out the player's RSN, checks the tile isn't finished, then records the submission as Pending.
function coxSubmit(book, request) {
  const table = coxTable(book);
  if (table.error) return { ok: false, error: table.error };
  const rsn = coxPlayer(book, table, request);
  if (rsn.error) return { ok: false, error: rsn.error };
  const found = coxFind(table, request.bounty, rsn.name);
  if (found.error) return { ok: false, error: found.error };
  if (found.count >= found.limit) {
    return { ok: false, error: found.team + ' has already finished ' + found.bounty + ' (' + found.count + ' of ' + found.limit + ').' };
  }
  const recorded = botRecord(book, request, found);
  if (recorded) return recorded;
  return botAnswer(found, { playerId: String(request.playerId) });
}

// Saves which RSN a Discord account plays as. Each RSN can belong to one Discord account.
function coxLink(book, request) {
  const table = coxTable(book);
  if (table.error) return { ok: false, error: table.error };
  const player = table.players.find(p => botSame(p.name, request.rsn));
  if (!player) return { ok: false, error: '"' + String(request.rsn || '').trim() + '" isn\'t on the Tile Progress table. Check the spelling, or ask a host to add you.' };
  const tab = coxLinksTab(book);
  const rows = coxLinkRows(tab);
  const taken = rows.find(l => botSame(l.rsn, player.name) && l.id !== String(request.playerId));
  if (taken) return { ok: false, error: player.name + ' is already linked to another Discord account. Ask a host to fix it on the Discord links tab.' };
  const mine = rows.find(l => l.id === String(request.playerId));
  const row = [String(request.playerId), botText(request.player), player.name];
  const r = mine ? mine.row : tab.getLastRow() + 1;
  tab.getRange(r, 1, 1, 3).setNumberFormat('@').setValues([row]);
  tab.getRange(r, 4).setNumberFormat('yyyy-mm-dd hh:mm').setValue(new Date());
  return { ok: true, team: player.name };
}

// The player's RSN: their /link first, then their Discord names if one of them is an RSN on the table.
function coxPlayer(book, table, request) {
  const tab = book.getSheetByName(BOT_TABS.links);
  const linked = tab ? coxLinkRows(tab).find(l => l.id === String(request.playerId)) : null;
  if (linked) {
    const player = table.players.find(p => botSame(p.name, linked.rsn));
    if (player) return player;
    return { error: 'You\'re linked to ' + linked.rsn + ', who isn\'t on the Tile Progress table any more. Use /link with your RSN again.' };
  }
  for (const name of request.names || []) {
    const player = table.players.find(p => botSame(p.name, name));
    if (player) return player;
  }
  return { error: 'The bot doesn\'t know your RSN yet. Use /link with your RSN first, then /submit again.' };
}

// The Tile Progress table: the player names under the Tile Progress cell, and a column per tile
// holding counts like 0/3. Tile columns are the ones whose first player has a count in them.
function coxTable(book) {
  for (const tab of book.getSheets()) {
    const lastRow = tab.getLastRow(), lastCol = tab.getLastColumn();
    if (!lastRow || !lastCol) continue;
    const grid = tab.getRange(1, 1, lastRow, lastCol).getDisplayValues();
    const h = grid.findIndex(row => row.some(c => coxKey(c) === 'tileprogress'));
    if (h < 0) continue;
    const nameCol = grid[h].findIndex(c => coxKey(c) === 'tileprogress');
    const first = grid.slice(h + 1).find(row => String(row[nameCol]).trim());
    const tiles = [];
    grid[h].forEach((name, c) => {
      if (c !== nameCol && String(name).trim() && first && FRACTION.test(String(first[c]).trim())) tiles.push({ name: String(name).trim(), col: c });
    });
    if (!tiles.length) return { error: 'The Tile Progress table has no tile counts like 0/3 under the tile names.' };
    const players = [];
    for (let r = h + 1; r < grid.length; r++) {
      const name = String(grid[r][nameCol]).trim();
      if (!name || coxKey(name) === 'total') break;
      if (FRACTION.test(String(grid[r][tiles[0].col]).trim())) players.push({ name, row: r });
    }
    return { tab, grid, tiles, players };
  }
  return { error: 'The sheet has no tab with a Tile Progress table.' };
}

// Finds the player's count for the tile, as a cell and its "done of goal" numbers.
function coxFind(table, tile, rsn) {
  const t = table.tiles.find(x => coxKey(x.name) === coxKey(tile));
  if (!t) return { error: '"' + tile + '" isn\'t a tile on the Tile Progress table.' };
  const p = table.players.find(x => botSame(x.name, rsn));
  if (!p) return { error: rsn + ' isn\'t on the Tile Progress table.' };
  const shown = String(table.grid[p.row][t.col]).trim();
  const match = FRACTION.exec(shown);
  if (!match) return { error: 'Check ' + p.name + '\'s ' + t.name + ' count on the Tile Progress table: it should look like 0/3.' };
  return {
    bounty: t.name, team: p.name, cell: table.tab.getRange(p.row + 1, t.col + 1),
    count: Number(match[1]), limit: Number(match[2]), reward: 0, rewardLabel: '',
  };
}

function coxLinksTab(book) {
  let tab = book.getSheetByName(BOT_TABS.links);
  if (!tab) {
    tab = book.insertSheet(BOT_TABS.links);
    tab.getRange(1, 1, 1, LINK_HEADINGS.length).setValues([LINK_HEADINGS]).setFontWeight('bold');
    tab.setFrozenRows(1);
  }
  return tab;
}

function coxLinkRows(tab) {
  const last = tab.getLastRow();
  if (last < 2) return [];
  return tab.getRange(2, 1, last - 1, 3).getDisplayValues()
    .map((v, k) => ({ id: String(v[0]).trim(), rsn: String(v[2]).trim(), row: k + 2 }))
    .filter(l => l.id && l.rsn);
}

// ------------------------------------------------------------------ both kinds of event

// Adds the submission to the Submissions tab as Pending. Returns an error answer, or nothing when it worked.
function botRecord(book, request, found) {
  const tab = botSubmissions(book, request.mode);
  if (botRow(tab, request.id)) return { ok: false, error: 'That submission was already recorded.' };
  const row = new Array(BOT_COLUMNS.length).fill('');
  row[COL.ID - 1] = String(request.id);
  row[COL.Player - 1] = botText(request.player);
  row[COL['Discord ID'] - 1] = String(request.playerId);
  row[COL.Team - 1] = found.team;
  row[COL.Bounty - 1] = found.bounty;
  row[COL.Note - 1] = botText(request.note);
  row[COL.Status - 1] = 'Pending';
  const r = tab.getLastRow() + 1;
  tab.getRange(r, 1, 1, row.length).setNumberFormat('@').setValues([row]);
  tab.getRange(r, COL.Submitted).setNumberFormat('yyyy-mm-dd hh:mm').setValue(new Date());
  return null;
}

function botLinks(book, request) {
  const tab = botSubmissions(book, request.mode);
  const r = botRow(tab, request.id);
  if (!r) return { ok: false, error: 'No submission with that ID.' };
  tab.getRange(r, COL['Review message'], 1, 2).setValues([[String(request.review || ''), String(request.receipt || '')]]);
  return { ok: true };
}

// Approve or reject a Pending submission. Approving adds 1 to the team's claims for the bounty,
// or in Coxmas to the player's count for the tile.
function botReview(book, request, status) {
  const cox = request.mode === 'coxmas';
  const tab = botSubmissions(book, request.mode);
  const r = botRow(tab, request.id);
  if (!r) return { ok: false, error: 'That submission isn\'t on the Submissions tab any more.' };
  const values = tab.getRange(r, 1, 1, BOT_COLUMNS.length).getDisplayValues()[0];
  const current = values[COL.Status - 1];
  if (current !== 'Pending') return { ok: false, error: 'This submission was already ' + current.toLowerCase() + ' by ' + (values[COL.Reviewer - 1] || 'a host') + '.' };
  let found;
  if (cox) {
    const table = coxTable(book);
    found = table.error ? table : coxFind(table, values[COL.Bounty - 1], values[COL.Team - 1]);
  } else {
    found = botFind(book, values[COL.Bounty - 1], values[COL.Team - 1]);
  }
  if (found.error) return { ok: false, error: found.error };
  if (status === 'Approved') {
    if (found.limit && found.count >= found.limit) {
      return { ok: false, error: cox
        ? found.team + ' has already finished ' + found.bounty + ' (' + found.count + ' of ' + found.limit + '). Reject it instead.'
        : found.team + ' is already at the limit for ' + found.bounty + ' (' + found.count + ' of ' + found.limit + '). Reject it instead.' };
    }
    found.count += 1;
    // Coxmas counts are text like 1/3: written as plain text so Sheets doesn't turn them into dates.
    if (cox) found.cell.setNumberFormat('@').setValue(found.count + '/' + found.limit);
    else found.cell.setValue(found.count);
  }
  tab.getRange(r, COL.Status).setValue(status);
  tab.getRange(r, COL.Reviewer).setValue(botText(request.reviewer));
  tab.getRange(r, COL.Reviewed).setNumberFormat('yyyy-mm-dd hh:mm').setValue(new Date());
  if (status === 'Rejected') tab.getRange(r, COL.Reason).setValue(botText(request.reason));
  SpreadsheetApp.flush();
  return botAnswer(found, { playerId: values[COL['Discord ID'] - 1], status });
}

function botAnswer(found, extra) {
  return Object.assign({ ok: true, bounty: found.bounty, team: found.team, count: found.count, limit: found.limit,
    reward: found.reward, rewardLabel: found.rewardLabel }, extra);
}

function botSubmissions(book, mode) {
  let tab = book.getSheetByName(BOT_TABS.submissions);
  if (!tab) {
    tab = book.insertSheet(BOT_TABS.submissions);
    tab.getRange(1, 1, 1, BOT_COLUMNS.length).setValues([mode === 'coxmas' ? COX_HEADINGS : BOT_COLUMNS]).setFontWeight('bold');
    tab.setFrozenRows(1);
  }
  return tab;
}

function botRow(tab, id) {
  const last = tab.getLastRow();
  if (last < 2) return 0;
  const ids = tab.getRange(2, 1, last - 1, 1).getDisplayValues();
  for (let k = ids.length - 1; k >= 0; k--) if (ids[k][0] === String(id)) return k + 2;
  return 0;
}

function botSame(a, b) {
  return String(a).trim().toLowerCase().replace(/\s+/g, ' ') === String(b).trim().toLowerCase().replace(/\s+/g, ' ');
}

// Tile names are matched on letters and numbers only, as the Coxmas website does.
function coxKey(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Text from Discord is stored as plain text, never as a formula.
function botText(value) {
  const s = String(value == null ? '' : value).trim().slice(0, 500);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}
