/**
 * Pure parsers, normalizers, delta-sync helpers, CSV serializer, and log sanitizer
 * for Kindle-to-Sheets Sync.
 *
 * Kept strictly free of browser/chrome APIs so it runs identically in Chromium MV3,
 * Firefox MV3, and Node.js unit tests.
 */

export const SUPPORTED_AMAZON_DOMAINS = [
  'amazon.com',
  'amazon.co.uk',
  'amazon.ca',
  'amazon.de',
  'amazon.co.jp',
  'amazon.com.au',
  'amazon.fr',
  'amazon.es',
  'amazon.it',
  'amazon.in',
  'amazon.com.br'
];

/**
 * Normalizes an author list or author string into a clean comma-separated string.
 * Handles Kindle formats like ["Weir, Andy:"] or ["Andy Weir", "Jane Doe"].
 */
export function normalizeAuthors(rawAuthors) {
  if (!rawAuthors) return '';
  const list = Array.isArray(rawAuthors) ? rawAuthors : [rawAuthors];
  const cleaned = list
    .map((entry) => {
      if (typeof entry === 'string') {
        return entry.replace(/:+$/, '').trim();
      }
      if (entry && typeof entry === 'object') {
        return String(entry.name || entry.author || '').replace(/:+$/, '').trim();
      }
      return '';
    })
    .filter(Boolean);
  return cleaned.join(', ');
}

/**
 * Normalizes Amazon originType / resourceType codes into the Sheet Origin enum:
 * Purchase | Library Loan | Kindle Unlimited | Prime Reading | Sample | Document | Manual
 */
export function mapOriginType(rawOriginType, rawResourceType) {
  const origin = String(rawOriginType || '').toUpperCase().trim();
  const resource = String(rawResourceType || '').toUpperCase().trim();

  if (
    origin.includes('PUBLIC_LIBRARY') ||
    origin.includes('PUBLICLIBRARY') ||
    origin.includes('LIBRARY') ||
    origin.includes('OVERDRIVE') ||
    origin.includes('LIBBY')
  ) {
    return 'Library Loan';
  }
  if (origin.includes('KINDLE_UNLIMITED') || origin.includes('KINDLEUNLIMITED') || origin === 'KU' || origin === 'UNLIMITED') {
    return 'Kindle Unlimited';
  }
  if (origin.includes('PRIME')) {
    return 'Prime Reading';
  }
  if (origin.includes('SAMPLE') || resource.includes('SAMPLE')) {
    return 'Sample';
  }
  if (
    origin.includes('PERSONAL') ||
    origin.includes('PDOC') ||
    origin.includes('DOCUMENT') ||
    resource === 'PDOC' ||
    resource.includes('DOCUMENT')
  ) {
    return 'Document';
  }
  return 'Purchase';
}

/**
 * Normalizes epoch timestamps (seconds or milliseconds) or date strings to ISO-8601
 * or YYYY-MM-DD for acquired dates.
 */
export function normalizeTimestamp(raw, dateOnly = false) {
  if (raw === null || raw === undefined || raw === '') return '';

  let date = null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Heuristic: values under 1e11 are seconds since epoch; >= 1e11 are milliseconds
    const ms = raw > 0 && raw < 1e11 ? raw * 1000 : raw;
    date = new Date(ms);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^\d{10,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      const ms = trimmed.length <= 10 ? num * 1000 : num;
      date = new Date(ms);
    } else {
      date = new Date(trimmed);
    }
  }

  if (!date || Number.isNaN(date.getTime())) {
    return typeof raw === 'string' ? raw.trim() : '';
  }

  const iso = date.toISOString();
  return dateOnly ? iso.slice(0, 10) : iso;
}

/**
 * Stage 1 Parser: Parses a single page from read.amazon.com/kindle-library/search.
 */
export function parseKindleSearchPage(json) {
  const rawItems = Array.isArray(json?.itemsList)
    ? json.itemsList
    : Array.isArray(json?.items)
      ? json.items
      : [];

  const items = [];
  for (const item of rawItems) {
    const asin = String(item?.asin || '').trim();
    if (!asin) continue;

    const origin = mapOriginType(item?.originType, item?.resourceType);
    const loanStatus =
      origin === 'Library Loan' || origin === 'Kindle Unlimited' || origin === 'Prime Reading'
        ? 'Active Loan'
        : 'Owned';

    const rawPct = item?.percentageRead;
    const percentageRead =
      typeof rawPct === 'number' && Number.isFinite(rawPct)
        ? clampPercentage(rawPct)
        : 0;

    const isRead =
      item?.isRead === true ||
      String(item?.readStatus || '').toUpperCase() === 'READ' ||
      percentageRead >= 95;

    const syncDate = normalizeTimestamp(
      item?.lastPageReadData?.syncTime ??
      item?.lastPageReadData?.syncDate ??
      item?.syncDate ??
      ''
    );

    const acquiredDate = normalizeTimestamp(
      item?.acquiredDate ?? item?.purchaseDate ?? item?.acquiredTime ?? '',
      true
    );

    items.push({
      asin,
      title: String(item?.title || '').trim(),
      authors: normalizeAuthors(item?.authors),
      origin,
      loanStatus,
      percentageRead,
      isRead,
      acquiredDate,
      kindleSyncDate: syncDate,
      resourceType: String(item?.resourceType || 'EBOOK'),
      source: 'cloud_reader'
    });
  }

  const paginationToken = json?.paginationToken ? String(json.paginationToken) : null;
  const totalCount = typeof json?.totalCount === 'number' ? json.totalCount : null;

  return { items, paginationToken, totalCount };
}

/**
 * Stage 2a Parser: Parses read.amazon.com/service/web/reader/startReading JSON response.
 */
export function parseStartReadingResponse(json) {
  if (!json || typeof json !== 'object') {
    return {
      position: null,
      syncDate: '',
      metadataUrl: null,
      startPosition: null,
      endPosition: null,
      directPercentage: null,
      isRead: false
    };
  }

  const lastPage = json?.lastPageReadData || json?.readingProgress || json?.progress || {};
  const rawPosition = lastPage?.position ?? json?.position ?? null;
  const position =
    rawPosition !== null && rawPosition !== undefined && Number.isFinite(Number(rawPosition))
      ? Number(rawPosition)
      : null;

  const syncDate = normalizeTimestamp(
    lastPage?.syncTime ??
    lastPage?.syncDate ??
    lastPage?.timestamp ??
    json?.syncDate ??
    ''
  );

  const metadataUrl = typeof json?.metadataUrl === 'string' && json.metadataUrl.trim()
    ? json.metadataUrl.trim()
    : null;

  const startPosition = toFiniteNumberOrNull(json?.startPosition ?? json?.positions?.startPosition);
  const endPosition = toFiniteNumberOrNull(json?.endPosition ?? json?.positions?.endPosition);
  const directPercentage = toFiniteNumberOrNull(
    json?.percentageRead ?? lastPage?.percentageRead ?? json?.progress?.percentageRead
  );

  const isRead =
    json?.isRead === true ||
    String(json?.readStatus || '').toUpperCase() === 'READ' ||
    (directPercentage !== null && directPercentage >= 95);

  return {
    position,
    syncDate,
    metadataUrl,
    startPosition,
    endPosition,
    directPercentage,
    isRead
  };
}

/**
 * Stage 2b Parser: Safely parses YJmetadata.jsonp (e.g. `loadMetadata({...});`)
 * or raw JSON without using eval().
 */
export function parseYJMetadata(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { startPosition: null, endPosition: null };
  }

  let trimmed = rawText.trim();
  // Strip JSONP callback wrapper such as `loadMetadata({...});` or `window.loadMetadata({...})`
  const jsonpMatch = trimmed.match(/^[a-zA-Z0-9_$.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
  if (jsonpMatch) {
    trimmed = jsonpMatch[1].trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { startPosition: null, endPosition: null };
  }

  const startPosition = toFiniteNumberOrNull(
    parsed?.startPosition ?? parsed?.srl ?? parsed?.firstPosition ?? 0
  );
  const endPosition = toFiniteNumberOrNull(
    parsed?.endPosition ?? parsed?.erl ?? parsed?.lastPosition ?? parsed?.length
  );

  return { startPosition, endPosition };
}

/**
 * Computes an accurate reading percentage in [0, 100] (rounded to 1 decimal place).
 */
export function computePercentageRead({ position, startPosition, endPosition, directPercentage }) {
  if (
    typeof position === 'number' &&
    Number.isFinite(position) &&
    typeof endPosition === 'number' &&
    Number.isFinite(endPosition)
  ) {
    const start = typeof startPosition === 'number' && Number.isFinite(startPosition)
      ? startPosition
      : 0;
    const span = endPosition - start;
    if (span > 0) {
      if (position <= start) {
        return 0;
      }
      const pct = ((position - start) / span) * 100;
      return clampPercentage(pct);
    }
  }

  if (typeof directPercentage === 'number' && Number.isFinite(directPercentage)) {
    return clampPercentage(directPercentage);
  }

  return 0;
}

/**
 * Delta-Sync Optimization predicate:
 * Determines whether Stage 2 should perform a per-book progress lookup.
 *
 * Returns true if:
 *   - forceFullResync is enabled
 *   - book is new (ASIN absent from sheet syncMap)
 *   - sheet is missing a percentage value for this ASIN
 *   - sheet has no recorded Kindle Sync Date yet for this ASIN
 *   - Stage 1 reports a newer syncDate than what's stored in the sheet
 */
export function shouldLookupProgress(book, syncMap = {}, percentMap = {}, forceFullResync = false) {
  if (forceFullResync) return true;
  if (!book || !book.asin) return false;

  const asin = book.asin;
  if (!Object.prototype.hasOwnProperty.call(syncMap, asin)) {
    return true;
  }

  const existingPercent = percentMap?.[asin];
  if (existingPercent === null || existingPercent === undefined || existingPercent === '') {
    return true;
  }

  const existingSyncDate = syncMap[asin];
  if (!existingSyncDate) {
    return true;
  }

  if (book.kindleSyncDate) {
    const incomingMs = Date.parse(book.kindleSyncDate);
    const existingMs = Date.parse(existingSyncDate);
    if (!Number.isNaN(incomingMs) && !Number.isNaN(existingMs) && incomingMs > existingMs) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts the MYCD csrfToken from Amazon's Manage Your Content and Devices HTML.
 */
export function extractCsrfTokenFromHtml(html) {
  if (!html || typeof html !== 'string') return null;

  const patterns = [
    /var\s+csrfToken\s*=\s*["']([^"']+)["']/,
    /["']csrfToken["']\s*:\s*["']([^"']+)["']/,
    /csrfToken\s*=\s*["']([^"']+)["']/,
    /name=["']csrfToken["'][^>]*value=["']([^"']+)["']/i,
    /value=["']([^"']+)["'][^>]*name=["']csrfToken["']/i,
    /["']anti-csrftoken-a2z["']\s*[:=]\s*["']([^"']+)["']/i
  ];

  for (const regex of patterns) {
    const match = html.match(regex);
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  return null;
}

/**
 * Stage 3 Parser: Parses Amazon MYCD GetContentOwnershipData response.
 * Supports both modern digital-console (`GetContentOwnershipData.items`) and
 * legacy (`OwnershipData.items`) response wrappers.
 */
export function parseMycdOwnershipResponse(json) {
  const container =
    json?.GetContentOwnershipData ||
    json?.OwnershipData ||
    json?.data?.GetContentOwnershipData ||
    json?.data?.OwnershipData ||
    json ||
    {};

  const rawItems = Array.isArray(container?.items) ? container.items : [];
  const items = [];

  for (const item of rawItems) {
    const asin = String(item?.asin || item?.contentIdentifier || '').trim();
    if (!asin) continue;

    const rawOrigin = item?.originType || item?.ownershipType || '';
    const origin = mapOriginType(rawOrigin, item?.contentType || item?.resourceType || 'Ebook');

    const statusStr = String(item?.status || item?.itemStatus || item?.loanStatus || '').toUpperCase();
    const isExpiredOrReturned =
      item?.isLoanExpired === true ||
      item?.expired === true ||
      statusStr.includes('EXPIRED') ||
      statusStr.includes('RETURNED') ||
      statusStr.includes('INACTIVE');

    let loanStatus;
    if (origin === 'Library Loan') {
      loanStatus = isExpiredOrReturned ? 'Returned Loan' : 'Active Loan';
    } else if (origin === 'Kindle Unlimited' || origin === 'Prime Reading') {
      loanStatus = isExpiredOrReturned ? 'Returned Loan' : 'Active Loan';
    } else {
      loanStatus = 'Owned';
    }

    const isRead =
      item?.readStatus === 'READ' ||
      String(item?.readStatus || '').toUpperCase() === 'READ' ||
      item?.isRead === true;

    const acquiredDate = normalizeTimestamp(
      item?.acquiredDate ?? item?.acquiredTime ?? item?.purchaseDate ?? '',
      true
    );

    items.push({
      asin,
      title: String(item?.title || item?.productTitle || '').trim(),
      authors: normalizeAuthors(item?.authors || item?.author),
      origin,
      loanStatus,
      percentageRead: null, // MYCD does not return reading percentage
      isRead,
      acquiredDate,
      kindleSyncDate: '',
      source: 'mycd'
    });
  }

  const hasMore = Boolean(container?.hasMoreItems ?? container?.hasMore ?? false);
  const totalCount = toFiniteNumberOrNull(
    container?.numberOfItems ?? container?.totalContentCount ?? container?.totalCount
  );

  return { items, hasMore, totalCount };
}

/**
 * Merges Stage 1/2 (active Cloud Reader library + progress) with Stage 3
 * (MYCD ownership + historical/returned library loans) by ASIN.
 */
export function mergeLibraryRecords(stage1Books = [], stage3Books = []) {
  const byAsin = new Map();

  for (const book of stage1Books) {
    if (!book?.asin) continue;
    byAsin.set(book.asin, { ...book });
  }

  for (const hist of stage3Books) {
    if (!hist?.asin) continue;
    const existing = byAsin.get(hist.asin);

    if (existing) {
      // Active book already present in Cloud Reader — enrich missing metadata (especially acquiredDate)
      byAsin.set(hist.asin, {
        ...existing,
        title: existing.title || hist.title,
        authors: existing.authors || hist.authors,
        acquiredDate: existing.acquiredDate || hist.acquiredDate,
        origin: hist.origin === 'Library Loan' ? 'Library Loan' : existing.origin,
        isRead: Boolean(existing.isRead || hist.isRead)
      });
    } else {
      // Absent from Cloud Reader (e.g. returned Libby/OverDrive loan or archived purchase)
      const isLibrary = hist.origin === 'Library Loan';
      byAsin.set(hist.asin, {
        ...hist,
        origin: isLibrary ? 'Library Loan' : hist.origin,
        loanStatus: isLibrary ? 'Returned Loan' : hist.loanStatus,
        percentageRead: null // Preserve any prior sheet progress via GAS monotonic guard
      });
    }
  }

  return Array.from(byAsin.values());
}

/**
 * Computes Reading Status matching the Apps Script column schema.
 */
export function computeReadingStatus(percentageRead, isRead = false) {
  const pct = typeof percentageRead === 'number' && Number.isFinite(percentageRead)
    ? percentageRead
    : 0;
  if (isRead || pct >= 95) return 'Finished';
  if (pct > 0) return 'Reading';
  return 'Unread';
}

/**
 * Serializes extracted book records into a UTF-8 CSV matching columns A:J.
 */
export function booksToCsv(books = [], syncedAtIso = new Date().toISOString()) {
  const headers = [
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

  const escapeCell = (val) => {
    let str = val === null || val === undefined ? '' : String(val);
    // Neutralize CSV formula injection (CWE-1236) in Excel / Google Sheets imports
    if (/^[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines = [headers.map(escapeCell).join(',')];

  for (const book of books) {
    const pctDisplay =
      typeof book.percentageRead === 'number' && Number.isFinite(book.percentageRead)
        ? `${Math.round(book.percentageRead)}%`
        : '';
    const row = [
      book.asin || '',
      book.title || '',
      book.authors || '',
      book.origin || 'Purchase',
      book.loanStatus || 'Owned',
      computeReadingStatus(book.percentageRead, book.isRead),
      pctDisplay,
      book.acquiredDate || '',
      book.kindleSyncDate || '',
      syncedAtIso
    ];
    lines.push(row.map(escapeCell).join(','));
  }

  return lines.join('\r\n');
}

/**
 * Validates that a `metadataUrl` returned by Amazon's startReading API uses HTTPS
 * and belongs to an expected Amazon/AWS metadata CDN host (prevents SSRF).
 */
export function isAllowedMetadataUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host.endsWith('.s3.amazonaws.com') ||
    /\.s3\.[a-z0-9-]+\.amazonaws\.com$/.test(host) ||
    host.endsWith('.cloudfront.net') ||
    /^read\.amazon\.[a-z.]+$/.test(host)
  );
}

/**
 * Validates a Google Apps Script Web App URL and gives novice-friendly feedback.
 */
export function validateWebAppUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) {
    return { valid: false, error: 'Please paste your Google Apps Script Web App URL.' };
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, error: 'That does not look like a valid URL. Make sure it starts with https://' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Web App URL must start with https://' };
  }

  if (parsed.hostname === 'docs.google.com') {
    return {
      valid: false,
      error: 'That is your Google Sheet link, not your Web App URL. In Apps Script, click Deploy -> Manage deployments and copy the Web app URL ending in /exec.'
    };
  }

  if (parsed.hostname !== 'script.google.com') {
    return {
      valid: false,
      error: 'Web App URL must belong to script.google.com (for example: https://script.google.com/macros/s/.../exec).'
    };
  }

  if (parsed.pathname.endsWith('/dev')) {
    return {
      valid: false,
      error: 'That is a /dev test URL. Please copy the deployed Web App URL ending in /exec instead.'
    };
  }

  if (!parsed.pathname.endsWith('/exec')) {
    return {
      valid: false,
      error: 'Web App URL should end with /exec. Check Deploy -> Manage deployments in Apps Script.'
    };
  }

  return { valid: true, url: parsed.toString() };
}

/**
 * Sanitizes diagnostic log entries before copying to clipboard so no secret tokens,
 * cookies, CSRF tokens, or private deployment IDs ever leak.
 */
export function sanitizeDiagnosticsLog(entries = [], secrets = []) {
  const secretStrings = secrets
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter((s) => s.length >= 4);

  const redactString = (text) => {
    let out = String(text ?? '');

    for (const secret of secretStrings) {
      out = out.split(secret).join('[REDACTED_SECRET]');
    }

    // Redact known token patterns, cookies, CSRF tokens, and GAS deployment IDs
    out = out.replace(/k2s_[a-fA-F0-9]{12,}/g, '[REDACTED_TOKEN]');
    out = out.replace(/([?&]token=)[^&\s"']+/gi, '$1[REDACTED_TOKEN]');
    out = out.replace(/(["']?\b(?:token|csrfToken|x-adp-session-token|x-amzn-sessionid|cookie|authorization)["']?\s*[:=]\s*["']?)[^"',\s}\]]+/gi, '$1[REDACTED]');
    out = out.replace(/(https:\/\/script\.google\.com\/macros\/s\/)[^/\s"']+/gi, '$1[REDACTED_DEPLOYMENT_ID]');

    return out;
  };

  return entries.map((entry) => {
    if (typeof entry === 'string') {
      return redactString(entry);
    }
    return {
      ts: entry?.ts || '',
      level: entry?.level || 'info',
      stage: entry?.stage || '',
      message: redactString(entry?.message || '')
    };
  });
}

function clampPercentage(val) {
  const clamped = Math.max(0, Math.min(100, val));
  return Math.round(clamped * 10) / 10;
}

function toFiniteNumberOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}
