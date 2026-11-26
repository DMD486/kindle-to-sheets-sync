/**
 * Kindle-to-Sheets Sync — Google Apps Script Backend
 *
 * Self-hosted, zero-cost backend bound to a user's Google Sheet.
 * Receives extracted Kindle library batches from the Kindle-to-Sheets Sync
 * browser extension and merges them safely into the "Library" tab.
 *
 * Column Ownership Contract ("Library" tab):
 *   Sync-Owned (A:J) — managed exclusively by sync:
 *     A (1):  ASIN
 *     B (2):  Title
 *     C (3):  Authors
 *     D (4):  Origin
 *     E (5):  Loan Status
 *     F (6):  Reading Status
 *     G (7):  Percent Read (numeric 0..1, formatted as 0%)
 *     H (8):  Acquired Date
 *     I (9):  Kindle Sync Date
 *     J (10): Last Sheet Sync
 *
 *   User-Owned (K:N) — NEVER modified or overwritten by sync:
 *     K (11): Rating
 *     L (12): Notes
 *     M (13): Tags
 *     N (14): Manual Status Override
 */

var SCRIPT_VERSION = '1.1.0';
var LIBRARY_SHEET_NAME = 'Library';
var SECRET_TOKEN_PROP_KEY = 'KINDLE_SYNC_SECRET_TOKEN';
var LOCK_TIMEOUT_MS = 30000;
var SYNC_COLUMN_COUNT = 10; // Columns A through J
var MAX_POST_BYTES = 2 * 1024 * 1024; // 2 MB payload cap
var MAX_BOOKS_PER_BATCH = 500;
var MAX_FAILED_AUTH_ATTEMPTS = 20;
var AUTH_RATE_LIMIT_WINDOW_SEC = 600; // 10 minutes
var AUTH_FAIL_CACHE_KEY = 'k2s_auth_fail_count';

var SYNC_HEADERS = [
  'ASIN',
  'Title',
  'Authors',
  'Origin',
  'Loan Status',
  'Reading Status',
  'Percent Read',
  'Acquired Date',
  'Kindle Sync Date',
  'Last Sheet Sync'
];

var USER_HEADERS = [
  'Rating',
  'Notes',
  'Tags',
  'Manual Status Override'
];

var ALL_HEADERS = SYNC_HEADERS.concat(USER_HEADERS);

var ALLOWED_ORIGINS = {
  'Purchase': true,
  'Library Loan': true,
  'Kindle Unlimited': true,
  'Prime Reading': true,
  'Sample': true,
  'Document': true,
  'Manual': true
};

var ALLOWED_LOAN_STATUSES = {
  'Owned': true,
  'Active Loan': true,
  'Returned Loan': true,
  'Manual': true
};

// ============================================================================
// Google Sheets Custom Menu & Setup UI
// ============================================================================

/**
 * Adds the "Kindle Sync" menu whenever the spreadsheet is opened.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Kindle Sync')
    .addItem('Initialize / Setup Sheet', 'setupKindleSyncSheet')
    .addItem('Show Connection Details', 'showConnectionDetails')
    .addSeparator()
    .addItem('Rotate Secret Token', 'rotateSecretToken')
    .addToUi();
}

/**
 * Creates/formats the "Library" tab and generates a secret token if missing.
 */
function setupKindleSyncSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ensureLibrarySheet_(ss);
  var token = getOrCreateSecretToken_();

  ss.setActiveSheet(sheet);
  showConnectionDetails_(token, ss.getUrl(), true);
}

/**
 * Displays a modal dialog with the saved Secret Token and Web App URL instructions.
 */
function showConnectionDetails() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty(SECRET_TOKEN_PROP_KEY);

  if (!token) {
    var ui = SpreadsheetApp.getUi();
    ui.alert(
      'Setup Required',
      'No Secret Token exists yet. Click "Kindle Sync -> Initialize / Setup Sheet" first to create your Library tab and generate a token.',
      ui.ButtonSet.OK
    );
    return;
  }

  showConnectionDetails_(token, ss.getUrl(), false);
}

/**
 * Prompts the user for confirmation, then generates a brand-new Secret Token.
 */
function rotateSecretToken() {
  var ui = SpreadsheetApp.getUi();
  var response = ui.alert(
    'Rotate Secret Token?',
    'This will generate a new Secret Token and immediately invalidate the old one.\n\n' +
    'You will need to paste the new token into the Kindle-to-Sheets Sync browser extension.\n\n' +
    'Continue?',
    ui.ButtonSet.YES_NO
  );

  if (response !== ui.Button.YES) {
    return;
  }

  var newToken = generateSecretToken_();
  PropertiesService.getScriptProperties().setProperty(SECRET_TOKEN_PROP_KEY, newToken);

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  showConnectionDetails_(newToken, ss.getUrl(), false);
}

/**
 * Ensures the Library sheet exists with styled frozen headers, percentage formatting,
 * and alternating row colors without disturbing any existing rows or user columns.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @return {GoogleAppsScript.Spreadsheet.Sheet}
 */
function ensureLibrarySheet_(ss) {
  var sheet = ss.getSheetByName(LIBRARY_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(LIBRARY_SHEET_NAME);
  }

  // Ensure at least 14 columns exist (A:N)
  if (sheet.getMaxColumns() < ALL_HEADERS.length) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), ALL_HEADERS.length - sheet.getMaxColumns());
  }

  // Write headers in row 1
  var headerRange = sheet.getRange(1, 1, 1, ALL_HEADERS.length);
  headerRange.setValues([ALL_HEADERS]);
  headerRange
    .setFontWeight('bold')
    .setFontColor('#FFFFFF')
    .setVerticalAlignment('middle')
    .setWrap(true);

  // Visually distinguish Sync-Owned columns (A:J) vs User-Owned columns (K:N)
  sheet.getRange(1, 1, 1, SYNC_COLUMN_COUNT).setBackground('#1E3A5F');
  sheet.getRange(1, SYNC_COLUMN_COUNT + 1, 1, USER_HEADERS.length).setBackground('#1F5E3B');

  // Add helpful header notes explaining ownership
  sheet.getRange(1, 1).setNote('Sync-Owned (Columns A-J): Updated automatically by Kindle-to-Sheets Sync. Leave ASIN blank or prefix with MANUAL- for books you add by hand.');
  sheet.getRange(1, 11).setNote('User-Owned (Columns K-N): Never modified or overwritten by sync. Safe for your ratings, notes, tags, and manual status overrides.');

  sheet.setFrozenRows(1);
  if (typeof sheet.setRowHeight === 'function') {
    sheet.setRowHeight(1, 32);
  }

  // Format column G (Percent Read) as integer percentage (0%)
  var maxRows = Math.max(sheet.getMaxRows(), 2);
  sheet.getRange(2, 7, maxRows - 1, 1).setNumberFormat('0%');

  // Set readable default column widths
  if (typeof sheet.setColumnWidth === 'function') {
    var widths = [125, 280, 190, 130, 115, 115, 105, 115, 165, 165, 85, 260, 150, 165];
    for (var i = 0; i < widths.length; i++) {
      sheet.setColumnWidth(i + 1, widths[i]);
    }
  }

  // Apply alternating row colors once (skip if banding already exists)
  if (typeof sheet.getBandings === 'function') {
    var existingBandings = sheet.getBandings();
    if (!existingBandings || existingBandings.length === 0) {
      var bandRange = sheet.getRange(1, 1, Math.max(sheet.getMaxRows(), 100), ALL_HEADERS.length);
      if (typeof bandRange.applyRowBanding === 'function') {
        var banding = bandRange.applyRowBanding(SpreadsheetApp.BandingTheme.LIGHT_GREY, true, false);
        if (banding && typeof banding.setHeaderRowColor === 'function') {
          // Re-apply distinct two-tone headers after banding
          sheet.getRange(1, 1, 1, SYNC_COLUMN_COUNT).setBackground('#1E3A5F');
          sheet.getRange(1, SYNC_COLUMN_COUNT + 1, 1, USER_HEADERS.length).setBackground('#1F5E3B');
        }
      }
    }
  }

  return sheet;
}

/**
 * Generates a high-entropy random secret token using UUIDs + SHA-256.
 * @return {string}
 */
function generateSecretToken_() {
  var seed = Utilities.getUuid() + ':' + Utilities.getUuid() + ':' + Date.now() + ':' + Math.random();
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed);
  var hex = '';
  for (var i = 0; i < digest.length; i++) {
    var byteVal = digest[i] < 0 ? digest[i] + 256 : digest[i];
    var part = byteVal.toString(16);
    hex += (part.length === 1 ? '0' + part : part);
  }
  return 'k2s_' + hex;
}

/**
 * Retrieves the existing secret token or generates and stores a new one.
 * @return {string}
 */
function getOrCreateSecretToken_() {
  var props = PropertiesService.getScriptProperties();
  var existing = props.getProperty(SECRET_TOKEN_PROP_KEY);
  if (existing && String(existing).trim() !== '') {
    return String(existing).trim();
  }
  var token = generateSecretToken_();
  props.setProperty(SECRET_TOKEN_PROP_KEY, token);
  return token;
}

/**
 * Renders the Connection Details modal dialog inside Google Sheets.
 */
function showConnectionDetails_(token, sheetUrl, justInitialized) {
  var escapedToken = escapeHtml_(token);
  var escapedSheetUrl = escapeHtml_(sheetUrl || '');
  var bannerHtml = justInitialized
    ? '<div class="banner">Library sheet is ready and your Secret Token has been saved!</div>'
    : '';

  var html =
    '<!DOCTYPE html><html><head><base target="_top"><style>' +
    'body{font-family:Arial,sans-serif;font-size:13px;color:#1f2937;margin:0;padding:16px;line-height:1.45;}' +
    '.banner{background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46;padding:10px 12px;border-radius:6px;margin-bottom:14px;font-weight:600;}' +
    'label{display:block;font-weight:600;margin:12px 0 4px;}' +
    '.row{display:flex;gap:8px;}' +
    'input{flex:1;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;font-family:monospace;font-size:12px;background:#f8fafc;}' +
    'button{padding:8px 12px;border:none;border-radius:6px;background:#1e3a5f;color:#fff;font-weight:600;cursor:pointer;}' +
    'button:hover{background:#294f7d;}' +
    '.hint{background:#f1f5f9;border-radius:6px;padding:10px 12px;margin-top:14px;font-size:12px;color:#334155;}' +
    'ol{margin:6px 0 0 18px;padding:0;}' +
    'li{margin-bottom:4px;}' +
    '.copied{color:#047857;font-size:12px;margin-top:4px;min-height:16px;}' +
    '</style></head><body>' +
    bannerHtml +
    '<label for="tok">Your Secret Token</label>' +
    '<div class="row">' +
    '<input id="tok" type="text" readonly value="' + escapedToken + '">' +
    '<button type="button" onclick="copyField(\'tok\',\'tokMsg\')">Copy</button>' +
    '</div><div id="tokMsg" class="copied"></div>' +
    '<label for="surl">This Google Sheet URL (optional for extension shortcut)</label>' +
    '<div class="row">' +
    '<input id="surl" type="text" readonly value="' + escapedSheetUrl + '">' +
    '<button type="button" onclick="copyField(\'surl\',\'surlMsg\')">Copy</button>' +
    '</div><div id="surlMsg" class="copied"></div>' +
    '<div class="hint">' +
    '<strong>Where to find your Web App URL:</strong>' +
    '<ol>' +
    '<li>In Google Sheets, click <strong>Extensions &rarr; Apps Script</strong>.</li>' +
    '<li>Click <strong>Deploy &rarr; Manage deployments</strong> (or <strong>New deployment</strong> if not deployed yet).</li>' +
    '<li>Copy the <strong>Web app URL</strong> ending in <code>/exec</code> and paste it into the browser extension.</li>' +
    '</ol></div>' +
    '<script>' +
    'function copyField(id, msgId){' +
    'var el=document.getElementById(id);el.select();el.setSelectionRange(0,99999);' +
    'if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(el.value);}else{document.execCommand("copy");}' +
    'document.getElementById(msgId).textContent="Copied to clipboard!";' +
    'setTimeout(function(){document.getElementById(msgId).textContent="";},2500);' +
    '}' +
    '</script></body></html>';

  var output = HtmlService.createHtmlOutput(html)
    .setWidth(480)
    .setHeight(360);
  SpreadsheetApp.getUi().showModalDialog(output, 'Kindle-to-Sheets Connection Details');
}

function escapeHtml_(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================================
// Web App HTTP Endpoints (doGet & doPost)
// ============================================================================

/**
 * Handles GET requests from the browser extension.
 * Supported actions (never uses reserved Apps Script params "c" or "sid"):
 *   - ?action=ping&token=...
 *   - ?action=syncMap&token=...
 *
 * @param {GoogleAppsScript.Events.DoGet} e
 * @return {GoogleAppsScript.Content.TextOutput}
 */
function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var authError = validateToken_(params.token);
    if (authError) {
      return jsonResponse_({ ok: false, error: authError });
    }

    var action = String(params.action || 'ping').trim();
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(LIBRARY_SHEET_NAME);

    if (!sheet) {
      return jsonResponse_({
        ok: false,
        error: 'The "Library" tab does not exist yet. Open your Google Sheet and click Kindle Sync -> Initialize / Setup Sheet.'
      });
    }

    if (action === 'ping') {
      var stats = countSheetBooks_(sheet);
      return jsonResponse_({
        ok: true,
        sheetName: sheet.getName(),
        bookCount: stats.bookCount,
        manualCount: stats.manualCount,
        version: SCRIPT_VERSION
      });
    }

    if (action === 'syncMap') {
      var maps = buildSyncMap_(sheet);
      return jsonResponse_({
        ok: true,
        syncMap: maps.syncMap,
        percentMap: maps.percentMap
      });
    }

    return jsonResponse_({
      ok: false,
      error: 'Unknown action. Supported actions are "ping" and "syncMap".'
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: 'Server error in doGet: ' + (err && err.message ? err.message : String(err))
    });
  }
}

/**
 * Handles POST requests from the browser extension.
 * Expects Content-Type: text/plain with a JSON string body so the secret token
 * never appears in URL query parameters:
 *   - { token, action: "ping" }
 *   - { token, action: "syncMap" }
 *   - { token, action?: "sync", books: Array<Object>, forceResetProgress?: boolean }
 *
 * Uses LockService.getScriptLock() for write operations to prevent race conditions
 * or duplicate rows from concurrent requests or double-clicks.
 *
 * @param {GoogleAppsScript.Events.DoPost} e
 * @return {GoogleAppsScript.Content.TextOutput}
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  var lockAcquired = false;

  try {
    if (!e || !e.postData || typeof e.postData.contents !== 'string') {
      return jsonResponse_({ ok: false, error: 'Missing request body.' });
    }

    if (e.postData.contents.length > MAX_POST_BYTES) {
      return jsonResponse_({ ok: false, error: 'Request payload exceeds maximum allowed size.' });
    }

    var payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse_({ ok: false, error: 'Invalid JSON in request body.' });
    }

    if (!payload || typeof payload !== 'object') {
      return jsonResponse_({ ok: false, error: 'Request payload must be a JSON object.' });
    }

    var authError = validateToken_(payload.token);
    if (authError) {
      return jsonResponse_({ ok: false, error: authError });
    }

    var action = payload.action ? String(payload.action).trim() : 'sync';

    // Support read actions over POST so the secret token never appears in URL query strings
    if (action === 'ping' || action === 'syncMap') {
      var readSs = SpreadsheetApp.getActiveSpreadsheet();
      var readSheet = readSs.getSheetByName(LIBRARY_SHEET_NAME);
      if (!readSheet) {
        return jsonResponse_({
          ok: false,
          error: 'The "Library" tab does not exist yet. Open your Google Sheet and click Kindle Sync -> Initialize / Setup Sheet.'
        });
      }
      if (action === 'ping') {
        var stats = countSheetBooks_(readSheet);
        return jsonResponse_({
          ok: true,
          sheetName: readSheet.getName(),
          bookCount: stats.bookCount,
          manualCount: stats.manualCount,
          version: SCRIPT_VERSION
        });
      }
      var maps = buildSyncMap_(readSheet);
      return jsonResponse_({
        ok: true,
        syncMap: maps.syncMap,
        percentMap: maps.percentMap
      });
    }

    if (action !== 'sync') {
      return jsonResponse_({
        ok: false,
        error: 'Unknown action. Supported POST actions are "ping", "syncMap", and "sync".'
      });
    }

    if (!Array.isArray(payload.books)) {
      return jsonResponse_({ ok: false, error: 'Request payload must include a "books" array.' });
    }

    if (payload.books.length > MAX_BOOKS_PER_BATCH) {
      return jsonResponse_({
        ok: false,
        error: 'Batch exceeds maximum limit of ' + MAX_BOOKS_PER_BATCH + ' books per request.'
      });
    }

    lock.waitLock(LOCK_TIMEOUT_MS);
    lockAcquired = true;

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(LIBRARY_SHEET_NAME);
    if (!sheet) {
      sheet = ensureLibrarySheet_(ss);
    }

    var result = mergeBooksIntoSheet_(sheet, payload.books, {
      forceResetProgress: Boolean(payload.forceResetProgress),
      nowIso: new Date().toISOString()
    });

    return jsonResponse_({
      ok: true,
      added: result.added,
      updated: result.updated,
      unchanged: result.unchanged,
      manualRowsPreserved: result.manualRowsPreserved,
      skippedInvalid: result.skippedInvalid,
      syncedAt: result.syncedAt
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: 'Server error in doPost: ' + (err && err.message ? err.message : String(err))
    });
  } finally {
    if (lockAcquired) {
      lock.releaseLock();
    }
  }
}

// ============================================================================
// Core Merge, Preservation & Safety Logic
// ============================================================================

/**
 * Merges incoming Kindle book records into the Library sheet while enforcing:
 *   1. Append/Update only (never delete rows).
 *   2. Preserve manual rows (blank ASIN, MANUAL-*, or unmatched rows).
 *   3. Preserve User-Owned columns (K:N) by only writing columns A:J.
 *   4. Batch deduplication by ASIN before writing.
 *   5. Monotonic progress protection unless forceResetProgress is true.
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
 * @param {Array<Object>} incomingBooks
 * @param {{ forceResetProgress?: boolean, nowIso?: string }} options
 * @return {{ added: number, updated: number, unchanged: number, manualRowsPreserved: number, skippedInvalid: number, syncedAt: string }}
 */
function mergeBooksIntoSheet_(sheet, incomingBooks, options) {
  var opts = options || {};
  var forceResetProgress = Boolean(opts.forceResetProgress);
  var nowIso = opts.nowIso || new Date().toISOString();

  // Deduplicate incoming books by normalized ASIN before touching the sheet
  var deduped = deduplicateIncomingBooks_(incomingBooks);
  var booksToProcess = deduped.books;
  var skippedInvalid = deduped.skippedInvalid;

  var lastRow = sheet.getLastRow();
  var existingByAsin = {};
  var manualRowsPreserved = 0;

  // Read ONLY sync-owned columns A:J for existing data rows (row 2..lastRow)
  if (lastRow >= 2) {
    var existingRows = sheet.getRange(2, 1, lastRow - 1, SYNC_COLUMN_COUNT).getValues();
    for (var r = 0; r < existingRows.length; r++) {
      var rowValues = existingRows[r];
      var rawAsin = normalizeAsin_(rowValues[0]);
      if (isManualAsin_(rawAsin)) {
        // Count non-completely-empty manual rows, or rows with MANUAL- prefix
        if (rawAsin !== '' || hasAnyRowContent_(rowValues)) {
          manualRowsPreserved++;
        }
        continue;
      }
      // Keep first occurrence if duplicate ASIN somehow existed previously
      if (!existingByAsin[rawAsin]) {
        existingByAsin[rawAsin] = {
          rowIndex: r + 2, // 1-based sheet row
          values: rowValues
        };
      }
    }
  }

  var added = 0;
  var updated = 0;
  var unchanged = 0;
  var rowsToAppend = [];

  for (var i = 0; i < booksToProcess.length; i++) {
    var book = booksToProcess[i];
    var asin = book.asin;

    if (existingByAsin[asin]) {
      var existingEntry = existingByAsin[asin];
      var mergedRow = buildMergedRowValues_(existingEntry.values, book, forceResetProgress, nowIso);

      if (areSyncContentColumnsEqual_(existingEntry.values, mergedRow)) {
        unchanged++;
      } else {
        // Strictly write ONLY columns A:J (1..10) so user columns K:N are never touched
        sheet.getRange(existingEntry.rowIndex, 1, 1, SYNC_COLUMN_COUNT).setValues([mergedRow]);
        existingEntry.values = mergedRow;
        updated++;
      }
    } else {
      var newRow = buildNewRowValues_(book, nowIso);
      rowsToAppend.push(newRow);
      // Track in map to guard against any edge-case duplicates
      existingByAsin[asin] = {
        rowIndex: lastRow + rowsToAppend.length,
        values: newRow
      };
      added++;
    }
  }

  if (rowsToAppend.length > 0) {
    var startAppendRow = Math.max(lastRow + 1, 2);
    // Append ONLY into columns A:J (1..10)
    var appendRange = sheet.getRange(startAppendRow, 1, rowsToAppend.length, SYNC_COLUMN_COUNT);
    appendRange.setValues(rowsToAppend);
    // Ensure newly appended Percent Read cells (col G / 7) are formatted as percentages
    sheet.getRange(startAppendRow, 7, rowsToAppend.length, 1).setNumberFormat('0%');
  }

  return {
    added: added,
    updated: updated,
    unchanged: unchanged,
    manualRowsPreserved: manualRowsPreserved,
    skippedInvalid: skippedInvalid,
    syncedAt: nowIso
  };
}

/**
 * Deduplicates an incoming array of books by ASIN, merging complementary fields
 * (e.g. preferring non-null higher reading progress and richer dates/metadata).
 *
 * @param {Array<Object>} books
 * @return {{ books: Array<Object>, skippedInvalid: number }}
 */
function deduplicateIncomingBooks_(books) {
  var byAsin = {};
  var order = [];
  var skippedInvalid = 0;

  for (var i = 0; i < books.length; i++) {
    var raw = books[i];
    if (!raw || typeof raw !== 'object') {
      skippedInvalid++;
      continue;
    }

    var asin = normalizeAsin_(raw.asin);
    if (!asin || isManualAsin_(asin)) {
      skippedInvalid++;
      continue;
    }

    var normalized = normalizeIncomingBook_(raw, asin);

    if (!byAsin[asin]) {
      byAsin[asin] = normalized;
      order.push(asin);
    } else {
      byAsin[asin] = mergeDuplicateIncomingBook_(byAsin[asin], normalized);
    }
  }

  var result = [];
  for (var j = 0; j < order.length; j++) {
    result.push(byAsin[order[j]]);
  }
  return { books: result, skippedInvalid: skippedInvalid };
}

/**
 * Normalizes a single incoming book payload object into canonical internal fields.
 */
function normalizeIncomingBook_(raw, normalizedAsin) {
  var percentFraction = extractPercentFraction_(raw);
  var authors = '';
  if (Array.isArray(raw.authors)) {
    authors = raw.authors.map(function (a) { return String(a || '').trim(); }).filter(Boolean).join(', ');
  } else if (raw.authors != null) {
    authors = String(raw.authors).trim();
  }

  var origin = normalizeOrigin_(raw.origin);
  var loanStatus = normalizeLoanStatus_(raw.loanStatus, origin);

  return {
    asin: normalizedAsin.substring(0, 64),
    title: raw.title != null ? String(raw.title).trim().substring(0, 500) : '',
    authors: authors.substring(0, 500),
    origin: origin,
    loanStatus: loanStatus,
    percentFraction: percentFraction, // number in [0, 1] OR null when unknown (e.g. mycd)
    isRead: Boolean(raw.isRead || raw.readingStatus === 'Finished'),
    readingStatus: raw.readingStatus ? String(raw.readingStatus).trim() : '',
    acquiredDate: normalizeDateOnly_(raw.acquiredDate),
    kindleSyncDate: normalizeDateString_(raw.kindleSyncDate || raw.syncDate),
    source: raw.source ? String(raw.source).substring(0, 64) : ''
  };
}

/**
 * Merges two incoming records with the same ASIN within a single batch.
 */
function mergeDuplicateIncomingBook_(a, b) {
  var percentFraction = a.percentFraction;
  if (b.percentFraction !== null) {
    if (percentFraction === null || b.percentFraction > percentFraction) {
      percentFraction = b.percentFraction;
    }
  }

  var kindleSyncDate = pickNewerDate_(a.kindleSyncDate, b.kindleSyncDate);
  var loanStatus = a.loanStatus;
  // Active Loan or Owned from Cloud Reader takes precedence over Returned Loan in same batch
  if (b.loanStatus === 'Active Loan' || (b.loanStatus === 'Owned' && a.loanStatus === 'Returned Loan')) {
    loanStatus = b.loanStatus;
  }

  return {
    asin: a.asin,
    title: b.title || a.title,
    authors: b.authors || a.authors,
    origin: (a.origin === 'Library Loan' || b.origin === 'Library Loan') ? 'Library Loan' : (b.origin || a.origin),
    loanStatus: loanStatus,
    percentFraction: percentFraction,
    isRead: a.isRead || b.isRead,
    readingStatus: (a.isRead || b.isRead) ? 'Finished' : (b.readingStatus || a.readingStatus),
    acquiredDate: a.acquiredDate || b.acquiredDate,
    kindleSyncDate: kindleSyncDate,
    source: a.source || b.source
  };
}

/**
 * Builds the 10-element row array (A:J) for a brand-new book.
 */
function buildNewRowValues_(book, nowIso) {
  var percent = book.percentFraction !== null ? book.percentFraction : 0;
  var readingStatus = computeReadingStatus_(percent, book.isRead);

  return [
    sanitizeCellText_(book.asin),
    sanitizeCellText_(book.title),
    sanitizeCellText_(book.authors),
    book.origin,
    book.loanStatus,
    readingStatus,
    percent,
    sanitizeCellText_(book.acquiredDate),
    sanitizeCellText_(book.kindleSyncDate),
    nowIso
  ];
}

/**
 * Builds the 10-element row array (A:J) for an existing book, enforcing the
 * Monotonic Progress Guard and preserving existing dates/metadata when incoming
 * values are empty.
 */
function buildMergedRowValues_(existingRow, book, forceResetProgress, nowIso) {
  var existingTitle = String(existingRow[1] || '').trim();
  var existingAuthors = String(existingRow[2] || '').trim();
  var existingOrigin = String(existingRow[3] || '').trim();
  var existingLoanStatus = String(existingRow[4] || '').trim();
  var existingReadingStatus = String(existingRow[5] || '').trim();
  var existingPercent = parseExistingSheetPercent_(existingRow[6]);
  var existingAcquiredDate = normalizeDateOnly_(existingRow[7]);
  var existingKindleSyncDate = normalizeDateString_(existingRow[8]);

  var finalPercent;
  var finalReadingStatus;

  if (forceResetProgress) {
    finalPercent = book.percentFraction !== null ? book.percentFraction : 0;
    finalReadingStatus = computeReadingStatus_(finalPercent, book.isRead);
  } else if (
    existingPercent > 0 &&
    (book.percentFraction === null || book.percentFraction === 0)
  ) {
    // Monotonic Progress Guard: never clobber existing progress > 0 with null or 0%
    finalPercent = existingPercent;
    finalReadingStatus = existingReadingStatus || computeReadingStatus_(existingPercent, false);
  } else if (book.percentFraction === null) {
    finalPercent = existingPercent;
    finalReadingStatus = book.isRead
      ? 'Finished'
      : (existingReadingStatus || computeReadingStatus_(existingPercent, false));
  } else {
    finalPercent = book.percentFraction;
    finalReadingStatus = computeReadingStatus_(finalPercent, book.isRead);
  }

  var finalOrigin = book.origin || existingOrigin || 'Purchase';
  var finalLoanStatus = book.loanStatus || existingLoanStatus || 'Owned';
  var finalAcquiredDate = book.acquiredDate || existingAcquiredDate;
  var finalKindleSyncDate = pickNewerDate_(existingKindleSyncDate, book.kindleSyncDate);

  return [
    sanitizeCellText_(book.asin),
    sanitizeCellText_(book.title || existingTitle),
    sanitizeCellText_(book.authors || existingAuthors),
    finalOrigin,
    finalLoanStatus,
    finalReadingStatus,
    finalPercent,
    sanitizeCellText_(finalAcquiredDate),
    sanitizeCellText_(finalKindleSyncDate),
    nowIso
  ];
}

/**
 * Computes Reading Status strictly from percent (0..1) and Amazon read flag:
 *   - Finished: >= 95% (0.95) or isRead flag
 *   - Reading:  > 0% and < 95%
 *   - Unread:   0%
 */
function computeReadingStatus_(percentFraction, isRead) {
  if (isRead || percentFraction >= 0.95) {
    return 'Finished';
  }
  if (percentFraction > 0) {
    return 'Reading';
  }
  return 'Unread';
}

/**
 * Compares sync-owned data columns A:I (indices 0..8), ignoring column J
 * (Last Sheet Sync timestamp), to determine whether a row truly changed.
 */
function areSyncContentColumnsEqual_(existingRow, nextRow) {
  for (var c = 0; c < 9; c++) {
    if (c === 6) {
      var p1 = parseExistingSheetPercent_(existingRow[6]);
      var p2 = parseExistingSheetPercent_(nextRow[6]);
      if (Math.abs(p1 - p2) > 0.00005) {
        return false;
      }
    } else if (c === 7) {
      if (normalizeDateOnly_(existingRow[7]) !== normalizeDateOnly_(nextRow[7])) {
        return false;
      }
    } else if (c === 8) {
      if (!areTimestampsEquivalent_(existingRow[8], nextRow[8])) {
        return false;
      }
    } else {
      if (stripFormulaQuote_(existingRow[c]) !== stripFormulaQuote_(nextRow[c])) {
        return false;
      }
    }
  }
  return true;
}

// ============================================================================
// Sync Map & Counting Helpers
// ============================================================================

/**
 * Builds { syncMap: { [asin]: kindleSyncDate }, percentMap: { [asin]: percentRead } }
 * for delta-sync optimization in Stage 2 of the extension.
 */
function buildSyncMap_(sheet) {
  var syncMap = {};
  var percentMap = {};
  var lastRow = sheet.getLastRow();

  if (lastRow < 2) {
    return { syncMap: syncMap, percentMap: percentMap };
  }

  var rows = sheet.getRange(2, 1, lastRow - 1, SYNC_COLUMN_COUNT).getValues();
  for (var i = 0; i < rows.length; i++) {
    var asin = normalizeAsin_(rows[i][0]);
    if (!asin || isManualAsin_(asin)) {
      continue;
    }
    syncMap[asin] = normalizeDateString_(rows[i][8]);
    var rawPct = rows[i][6];
    percentMap[asin] = (rawPct === '' || rawPct === null || rawPct === undefined)
      ? null
      : parseExistingSheetPercent_(rawPct);
  }

  return { syncMap: syncMap, percentMap: percentMap };
}

/**
 * Counts synced Amazon books and manual rows in the Library tab.
 */
function countSheetBooks_(sheet) {
  var lastRow = sheet.getLastRow();
  var bookCount = 0;
  var manualCount = 0;

  if (lastRow < 2) {
    return { bookCount: 0, manualCount: 0 };
  }

  var rows = sheet.getRange(2, 1, lastRow - 1, SYNC_COLUMN_COUNT).getValues();
  for (var i = 0; i < rows.length; i++) {
    var asin = normalizeAsin_(rows[i][0]);
    if (isManualAsin_(asin)) {
      if (asin !== '' || hasAnyRowContent_(rows[i])) {
        manualCount++;
      }
    } else {
      bookCount++;
    }
  }

  return { bookCount: bookCount, manualCount: manualCount };
}

// ============================================================================
// Validation & Normalization Utilities
// ============================================================================

function validateToken_(providedToken) {
  if (isAuthRateLimited_()) {
    return 'Too many failed authorization attempts. Please wait a few minutes and try again.';
  }

  var storedToken = PropertiesService.getScriptProperties().getProperty(SECRET_TOKEN_PROP_KEY);
  if (!storedToken) {
    return 'Secret Token is not initialized. In Google Sheets, click Kindle Sync -> Initialize / Setup Sheet.';
  }
  if (!providedToken || typeof providedToken !== 'string') {
    recordAuthFailure_();
    return 'Unauthorized: missing secret token.';
  }
  if (!constantTimeEquals_(String(providedToken).trim(), String(storedToken).trim())) {
    recordAuthFailure_();
    return 'Unauthorized: invalid secret token.';
  }
  resetAuthFailures_();
  return null;
}

function getScriptCacheSafe_() {
  try {
    if (typeof CacheService !== 'undefined' && CacheService.getScriptCache) {
      return CacheService.getScriptCache();
    }
  } catch (e) {
    // Cache unavailable in minimal environments
  }
  return null;
}

function isAuthRateLimited_() {
  var cache = getScriptCacheSafe_();
  if (!cache) return false;
  var count = Number(cache.get(AUTH_FAIL_CACHE_KEY) || 0);
  return !isNaN(count) && count >= MAX_FAILED_AUTH_ATTEMPTS;
}

function recordAuthFailure_() {
  var cache = getScriptCacheSafe_();
  if (!cache) return;
  var count = Number(cache.get(AUTH_FAIL_CACHE_KEY) || 0);
  var next = (isNaN(count) ? 0 : count) + 1;
  cache.put(AUTH_FAIL_CACHE_KEY, String(next), AUTH_RATE_LIMIT_WINDOW_SEC);
}

function resetAuthFailures_() {
  var cache = getScriptCacheSafe_();
  if (!cache) return;
  if (typeof cache.remove === 'function') {
    cache.remove(AUTH_FAIL_CACHE_KEY);
  }
}

/**
 * Neutralizes spreadsheet formula injection (CWE-1236): prefixes any text cell
 * beginning with =, +, -, @, tab, or carriage return with a literal single quote.
 */
function sanitizeCellText_(val) {
  var str = String(val == null ? '' : val).trim();
  if (!str) return '';
  var first = str.charAt(0);
  if (first === '=' || first === '+' || first === '-' || first === '@' || first === '\t' || first === '\r') {
    return "'" + str;
  }
  return str;
}

function stripFormulaQuote_(val) {
  var str = String(val == null ? '' : val).trim();
  if (str.length > 1 && str.charAt(0) === "'") {
    var second = str.charAt(1);
    if (second === '=' || second === '+' || second === '-' || second === '@') {
      return str.substring(1);
    }
  }
  return str;
}

function normalizeDateOnly_(val) {
  if (val === null || val === undefined || val === '') {
    return '';
  }
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    var y = val.getFullYear();
    var m = val.getMonth() + 1;
    var d = val.getDate();
    return y + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d);
  }
  var str = String(val).trim();
  var isoDateMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoDateMatch) {
    return isoDateMatch[1];
  }
  return str;
}

function areTimestampsEquivalent_(a, b) {
  var sA = normalizeDateString_(a);
  var sB = normalizeDateString_(b);
  if (sA === sB) return true;
  if (!sA || !sB) return false;
  var tA = Date.parse(sA);
  var tB = Date.parse(sB);
  if (!isNaN(tA) && !isNaN(tB)) {
    return Math.abs(tA - tB) < 1000;
  }
  return false;
}

function constantTimeEquals_(a, b) {
  var len = Math.max(a.length, b.length);
  var diff = a.length ^ b.length;
  for (var i = 0; i < len; i++) {
    var ca = i < a.length ? a.charCodeAt(i) : 0;
    var cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= (ca ^ cb);
  }
  return diff === 0;
}

function normalizeAsin_(val) {
  if (val === null || val === undefined) {
    return '';
  }
  return String(val).trim();
}

function isManualAsin_(asin) {
  if (!asin) {
    return true;
  }
  return asin.toUpperCase().indexOf('MANUAL-') === 0;
}

function hasAnyRowContent_(row) {
  for (var i = 0; i < row.length; i++) {
    if (row[i] !== '' && row[i] !== null && row[i] !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a numeric fraction in [0, 1] from an incoming book object, or null if absent.
 * Accepts either `percentRead` (0..1) or `percentageRead` (0..100).
 */
function extractPercentFraction_(raw) {
  if (raw.percentRead !== undefined && raw.percentRead !== null && raw.percentRead !== '') {
    var pr = Number(raw.percentRead);
    if (!isNaN(pr) && isFinite(pr)) {
      // Defensive: if caller accidentally passed > 1 (e.g. 65 instead of 0.65), scale down
      var scaled = pr > 1 ? pr / 100 : pr;
      return clampPercentFraction_(scaled);
    }
  }

  if (raw.percentageRead !== undefined && raw.percentageRead !== null && raw.percentageRead !== '') {
    var pct = Number(raw.percentageRead);
    if (!isNaN(pct) && isFinite(pct)) {
      return clampPercentFraction_(pct / 100);
    }
  }

  return null;
}

function parseExistingSheetPercent_(val) {
  if (val === '' || val === null || val === undefined) {
    return 0;
  }
  var num = Number(val);
  if (isNaN(num) || !isFinite(num)) {
    return 0;
  }
  if (num > 1) {
    num = num / 100;
  }
  return clampPercentFraction_(num);
}

function clampPercentFraction_(val) {
  var clamped = Math.max(0, Math.min(1, val));
  return Math.round(clamped * 10000) / 10000;
}

function normalizeOrigin_(origin) {
  var str = String(origin || '').trim();
  if (ALLOWED_ORIGINS[str]) {
    return str;
  }
  var upper = str.toUpperCase();
  if (upper.indexOf('LIBRARY') !== -1 || upper.indexOf('OVERDRIVE') !== -1 || upper.indexOf('LIBBY') !== -1) {
    return 'Library Loan';
  }
  if (upper.indexOf('UNLIMITED') !== -1 || upper === 'KU') {
    return 'Kindle Unlimited';
  }
  if (upper.indexOf('PRIME') !== -1) {
    return 'Prime Reading';
  }
  if (upper.indexOf('SAMPLE') !== -1) {
    return 'Sample';
  }
  if (upper.indexOf('DOC') !== -1 || upper === 'PDOC') {
    return 'Document';
  }
  if (upper === 'MANUAL') {
    return 'Manual';
  }
  return 'Purchase';
}

function normalizeLoanStatus_(loanStatus, origin) {
  var str = String(loanStatus || '').trim();
  if (ALLOWED_LOAN_STATUSES[str]) {
    return str;
  }
  if (origin === 'Manual') {
    return 'Manual';
  }
  if (origin === 'Library Loan' || origin === 'Kindle Unlimited' || origin === 'Prime Reading') {
    return 'Active Loan';
  }
  return 'Owned';
}

function normalizeDateString_(val) {
  if (val === null || val === undefined || val === '') {
    return '';
  }
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return val.toISOString();
  }
  return String(val).trim();
}

function pickNewerDate_(dateA, dateB) {
  if (!dateA) return dateB || '';
  if (!dateB) return dateA || '';
  var tA = Date.parse(dateA);
  var tB = Date.parse(dateB);
  if (!isNaN(tA) && !isNaN(tB)) {
    return tB >= tA ? dateB : dateA;
  }
  return dateB || dateA;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
