import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkAmazonLogin } from '../extension/lib/amazon-client.js';
import {
  booksToCsv,
  computePercentageRead,
  extractCsrfTokenFromHtml,
  isAllowedMetadataUrl,
  mergeLibraryRecords,
  normalizeAuthors,
  parseKindleSearchPage,
  parseMycdOwnershipResponse,
  parseStartReadingResponse,
  parseYJMetadata,
  sanitizeDiagnosticsLog,
  shouldLookupProgress,
  validateWebAppUrl
} from '../extension/lib/parsers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function readJsonFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8'));
}

function readTextFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

test('Stage 1 parser parses paginated /kindle-library/search fixtures accurately', () => {
  const page1 = parseKindleSearchPage(readJsonFixture('kindle-library-page1.json'));
  const page2 = parseKindleSearchPage(readJsonFixture('kindle-library-page2.json'));

  assert.equal(page1.paginationToken, 'token_page_2_abc123');
  assert.equal(page1.items.length, 4);

  const [hailMary, tomorrow, cradle, pdoc] = page1.items;
  assert.equal(hailMary.asin, 'B08FHBV4ZX');
  assert.equal(hailMary.authors, 'Weir, Andy');
  assert.equal(hailMary.origin, 'Purchase');
  assert.equal(hailMary.loanStatus, 'Owned');

  assert.equal(tomorrow.origin, 'Library Loan');
  assert.equal(tomorrow.loanStatus, 'Active Loan');
  assert.equal(tomorrow.kindleSyncDate, '2024-10-04T06:28:56.000Z');

  assert.equal(cradle.origin, 'Kindle Unlimited');
  assert.equal(cradle.loanStatus, 'Active Loan');
  assert.equal(cradle.percentageRead, 42);

  assert.equal(pdoc.origin, 'Document');
  assert.equal(pdoc.loanStatus, 'Owned');

  assert.equal(page2.paginationToken, null);
  assert.equal(page2.items.length, 2);
  assert.equal(page2.items[0].origin, 'Prime Reading');
  assert.equal(page2.items[0].isRead, true);
  assert.equal(page2.items[1].origin, 'Sample');
});

test('Stage 2 parsers compute accurate percentageRead from startReading + YJmetadata.jsonp', () => {
  const startDetails = parseStartReadingResponse(readJsonFixture('start-reading-response.json'));
  assert.equal(startDetails.position, 4875);
  assert.equal(startDetails.syncDate, '2024-10-04T06:28:56.000Z');
  assert.match(startDetails.metadataUrl, /YJmetadata\.jsonp/);

  const metadata = parseYJMetadata(readTextFixture('yj-metadata-jsonp.txt'));
  assert.equal(metadata.startPosition, 0);
  assert.equal(metadata.endPosition, 7500);

  const pct = computePercentageRead({
    position: startDetails.position,
    startPosition: metadata.startPosition,
    endPosition: metadata.endPosition
  });
  assert.equal(pct, 65);
});

test('Delta-sync filter only looks up new, missing-percentage, or newly-synced books unless forced', () => {
  const syncMap = {
    B001: '2024-10-04T06:28:56.000Z',
    B002: '2024-10-04T06:28:56.000Z',
    B003: ''
  };
  const percentMap = {
    B001: 0.65,
    B002: null,
    B003: 0
  };

  // New book -> lookup
  assert.equal(shouldLookupProgress({ asin: 'B_NEW', kindleSyncDate: '' }, syncMap, percentMap, false), true);
  // Missing percentage in sheet -> lookup
  assert.equal(shouldLookupProgress({ asin: 'B002', kindleSyncDate: '2024-10-04T06:28:56.000Z' }, syncMap, percentMap, false), true);
  // Missing Kindle sync date in sheet -> lookup
  assert.equal(shouldLookupProgress({ asin: 'B003', kindleSyncDate: '' }, syncMap, percentMap, false), true);
  // Newer syncDate -> lookup
  assert.equal(shouldLookupProgress({ asin: 'B001', kindleSyncDate: '2024-10-05T10:00:00.000Z' }, syncMap, percentMap, false), true);
  // Existing book with same/older syncDate and valid percent -> skip
  assert.equal(shouldLookupProgress({ asin: 'B001', kindleSyncDate: '2024-10-04T06:28:56.000Z' }, syncMap, percentMap, false), false);
  // Force full re-sync -> always lookup
  assert.equal(shouldLookupProgress({ asin: 'B001', kindleSyncDate: '2024-10-04T06:28:56.000Z' }, syncMap, percentMap, true), true);
});

test('Stage 3 MYCD parser extracts returned library loans and merges cleanly with Stage 1/2', () => {
  const stage1 = parseKindleSearchPage(readJsonFixture('kindle-library-page1.json')).items;
  stage1[0].percentageRead = 65; // Simulated Stage 2 progress lookup for Project Hail Mary

  const mycd = parseMycdOwnershipResponse(readJsonFixture('mycd-ownership-response.json'));
  assert.equal(mycd.hasMore, false);
  assert.equal(mycd.items.length, 3);

  const merged = mergeLibraryRecords(stage1, mycd.items);
  assert.equal(merged.length, 5, '4 Stage 1 items + 1 returned library loan unique to Stage 3');

  const hailMary = merged.find((b) => b.asin === 'B08FHBV4ZX');
  assert.equal(hailMary.percentageRead, 65, 'Stage 2 percentageRead must be preserved');
  assert.equal(hailMary.acquiredDate, '2024-03-14', 'Acquired date enriched from Stage 3');

  const activeLoan = merged.find((b) => b.asin === 'B09LIBBY01');
  assert.equal(activeLoan.origin, 'Library Loan');
  assert.equal(activeLoan.loanStatus, 'Active Loan');
  assert.equal(activeLoan.acquiredDate, '2024-10-01');

  const returnedLoan = merged.find((b) => b.asin === 'B07RETURN1');
  assert.ok(returnedLoan, 'Returned Libby/OverDrive loan must be included');
  assert.equal(returnedLoan.origin, 'Library Loan');
  assert.equal(returnedLoan.loanStatus, 'Returned Loan');
  assert.equal(returnedLoan.percentageRead, null);
  assert.equal(returnedLoan.isRead, true);
});

test('extractCsrfTokenFromHtml finds csrfToken across Amazon HTML variants', () => {
  assert.equal(
    extractCsrfTokenFromHtml('<script>var csrfToken = "tok-abc-123";</script>'),
    'tok-abc-123'
  );
  assert.equal(
    extractCsrfTokenFromHtml('<input type="hidden" name="csrfToken" value="tok-input-456" />'),
    'tok-input-456'
  );
  assert.equal(
    extractCsrfTokenFromHtml('{"csrfToken":"tok-json-789"}'),
    'tok-json-789'
  );
  assert.equal(extractCsrfTokenFromHtml('<html>no token here</html>'), null);
});

test('CSV export, Web App URL validator, and diagnostics sanitizer behave safely', () => {
  const csv = booksToCsv(
    [
      {
        asin: 'B09LIBBY01',
        title: 'Tomorrow, and Tomorrow, and Tomorrow',
        authors: 'Zevin, Gabrielle',
        origin: 'Library Loan',
        loanStatus: 'Active Loan',
        percentageRead: 65,
        acquiredDate: '2024-10-01',
        kindleSyncDate: '2024-10-04T06:28:56.000Z'
      }
    ],
    '2024-10-05T00:00:00.000Z'
  );
  assert.match(csv, /^ASIN,Title,Authors,Origin,Loan Status,Reading Status,Percent Read/);
  assert.match(csv, /"Tomorrow, and Tomorrow, and Tomorrow"/);
  assert.match(csv, /,Reading,65%,2024-10-01,/);

  assert.equal(validateWebAppUrl('https://docs.google.com/spreadsheets/d/123').valid, false);
  assert.equal(validateWebAppUrl('https://script.google.com/macros/s/AKfycb123/dev').valid, false);
  assert.equal(validateWebAppUrl('https://script.google.com/macros/s/AKfycb123/exec').valid, true);

  const sanitized = sanitizeDiagnosticsLog(
    [
      {
        ts: '2024-10-05T00:00:00Z',
        level: 'error',
        stage: 'sheets',
        message: 'Failed GET https://script.google.com/macros/s/AKfycbSECRETID/exec?token=k2s_1234567890abcdef1234567890abcdef cookie=ubid-main=999'
      }
    ],
    ['k2s_1234567890abcdef1234567890abcdef']
  );

  const msg = sanitized[0].message;
  assert.ok(!msg.includes('k2s_1234567890abcdef'), 'Secret token must be redacted');
  assert.ok(!msg.includes('AKfycbSECRETID'), 'Deployment ID must be redacted');
  assert.ok(!msg.includes('ubid-main=999'), 'Cookie must be redacted');

  // CSV formula injection neutralization
  const evilCsv = booksToCsv([
    { asin: 'B1', title: '=1+1', authors: '@SUM(A1:A2)', origin: 'Purchase', loanStatus: 'Owned', percentageRead: 0 }
  ]);
  assert.match(evilCsv, /,'=1\+1,'@SUM\(A1:A2\),/);

  // metadataUrl SSRF host allowlist
  assert.equal(isAllowedMetadataUrl('https://k4wyjmetadata.s3.amazonaws.com/books2/B08/YJmetadata.jsonp'), true);
  assert.equal(isAllowedMetadataUrl('https://bucket.s3.us-east-1.amazonaws.com/book/YJmetadata.jsonp'), true);
  assert.equal(isAllowedMetadataUrl('https://d12345.cloudfront.net/YJmetadata.jsonp'), true);
  assert.equal(isAllowedMetadataUrl('http://k4wyjmetadata.s3.amazonaws.com/insecure'), false);
  assert.equal(isAllowedMetadataUrl('https://evil.example.com/YJmetadata.jsonp'), false);
  assert.equal(isAllowedMetadataUrl('http://127.0.0.1:8080/internal'), false);
});

test('checkAmazonLogin accurately detects signed-in JSON vs HTML/redirect sign-out', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Signed-in response
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      redirected: false,
      url: 'https://read.amazon.com/kindle-library/search?querySize=1',
      headers: { get: () => 'application/json' },
      json: async () => ({ itemsList: [] })
    });
    const signedIn = await checkAmazonLogin('amazon.com');
    assert.equal(signedIn.signedIn, true);
    assert.equal(signedIn.loginUrl, 'https://read.amazon.com');

    // Signed-out HTML sign-in redirect
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      redirected: true,
      url: 'https://www.amazon.com/ap/signin?openid.ns=...',
      headers: { get: () => 'text/html; charset=utf-8' },
      json: async () => { throw new Error('not json'); }
    });
    const signedOut = await checkAmazonLogin('amazon.com');
    assert.equal(signedOut.signedIn, false);
    assert.match(signedOut.reason, /Not signed in/i);

    // HTTP 401 unauthorized
    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      redirected: false,
      url: 'https://read.amazon.com/kindle-library/search?querySize=1',
      headers: { get: () => 'application/json' },
      json: async () => ({})
    });
    const unauth = await checkAmazonLogin('amazon.co.uk');
    assert.equal(unauth.signedIn, false);
    assert.equal(unauth.loginUrl, 'https://read.amazon.co.uk');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizeAuthors handles Last, First (default), First Last, particles, suffixes, orgs, and co-authors', () => {
  // Default Last, First mode
  assert.equal(normalizeAuthors(['Andy Weir']), 'Weir, Andy');
  assert.equal(normalizeAuthors(['Weir, Andy:']), 'Weir, Andy');
  assert.equal(normalizeAuthors(['Ursula K. Le Guin']), 'Le Guin, Ursula K.');
  assert.equal(normalizeAuthors(['Vincent van Gogh']), 'van Gogh, Vincent');
  assert.equal(normalizeAuthors(['Miguel de la Cruz']), 'de la Cruz, Miguel');
  assert.equal(normalizeAuthors(['Martin Luther King Jr.']), 'King, Martin Luther, Jr.');
  assert.equal(normalizeAuthors(['Spencer Johnson, M.D.']), 'Johnson, Spencer, M.D.');
  assert.equal(normalizeAuthors(['King, Martin Luther, Jr.']), 'King, Martin Luther, Jr.');
  assert.equal(normalizeAuthors(['García Márquez, Gabriel:']), 'García Márquez, Gabriel');

  // Organizations and single-word names remain untouched
  assert.equal(normalizeAuthors(['Plato']), 'Plato');
  assert.equal(normalizeAuthors(['The Economist']), 'The Economist');
  assert.equal(normalizeAuthors(["O'Reilly Media, Inc."]), "O'Reilly Media, Inc.");
  assert.equal(normalizeAuthors(['Harvard Business Review']), 'Harvard Business Review');

  // Multiple authors use semicolon separator in Last, First mode
  assert.equal(
    normalizeAuthors(['Weir, Andy:', 'Jane Smith']),
    'Weir, Andy; Smith, Jane'
  );
  // Two First Last co-authors packed into a single string
  assert.equal(
    normalizeAuthors(['Jane Doe, John Smith']),
    'Doe, Jane; Smith, John'
  );

  // First Last mode
  assert.equal(normalizeAuthors(['Weir, Andy:'], 'first_last'), 'Andy Weir');
  assert.equal(normalizeAuthors(['Le Guin, Ursula K.'], 'first_last'), 'Ursula K. Le Guin');
  assert.equal(normalizeAuthors(['King, Martin Luther, Jr.'], 'first_last'), 'Martin Luther King Jr.');
  assert.equal(normalizeAuthors(['Johnson, Spencer, M.D.'], 'first_last'), 'Spencer Johnson, M.D.');
  assert.equal(normalizeAuthors(['Weir, Andy:', 'Zevin, Gabrielle:'], 'first_last'), 'Andy Weir, Gabrielle Zevin');

  // As-is mode
  assert.equal(normalizeAuthors(['Weir, Andy:', 'Will Wight'], 'as_is'), 'Weir, Andy, Will Wight');

  // Merge prefers native Amazon Last, First source when formatting Last, First
  const merged = mergeLibraryRecords(
    [{ asin: 'B1', title: '100 Years', rawAuthors: ['Gabriel García Márquez'], origin: 'Purchase', loanStatus: 'Owned', percentageRead: 0 }],
    [{ asin: 'B1', title: '100 Years', rawAuthors: ['García Márquez, Gabriel:'], origin: 'Purchase', loanStatus: 'Owned', percentageRead: null }],
    { authorFormat: 'last_first' }
  );
  assert.equal(merged[0].authors, 'García Márquez, Gabriel');
  assert.equal(merged[0].rawAuthors, undefined, 'Internal rawAuthors must be stripped from output');
});
