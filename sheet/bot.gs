/**
 * LoanSharks Submissions bot: the event sheet's side.
 *
 * Add this as a second file in the event sheet's Apps Script project (next to the site's own script),
 * then add one line at the top of that script's handle(request) function:
 *
 *     if (request.bot) return botRequest(SpreadsheetApp.getActive(), request);
 *
 * In Project Settings > Script properties, add BOT_SECRET with the same phrase as the Worker's SHEET_SECRET.
 * Deploy a new version of the web app afterwards (Deploy > Manage deployments > Edit > Version: New version).
 *
 * It keeps every submission on a private Submissions tab (made the first time it's needed; never publish it).
 * Approving adds 1 to the team's column for that bounty on the Bounties tab, exactly as a host would by hand.
 * Works with any sheet whose Bounties tab has: Task in column A, the reward (Rolls, Shots...) in D,
 * the Limit in E, and one column per team from G onward headed by the team's name.
 */

const BOT_TABS = { bounties: 'Bounties', submissions: 'Submissions' };
const BOT_COLUMNS = ['ID', 'Submitted', 'Player', 'Discord ID', 'Team', 'Bounty', 'Note', 'Status',
  'Reviewer', 'Reviewed', 'Reason', 'Review message', 'Receipt'];
const COL = Object.fromEntries(BOT_COLUMNS.map((name, k) => [name, k + 1]));

function botRequest(book, request) {
  const secret = PropertiesService.getScriptProperties().getProperty('BOT_SECRET');
  if (!secret || String(request.secret) !== secret) {
    Utilities.sleep(1500);
    return { ok: false, error: 'The bot isn\'t allowed to use this sheet. Check BOT_SECRET and SHEET_SECRET match.' };
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, error: 'The sheet is busy. Try again in a moment.' };
  try {
    if (request.action === 'ping') return { ok: true };
    if (request.action === 'submit') return botSubmit(book, request);
    if (request.action === 'links') return botLinks(book, request);
    if (request.action === 'approve') return botReview(book, request, 'Approved');
    if (request.action === 'reject') return botReview(book, request, 'Rejected');
    return { ok: false, error: 'Unknown bot action.' };
  } finally {
    lock.releaseLock();
  }
}

// Checks the bounty and team, then records the submission as Pending.
function botSubmit(book, request) {
  const found = botFind(book, request.bounty, request.team);
  if (found.error) return { ok: false, error: found.error };
  if (found.limit && found.count >= found.limit) {
    return { ok: false, error: found.team + ' has already claimed ' + found.bounty + ' ' + found.count + ' of ' + found.limit + ' times.' };
  }
  const tab = botSubmissions(book);
  if (botRow(tab, request.id)) return { ok: false, error: 'That submission was already recorded.' };
  const row = new Array(BOT_COLUMNS.length).fill('');
  row[COL.ID - 1] = String(request.id);
  row[COL.Submitted - 1] = new Date();
  row[COL.Player - 1] = botText(request.player);
  row[COL['Discord ID'] - 1] = String(request.playerId);
  row[COL.Team - 1] = found.team;
  row[COL.Bounty - 1] = found.bounty;
  row[COL.Note - 1] = botText(request.note);
  row[COL.Status - 1] = 'Pending';
  const r = tab.getLastRow() + 1;
  tab.getRange(r, 1, 1, row.length).setNumberFormat('@').setValues([row.map(v => (v instanceof Date ? v : String(v)))]);
  tab.getRange(r, COL.Submitted).setNumberFormat('yyyy-mm-dd hh:mm').setValue(row[COL.Submitted - 1]);
  return botAnswer(found, { playerId: String(request.playerId) });
}

function botLinks(book, request) {
  const tab = botSubmissions(book);
  const r = botRow(tab, request.id);
  if (!r) return { ok: false, error: 'No submission with that ID.' };
  tab.getRange(r, COL['Review message'], 1, 2).setValues([[String(request.review || ''), String(request.receipt || '')]]);
  return { ok: true };
}

// Approve or reject a Pending submission. Approving adds 1 to the team's claims for the bounty.
function botReview(book, request, status) {
  const tab = botSubmissions(book);
  const r = botRow(tab, request.id);
  if (!r) return { ok: false, error: 'That submission isn\'t on the Submissions tab any more.' };
  const values = tab.getRange(r, 1, 1, BOT_COLUMNS.length).getDisplayValues()[0];
  const current = values[COL.Status - 1];
  if (current !== 'Pending') return { ok: false, error: 'This submission was already ' + current.toLowerCase() + ' by ' + (values[COL.Reviewer - 1] || 'a host') + '.' };
  const found = botFind(book, values[COL.Bounty - 1], values[COL.Team - 1]);
  if (found.error) return { ok: false, error: found.error };
  if (status === 'Approved') {
    if (found.limit && found.count >= found.limit) {
      return { ok: false, error: found.team + ' is already at the limit for ' + found.bounty + ' (' + found.count + ' of ' + found.limit + '). Reject it instead.' };
    }
    found.cell.setValue(found.count + 1);
    found.count += 1;
  }
  tab.getRange(r, COL.Status).setValue(status);
  tab.getRange(r, COL.Reviewer).setValue(botText(request.reviewer));
  tab.getRange(r, COL.Reviewed).setNumberFormat('yyyy-mm-dd hh:mm').setValue(new Date());
  if (status === 'Rejected') tab.getRange(r, COL.Reason).setValue(botText(request.reason));
  SpreadsheetApp.flush();
  return botAnswer(found, { playerId: values[COL['Discord ID'] - 1], status });
}

// Finds the bounty's row and the team's column on the Bounties tab, matching names however they're typed.
function botFind(book, bounty, team) {
  const tab = book.getSheetByName(BOT_TABS.bounties);
  if (!tab) return { error: 'The sheet has no Bounties tab.' };
  const lastRow = tab.getLastRow(), lastCol = tab.getLastColumn();
  if (lastRow < 2 || lastCol < 7) return { error: 'The Bounties tab is empty.' };
  const grid = tab.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  const same = (a, b) => String(a).trim().toLowerCase().replace(/\s+/g, ' ') === String(b).trim().toLowerCase().replace(/\s+/g, ' ');
  const r = grid.findIndex((row, k) => k > 0 && row[0] && same(row[0], bounty));
  if (r < 0) return { error: '"' + bounty + '" isn\'t on the Bounties tab.' };
  const c = grid[0].findIndex((name, k) => k >= 6 && name && same(name, team));
  if (c < 0) return { error: 'No team called "' + team + '" on the Bounties tab. Check the team role matches the team name.' };
  const cell = tab.getRange(r + 1, c + 1);
  return {
    bounty: grid[r][0].trim(), team: grid[0][c].trim(), cell,
    count: Number(cell.getValue()) || 0,
    reward: Number(grid[r][3]) || 0, rewardLabel: String(grid[0][3] || 'Rolls').trim(),
    limit: Number(grid[r][4]) || 0,
  };
}

function botAnswer(found, extra) {
  return Object.assign({ ok: true, bounty: found.bounty, team: found.team, count: found.count, limit: found.limit,
    reward: found.reward, rewardLabel: found.rewardLabel }, extra);
}

function botSubmissions(book) {
  let tab = book.getSheetByName(BOT_TABS.submissions);
  if (!tab) {
    tab = book.insertSheet(BOT_TABS.submissions);
    tab.getRange(1, 1, 1, BOT_COLUMNS.length).setValues([BOT_COLUMNS]).setFontWeight('bold');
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

// Text from Discord is stored as plain text, never as a formula.
function botText(value) {
  const s = String(value == null ? '' : value).trim().slice(0, 500);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}
