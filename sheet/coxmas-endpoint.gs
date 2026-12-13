/**
 * LoanSharks Submissions bot: the web address the bot calls, for the Coxmas sheet.
 *
 * Team event sheets already have a web app of their own, so they only need bot.gs. The Coxmas sheet
 * has none, so its Apps Script project (Extensions > Apps Script, from the Coxmas sheet) holds two files:
 * this one and bot.gs. Deploy it as a Web app: Execute as Me, Who has access Anyone. See README.md.
 *
 * It only answers the bot, and only when the bot sends the right secret (BOT_SECRET in Script properties).
 */

function doPost(e) {
  let answer;
  try {
    const request = JSON.parse(e.postData.contents);
    answer = request.bot ? botRequest(SpreadsheetApp.getActive(), request) : { ok: false, error: 'This address is only for the Submissions bot.' };
  } catch (err) {
    answer = { ok: false, error: 'The sheet script failed: ' + (err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(answer)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return ContentService.createTextOutput('The Coxmas sheet is ready for the Submissions bot.');
}
