/**
 * Google Apps Script Web App HTTP Client.
 *
 * Enforces GAS compatibility & security constraints:
 *   - Uses `Content-Type: text/plain` on POST (no CORS OPTIONS preflight 405).
 *   - Sends the shared secret token strictly inside the POST JSON body for ping,
 *     syncMap, and sync (never in URL query strings, avoiding proxy/history exposure),
 *     with automatic backward-compatible fallback to GET for older v1.0.0 Code.gs.
 *   - Never sends an `Authorization` header and never uses reserved GAS params `c` or `sid`.
 *   - Always sets `redirect: "follow"` to traverse the script.googleusercontent.com 302 redirect.
 */

import { validateWebAppUrl } from './parsers.js';

const DEFAULT_BATCH_SIZE = 200;

async function parseGasJsonResponse(response) {
  const text = await response.text();
  const trimmed = text.trim();

  // Detect Google sign-in / permission HTML page when deployment access isn't "Anyone"
  if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html') || trimmed.includes('accounts.google.com')) {
    throw new Error(
      'Google Apps Script returned a sign-in or error page instead of JSON. ' +
      'Make sure your Web App is deployed with "Who has access: Anyone" and that you copied the /exec URL.'
    );
  }

  let data;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new Error(`Unexpected response from Google Apps Script (HTTP ${response.status}). Check your Web App URL.`);
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Google Apps Script returned an empty response.');
  }

  if (data.ok === false) {
    throw new Error(data.error || 'Google Apps Script rejected the request.');
  }

  return data;
}

/**
 * Helper to invoke read actions (`ping` / `syncMap`) via POST JSON body first
 * so the Secret Token never appears in URL query parameters. Automatically falls
 * back to GET if the user is still running v1.0.0 Code.gs.
 */
async function postReadActionWithLegacyFallback(cleanUrl, cleanToken, action, { signal } = {}) {
  const postResponse = await fetch(cleanUrl, {
    method: 'POST',
    redirect: 'follow',
    cache: 'no-store',
    headers: {
      'Content-Type': 'text/plain'
    },
    body: JSON.stringify({
      token: cleanToken,
      action
    }),
    signal
  });

  if (!postResponse.ok) {
    throw new Error(`Google Apps Script returned HTTP ${postResponse.status}. Verify your Web App URL and deployment settings.`);
  }

  try {
    return await parseGasJsonResponse(postResponse);
  } catch (err) {
    // Backward compatibility with v1.0.0 Code.gs (which required a "books" array in doPost)
    if (String(err?.message || '').includes('must include a "books" array')) {
      const legacyUrl = new URL(cleanUrl);
      legacyUrl.searchParams.set('action', action);
      legacyUrl.searchParams.set('token', cleanToken);

      const getResponse = await fetch(legacyUrl.toString(), {
        method: 'GET',
        redirect: 'follow',
        cache: 'no-store',
        signal
      });
      if (!getResponse.ok) {
        throw new Error(`Google Apps Script returned HTTP ${getResponse.status}.`);
      }
      return parseGasJsonResponse(getResponse);
    }
    throw err;
  }
}

/**
 * Tests connectivity and token validity via POST `{ token, action: "ping" }`.
 */
export async function testConnection(webAppUrl, token) {
  const check = validateWebAppUrl(webAppUrl);
  if (!check.valid) {
    throw new Error(check.error);
  }
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    throw new Error('Please paste your Secret Token from Google Sheets (Kindle Sync -> Show Connection Details).');
  }

  return postReadActionWithLegacyFallback(check.url, cleanToken, 'ping');
}

/**
 * Fetches { syncMap: { [asin]: kindleSyncDate }, percentMap: { [asin]: percentRead } }
 * before Stage 2 so unchanged books skip per-book progress lookups.
 */
export async function fetchSyncMap(webAppUrl, token, { signal } = {}) {
  const check = validateWebAppUrl(webAppUrl);
  if (!check.valid) {
    throw new Error(check.error);
  }

  const data = await postReadActionWithLegacyFallback(
    check.url,
    String(token || '').trim(),
    'syncMap',
    { signal }
  );
  return {
    syncMap: data.syncMap || {},
    percentMap: data.percentMap || {}
  };
}

/**
 * Uploads books to the user's Google Sheet in safe batches (default 200 books/POST).
 */
export async function pushBooksInBatches(
  webAppUrl,
  token,
  books,
  { batchSize = DEFAULT_BATCH_SIZE, forceResetProgress = false, signal, onBatchProgress, log } = {}
) {
  const check = validateWebAppUrl(webAppUrl);
  if (!check.valid) {
    throw new Error(check.error);
  }

  const cleanToken = String(token || '').trim();
  const totalBooks = books.length;
  const totalBatches = Math.max(1, Math.ceil(totalBooks / batchSize));

  const totals = {
    added: 0,
    updated: 0,
    unchanged: 0,
    manualRowsPreserved: 0,
    skippedInvalid: 0,
    syncedAt: new Date().toISOString()
  };

  if (totalBooks === 0) {
    return totals;
  }

  for (let b = 0; b < totalBatches; b++) {
    if (signal?.aborted) {
      throw new Error('Sync cancelled by user.');
    }

    const start = b * batchSize;
    const chunk = books.slice(start, start + batchSize);

    onBatchProgress?.({
      batchIndex: b + 1,
      totalBatches,
      sentCount: start,
      totalBooks
    });

    const response = await fetch(check.url, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain'
      },
      body: JSON.stringify({
        token: cleanToken,
        action: 'sync',
        books: chunk,
        forceResetProgress: Boolean(forceResetProgress)
      }),
      signal
    });

    if (!response.ok) {
      throw new Error(`Google Sheet upload failed on batch ${b + 1}/${totalBatches} (HTTP ${response.status}).`);
    }

    const result = await parseGasJsonResponse(response);
    totals.added += Number(result.added || 0);
    totals.updated += Number(result.updated || 0);
    totals.unchanged += Number(result.unchanged || 0);
    totals.manualRowsPreserved = Number(result.manualRowsPreserved || totals.manualRowsPreserved);
    totals.skippedInvalid += Number(result.skippedInvalid || 0);
    if (result.syncedAt) {
      totals.syncedAt = result.syncedAt;
    }

    log?.(
      'info',
      'sheets',
      `Batch ${b + 1}/${totalBatches} (${chunk.length} books): +${result.added} added, ${result.updated} updated, ${result.unchanged} unchanged.`
    );
  }

  return totals;
}
