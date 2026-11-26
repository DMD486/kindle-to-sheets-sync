/**
 * 3-Stage Amazon Kindle Library Extractor (Browser Fetch Client)
 *
 * All Amazon requests execute inside the user's authenticated browser session
 * (`credentials: "include"`). No passwords, no external proxies, no Node.js packages.
 */

import {
  computePercentageRead,
  extractCsrfTokenFromHtml,
  isAllowedMetadataUrl,
  parseKindleSearchPage,
  parseMycdOwnershipResponse,
  parseStartReadingResponse,
  parseYJMetadata,
  shouldLookupProgress
} from './parsers.js';

const MAX_SEARCH_PAGES = 500;
const MAX_MYCD_PAGES = 250;
const STAGE2_CONCURRENCY = 2;
const STAGE2_BASE_DELAY_MS = 350;
const STAGE2_JITTER_MS = 150;
const MAX_BACKOFF_RETRIES = 3;

export class AmazonAuthError extends Error {
  constructor(message, loginUrl) {
    super(message);
    this.name = 'AmazonAuthError';
    this.loginUrl = loginUrl;
  }
}

export class SyncCancelledError extends Error {
  constructor() {
    super('Sync cancelled by user.');
    this.name = 'SyncCancelledError';
  }
}

function checkAborted(signal) {
  if (signal?.aborted) {
    throw new SyncCancelledError();
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SyncCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SyncCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isSignInUrl(url) {
  return /\/ap\/signin|\/signin|\/ap\/cvf|\/ap\/mfa/i.test(String(url || ''));
}

/**
 * Lightweight check verifying whether the user is currently signed into
 * Kindle Cloud Reader (`read.<domain>`), using existing browser cookies.
 */
export async function checkAmazonLogin(domain = 'amazon.com') {
  const loginUrl = `https://read.${domain}`;
  const url = `${loginUrl}/kindle-library/search?query=&libraryType=BOOKS&sortType=recency&resourceType=EBOOK&querySize=1`;

  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      cache: 'no-store',
      headers: {
        Accept: 'application/json, text/plain, */*'
      }
    });

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (
      response.status === 401 ||
      response.status === 403 ||
      (response.redirected && isSignInUrl(response.url)) ||
      contentType.includes('text/html')
    ) {
      return {
        signedIn: false,
        domain,
        loginUrl,
        reason: `Not signed in on read.${domain}`
      };
    }

    if (!response.ok) {
      return {
        signedIn: false,
        domain,
        loginUrl,
        reason: `read.${domain} returned HTTP ${response.status}`
      };
    }

    const json = await response.json().catch(() => null);
    if (!json || typeof json !== 'object') {
      return {
        signedIn: false,
        domain,
        loginUrl,
        reason: `Unexpected response from read.${domain} (sign in required)`
      };
    }

    return {
      signedIn: true,
      domain,
      loginUrl
    };
  } catch (err) {
    return {
      signedIn: false,
      domain,
      loginUrl,
      reason: err?.message || `Could not reach read.${domain}`
    };
  }
}

/**
 * Performs fetch() with exponential backoff on HTTP 429 / 503.
 */
async function fetchWithBackoff(url, fetchOptions = {}, { signal, log } = {}) {
  let attempt = 0;

  while (true) {
    checkAborted(signal);
    const response = await fetch(url, { ...fetchOptions, signal });

    if ((response.status === 429 || response.status === 503) && attempt < MAX_BACKOFF_RETRIES) {
      attempt++;
      const retryAfterSec = Number(response.headers.get('Retry-After'));
      const baseMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec * 1000
        : Math.pow(2, attempt - 1) * 1000;
      const delayMs = baseMs + Math.floor(Math.random() * 400);
      log?.('warn', 'network', `HTTP ${response.status} received; backing off ${delayMs}ms (retry ${attempt}/${MAX_BACKOFF_RETRIES})`);
      await sleep(delayMs, signal);
      continue;
    }

    return response;
  }
}

/**
 * Stage 1 — Active Library Pagination (`read.<domain>/kindle-library/search`)
 */
export async function fetchStage1Library(domain = 'amazon.com', { signal, onProgress, log } = {}) {
  const loginUrl = `https://read.${domain}`;
  const baseUrl = `${loginUrl}/kindle-library/search?query=&libraryType=BOOKS&sortType=recency&resourceType=EBOOK&querySize=50`;

  const books = [];
  const seenTokens = new Set();
  let paginationToken = null;
  let page = 0;

  onProgress?.({
    stage: 'auth',
    message: 'Checking Amazon login...',
    percent: 5
  });

  while (page < MAX_SEARCH_PAGES) {
    checkAborted(signal);
    page++;

    const url = paginationToken
      ? `${baseUrl}&paginationToken=${encodeURIComponent(paginationToken)}`
      : baseUrl;

    const response = await fetchWithBackoff(
      url,
      {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          Accept: 'application/json, text/plain, */*'
        }
      },
      { signal, log }
    );

    if (response.status === 401 || response.status === 403 || (response.redirected && isSignInUrl(response.url))) {
      throw new AmazonAuthError(
        `Please sign in to Kindle Cloud Reader (${loginUrl}) in your browser, then try syncing again.`,
        loginUrl
      );
    }

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok) {
      throw new Error(`Kindle library request failed with HTTP ${response.status}.`);
    }

    if (contentType.includes('text/html')) {
      throw new AmazonAuthError(
        `Your Amazon session has expired or you are signed out. Open ${loginUrl}, sign in, and click Sync again.`,
        loginUrl
      );
    }

    let json;
    try {
      json = await response.json();
    } catch {
      throw new AmazonAuthError(
        `Amazon returned an unexpected response (usually means you need to sign in at ${loginUrl}).`,
        loginUrl
      );
    }

    const parsed = parseKindleSearchPage(json);
    books.push(...parsed.items);

    log?.('info', 'stage1', `Fetched library page ${page}: +${parsed.items.length} books (total ${books.length})`);
    onProgress?.({
      stage: 'stage1',
      message: `Fetching library (${books.length} books)...`,
      percent: Math.min(30, 8 + page * 3)
    });

    if (!parsed.paginationToken || seenTokens.has(parsed.paginationToken)) {
      break;
    }
    seenTokens.add(parsed.paginationToken);
    paginationToken = parsed.paginationToken;

    await sleep(150 + Math.floor(Math.random() * 100), signal);
  }

  return books;
}

/**
 * Reads the user's active Amazon `session-id` cookie so Stage 2 API requests can
 * include the required `x-amzn-sessionid` anti-CSRF header.
 */
async function getAmazonSessionIdCookie(domain, log) {
  if (!globalThis.chrome?.cookies?.get) return null;
  try {
    const readCookie = await chrome.cookies.get({
      url: `https://read.${domain}/`,
      name: 'session-id'
    });
    if (readCookie?.value) return readCookie.value;

    const wwwCookie = await chrome.cookies.get({
      url: `https://www.${domain}/`,
      name: 'session-id'
    });
    return wwwCookie?.value || null;
  } catch (err) {
    log?.('warn', 'stage2', `Could not read session-id cookie: ${err?.message || err}`);
    return null;
  }
}

/**
 * Extracts a short, safe error snippet from a failed Amazon API response for diagnostics.
 */
async function readSafeErrorSnippet(response) {
  try {
    const text = await response.text();
    const compact = String(text || '').replace(/\s+/g, ' ').trim();
    return compact.slice(0, 180);
  } catch {
    return '';
  }
}

/**
 * Device session token bootstrap for read.amazon.com web reader API.
 * Calls /service/web/register/getDeviceToken using Amazon's Kindle Cloud Reader
 * deviceType (A2CTZ977SKFQZY) + `x-amzn-sessionid` header to obtain
 * `x-adp-session-token` required by /service/mobile/reader/startReading.
 */
async function tryFetchDeviceSessionToken(domain, sessionId, { signal, log } = {}) {
  const candidateDeviceTypes = ['A2CTZ977SKFQZY'];

  for (const deviceType of candidateDeviceTypes) {
    try {
      const url = `https://read.${domain}/service/web/register/getDeviceToken?serialNumber=${encodeURIComponent(deviceType)}&deviceType=${encodeURIComponent(deviceType)}`;
      const headers = {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest'
      };
      if (sessionId) {
        headers['x-amzn-sessionid'] = sessionId;
      }

      const response = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers,
        signal
      });

      if (!response.ok) {
        const snippet = await readSafeErrorSnippet(response);
        log?.(
          'warn',
          'stage2',
          `getDeviceToken (${deviceType}) returned HTTP ${response.status} (hasSessionId=${Boolean(sessionId)}, body="${snippet}").`
        );
        continue;
      }

      const data = await response.json().catch(() => null);
      const token =
        data?.deviceSessionToken ||
        data?.xAdpSessionToken ||
        data?.adpSessionToken ||
        data?.token ||
        null;
      if (token) {
        log?.('info', 'stage2', `Acquired Kindle Cloud Reader deviceSessionToken (hasSessionId=${Boolean(sessionId)}).`);
        return token;
      }

      const keys = data && typeof data === 'object' ? Object.keys(data).join(',') : 'none';
      log?.('warn', 'stage2', `getDeviceToken 200 OK but no token field found (keys: ${keys}).`);
    } catch (err) {
      if (err instanceof SyncCancelledError) throw err;
      log?.('warn', 'stage2', `getDeviceToken request failed: ${err?.message || err}`);
    }
  }

  return null;
}

/**
 * Fetches YJmetadata.jsonp from pre-signed S3 / CloudFront URL.
 */
async function fetchMetadataJsonp(metadataUrl, { signal, log } = {}) {
  if (!metadataUrl) return { startPosition: null, endPosition: null };
  if (!isAllowedMetadataUrl(metadataUrl)) {
    log?.('warn', 'stage2', 'Blocked unexpected metadataUrl host outside Amazon/AWS CDN allowlist.');
    return { startPosition: null, endPosition: null };
  }

  try {
    // S3 pre-signed URLs reject cookies; credentials: 'omit' + S3 host_permissions allows reading YJmetadata.jsonp
    const res = await fetchWithBackoff(
      metadataUrl,
      {
        method: 'GET',
        credentials: 'omit'
      },
      { signal, log }
    );
    if (!res.ok) {
      let host = 'unknown';
      try { host = new URL(metadataUrl).hostname; } catch {}
      log?.('warn', 'stage2', `metadataUrl (${host}) returned HTTP ${res.status}.`);
      return { startPosition: null, endPosition: null };
    }
    const text = await res.text();
    return parseYJMetadata(text);
  } catch (err) {
    if (err instanceof SyncCancelledError) throw err;
    let host = 'unknown';
    try { host = new URL(metadataUrl).hostname; } catch {}
    log?.('warn', 'stage2', `Could not fetch metadataUrl (host=${host}): ${err?.message || err}`);
    return { startPosition: null, endPosition: null };
  }
}

/**
 * Stage 2 — Accurate Reading Percentage (Delta-Synced, Throttled Worker Pool)
 */
export async function fetchStage2Progress(
  domain = 'amazon.com',
  books = [],
  { syncMap = {}, percentMap = {}, forceFullResync = false } = {},
  { signal, onProgress, log } = {}
) {
  const candidates = books.filter((book) =>
    shouldLookupProgress(book, syncMap, percentMap, forceFullResync)
  );

  const totalCandidates = candidates.length;
  const totalBooks = books.length;
  const warnings = [];

  log?.(
    'info',
    'stage2',
    `Delta-sync selected ${totalCandidates}/${totalBooks} books for progress lookup (forceFullResync=${forceFullResync}).`
  );

  if (totalCandidates === 0) {
    onProgress?.({
      stage: 'stage2',
      message: `Reading progress up to date (0/${totalBooks} needed lookup).`,
      percent: 70
    });
    return { books, checkedCount: 0, updatedCount: 0, warnings };
  }

  const sessionId = await getAmazonSessionIdCookie(domain, log);
  let deviceSessionToken = await tryFetchDeviceSessionToken(domain, sessionId, { signal, log });
  let retriedDeviceToken = false;
  let stage2Aborted = false;
  let nextIndex = 0;
  let completedCount = 0;
  let updatedCount = 0;
  let consecutiveFailures = 0;
  let lastErrorStatus = null;

  async function requestStartReading(asin) {
    // Kindle Cloud Reader uses /service/mobile/reader/startReading (not /service/web/...)
    const startUrl = `https://read.${domain}/service/mobile/reader/startReading?asin=${encodeURIComponent(asin)}&clientVersion=20000100`;
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest'
    };
    if (sessionId) {
      headers['x-amzn-sessionid'] = sessionId;
    }
    if (deviceSessionToken) {
      headers['x-adp-session-token'] = deviceSessionToken;
    }

    return fetchWithBackoff(
      startUrl,
      {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers
      },
      { signal, log }
    );
  }

  async function worker() {
    while (true) {
      checkAborted(signal);
      if (stage2Aborted) return;

      const current = nextIndex++;
      if (current >= totalCandidates) return;

      const book = candidates[current];

      // Throttle with 350ms + random jitter between lookups
      if (current > 0) {
        const delayMs = STAGE2_BASE_DELAY_MS + Math.floor(Math.random() * STAGE2_JITTER_MS);
        await sleep(delayMs, signal);
        if (stage2Aborted) return;
      }

      try {
        let res = await requestStartReading(book.asin);

        // If 401/403 on first attempt, refresh deviceSessionToken once and retry this book
        if ((res.status === 401 || res.status === 403) && !retriedDeviceToken) {
          retriedDeviceToken = true;
          log?.(
            'warn',
            'stage2',
            `startReading returned HTTP ${res.status} for ${book.asin}; refreshing deviceSessionToken and retrying once.`
          );
          const refreshed = await tryFetchDeviceSessionToken(domain, sessionId, { signal, log });
          if (refreshed) {
            deviceSessionToken = refreshed;
            res = await requestStartReading(book.asin);
          }
        }

        const contentType = String(res.headers.get('content-type') || '').toLowerCase();
        const isAuthRejection =
          res.status === 401 ||
          res.status === 403 ||
          (res.redirected && isSignInUrl(res.url)) ||
          contentType.includes('text/html');

        if (res.ok && !isAuthRejection) {
          const data = await res.json().catch(() => null);
          const details = parseStartReadingResponse(data);

          let startPos = details.startPosition;
          let endPos = details.endPosition;

          if ((endPos === null || endPos <= 0) && details.metadataUrl && details.position !== null) {
            const meta = await fetchMetadataJsonp(details.metadataUrl, { signal, log });
            startPos = meta.startPosition ?? startPos;
            endPos = meta.endPosition ?? endPos;
          }

          const computedPct = computePercentageRead({
            position: details.position,
            startPosition: startPos,
            endPosition: endPos,
            directPercentage: details.directPercentage
          });

          book.percentageRead = computedPct;
          if (details.syncDate) {
            book.kindleSyncDate = details.syncDate;
          }
          if (details.isRead || computedPct >= 95) {
            book.isRead = true;
          }
          updatedCount++;
          consecutiveFailures = 0;
        } else {
          // Non-fatal: Stage 1 already confirmed Amazon login, so never abort the whole sync
          // if a specific book (PDOC/sample/comic) or progress endpoint returns 401/403/404.
          consecutiveFailures++;
          lastErrorStatus = res.status;
          const bodySnippet = consecutiveFailures <= 2 ? await readSafeErrorSnippet(res) : '';
          log?.(
            'warn',
            'stage2',
            `Progress lookup skipped for ${book.asin}: HTTP ${res.status} (redirected=${res.redirected}, contentType=${contentType || 'none'}, hasDeviceToken=${Boolean(deviceSessionToken)}, hasSessionId=${Boolean(sessionId)}${bodySnippet ? `, body="${bodySnippet}"` : ''})`
          );
        }
      } catch (err) {
        if (err instanceof SyncCancelledError) {
          throw err;
        }
        consecutiveFailures++;
        log?.('warn', 'stage2', `Progress lookup failed for ${book.asin}: ${err?.message || err}`);
      }

      completedCount++;
      const pctProgress = 30 + Math.round((completedCount / totalCandidates) * 40);
      onProgress?.({
        stage: 'stage2',
        message: `Checking reading progress (${completedCount}/${totalCandidates} checked)...`,
        percent: pctProgress
      });

      // If Amazon rejects 6 consecutive books with 0 successes, stop Stage 2 early and warn ONCE
      if (consecutiveFailures >= 6 && updatedCount === 0 && !stage2Aborted) {
        stage2Aborted = true;
        const statusNote = lastErrorStatus ? ` (HTTP ${lastErrorStatus})` : '';
        warnings.push(
          `Amazon declined reading-progress lookups${statusNote}. Your Kindle library and returned library loans were still synced—try opening any book once on read.${domain} and re-syncing.`
        );
        return;
      }
    }
  }

  const workerCount = Math.min(STAGE2_CONCURRENCY, totalCandidates);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const withProgress = candidates.filter((b) => typeof b.percentageRead === 'number' && b.percentageRead > 0).length;
  log?.('info', 'stage2', `Stage 2 complete: checked=${completedCount}, updated=${updatedCount}, withProgress=${withProgress}.`);

  return { books, checkedCount: completedCount, updatedCount, warnings };
}

/**
 * Stage 3 — Historical & Returned Library Loans (`www.<domain>/hz/mycd/digital-console/ajax`)
 * Always non-fatal: returns `{ books, warning }` so Stage 1/2 still succeeds on failure.
 */
export async function fetchStage3MycdLoans(domain = 'amazon.com', { signal, onProgress, log } = {}) {
  onProgress?.({
    stage: 'stage3',
    message: 'Checking library loan history...',
    percent: 74
  });

  try {
    checkAborted(signal);
    const mycdPageUrl = `https://www.${domain}/hz/mycd/digital-console/contentlist/booksAll/dateDsc/`;
    const pageRes = await fetchWithBackoff(
      mycdPageUrl,
      {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          Accept: 'text/html,application/xhtml+xml'
        }
      },
      { signal, log }
    );

    if (pageRes.status === 401 || pageRes.status === 403 || (pageRes.redirected && isSignInUrl(pageRes.url))) {
      const warning = `Could not check returned library loans because you are not signed in on www.${domain}. Your active Kindle library was still synced.`;
      log?.('warn', 'stage3', warning);
      return { books: [], warning };
    }

    if (!pageRes.ok) {
      const warning = `Amazon Content Library returned HTTP ${pageRes.status}. Active Kindle books were still synced, but returned library loans could not be checked.`;
      log?.('warn', 'stage3', warning);
      return { books: [], warning };
    }

    const html = await pageRes.text();
    const csrfToken = extractCsrfTokenFromHtml(html);
    if (!csrfToken) {
      const warning = `Amazon Content Library did not expose a session token (Amazon may have updated the MYCD page). Active Kindle books were still synced.`;
      log?.('warn', 'stage3', warning);
      return { books: [], warning };
    }

    const ajaxUrl = `https://www.${domain}/hz/mycd/digital-console/ajax`;
    const allItems = [];
    const batchSize = 100;
    let startIndex = 0;
    let page = 0;

    while (page < MAX_MYCD_PAGES) {
      checkAborted(signal);
      page++;

      const activityInput = {
        contentType: 'Ebook',
        contentCategoryReference: 'booksAll',
        itemStatusList: ['Active', 'Expired'],
        originTypes: ['PublicLibraryLending', 'Purchase'],
        fetchCriteria: {
          sortOrder: 'DESCENDING',
          sortIndex: 'DATE',
          startIndex,
          batchSize,
          totalContentCount: -1
        },
        surfaceType: 'Desktop'
      };

      const body = new URLSearchParams({
        activity: 'GetContentOwnershipData',
        activityInput: JSON.stringify(activityInput),
        csrfToken
      });

      const ajaxRes = await fetchWithBackoff(
        ajaxUrl,
        {
          method: 'POST',
          credentials: 'include',
          redirect: 'follow',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest'
          },
          body: body.toString()
        },
        { signal, log }
      );

      if (!ajaxRes.ok) {
        const warning = `Library history lookup stopped at page ${page} (HTTP ${ajaxRes.status}). Active Kindle books were still synced.`;
        log?.('warn', 'stage3', warning);
        return { books: allItems, warning };
      }

      const json = await ajaxRes.json().catch(() => null);
      if (!json || json.success === false) {
        const warning = 'Amazon declined the Content Library history request. Active Kindle books were still synced.';
        log?.('warn', 'stage3', warning);
        return { books: allItems, warning };
      }

      const parsed = parseMycdOwnershipResponse(json);
      allItems.push(...parsed.items);

      log?.('info', 'stage3', `MYCD page ${page}: +${parsed.items.length} records (total ${allItems.length})`);
      onProgress?.({
        stage: 'stage3',
        message: `Checking library loan history (${allItems.length} records)...`,
        percent: Math.min(84, 74 + page * 2)
      });

      if (!parsed.hasMore || parsed.items.length < batchSize) {
        break;
      }

      startIndex += parsed.items.length;
      await sleep(250 + Math.floor(Math.random() * 150), signal);
    }

    return { books: allItems, warning: null };
  } catch (err) {
    if (err instanceof SyncCancelledError) throw err;
    const warning = `Returned library loan check skipped (${err?.message || 'unexpected error'}). Your active Kindle library was still synced.`;
    log?.('warn', 'stage3', warning);
    return { books: [], warning };
  }
}
