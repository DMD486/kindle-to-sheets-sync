# Kindle-to-Sheets Sync

A **zero-cost, self-hosted, privacy-first** tool that automatically exports your Amazon Kindle library—including **accurate reading percentages (`0–100%`)** and **both active and returned public library loans (Libby/OverDrive)**—directly into your own Google Sheet.

---

## Why Kindle-to-Sheets Sync?

Most Kindle export tools require Node.js, Docker, command-line TLS proxies, paid third-party services, or sharing your Amazon login cookies with an external server. **Kindle-to-Sheets Sync** eliminates all of that:

- **100% Free & Self-Hosted:** Runs entirely on your own browser and your own Google account—no subscriptions, no hosted servers, no API keys to pay for.
- **Novice-Friendly Setup (< 10 minutes):** No Node.js, Docker, or terminal required. Just paste one script into Google Sheets and load the extension.
- **Accurate Reading Percentages:** Goes beyond Amazon's library list (which often reports `0%`) by querying per-book reading position and metadata—delta-synced so repeat runs finish in seconds.
- **Captures Returned Libby / OverDrive Library Loans:** Returned library loans vanish from Kindle Cloud Reader, so Stage 3 checks Amazon's Content Library (`mycd`) to keep returned borrows and original acquired dates in your spreadsheet permanently.
- **Hands-Free Weekly Auto-Sync (With Smart Retries):** Runs silently in the background every **7 days** by default (configurable **1–99 days**), opens **zero browser tabs**, catches up automatically after laptop sleep, retries offline/transient failures, and shows a clear persistent alert if your token or Amazon login ever needs attention.
- **Your Notes & Manual Books Are Untouchable:** Sync writes strictly to columns **`A:J`** and never deletes rows. Your ratings, notes, tags (`K:N`), and manually added paperbacks/audiobooks (`MANUAL-*` or blank ASIN) are never overwritten.
- **One-Click Sync & Offline CSV Backup:** Sync from the popup, from a right-click shortcut directly on the extension toolbar icon, or download a local `.csv` backup anytime—even without Google Sheets configured.

---

## Quick Start & Downloads

👉 **Step-by-step plain-English instructions:** Follow **[INSTALL_GUIDE.md](./INSTALL_GUIDE.md)** (under 10 minutes from scratch).

### Easiest Way to Download (No Git Required)
1. Open the **[Latest Release on GitHub](https://github.com/DMD486/kindle-to-sheets-sync/releases/latest)** and scroll down to **Assets**.
2. Download the ready-to-load ZIP for your browser + `Code.gs`:
   - **Chrome / Edge / Brave:** `kindle-to-sheets-sync-chrome-v1.6.0.zip`
   - **Firefox:** `kindle-to-sheets-sync-firefox-v1.6.0.zip`
   - **Google Sheets script:** `Code.gs`
3. Unzip the extension ZIP into a permanent folder and follow **[INSTALL_GUIDE.md](./INSTALL_GUIDE.md)** (which also covers installing on a second computer/browser without redoing Google Sheets).

### Using the Repository Directly (Unpacked Source & Pre-Built Folders)
If you download or clone this repository, you have both the uncompiled source (`extension/`) and ready-to-load unpacked builds:
- **Chromium browsers (Chrome, Edge, Brave):** Load `dist/chrome/` (or `extension/` directly) via `chrome://extensions` → **Developer mode** → **Load unpacked**.
- **Firefox:** Load `dist/firefox/manifest.json` via `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on**.
- **Google Apps Script:** Copy-paste `apps-script/Code.gs`.

---

## Security & Privacy Architecture

This project was designed and audited specifically to keep your Amazon account and Google Sheet private:

### 1. Zero Passwords & Zero Third-Party Servers
- The extension **never asks for, sees, or stores your Amazon password**.
- All Amazon requests run inside your browser's own logged-in session (`credentials: "include"`).
- Your book data travels **only** from your browser directly to **your own** Google Apps Script Web App URL. No analytics, no telemetry, no third-party servers.
- The `cookies` permission is used strictly read-only to pass your active Amazon `session-id` cookie back to Amazon's own `x-amzn-sessionid` anti-CSRF header; cookies are never logged, stored, or sent to Google.

### 2. Securing Your Deployed Google Apps Script Web App (`Who has access: Anyone`)
Google Apps Script requires `Who has access: Anyone` so browser extensions can reach your Web App without breaking on Google OAuth popups. Multiple layers of defense protect your deployment:
- **Dual-Secret Access Control:** Reaching your sheet requires knowing both Google's unguessable ~60-character Web App deployment ID **and** your randomly generated **256-bit Secret Token** (`k2s_...`), verified using a **constant-time comparison** (`constantTimeEquals_`).
- **No Tokens in URLs:** All requests (`ping`, `syncMap`, `sync`) send the Secret Token strictly inside the **POST JSON body** (`Content-Type: text/plain`), keeping it out of browser history, proxy logs, and URL query strings.
- **Brute-Force Rate Limiting:** Repeated invalid token attempts are throttled via `CacheService` (automatic 10-minute lockout after 20 failed attempts).
- **Zero Read Access to Your Titles or Personal Notes:** The Web App has **no endpoint** that returns book titles, authors, or your personal columns (`K:N`). `syncMap` returns only `{ [asin]: syncDate }` and `{ [asin]: percentRead }`.
- **Non-Destructive & Formula-Safe Writes:**
  - `doPost` can **never delete rows** and writes strictly to columns `A:J`.
  - **Spreadsheet Formula Injection Protection (`CWE-1236`):** Any book title, author, or text field starting with `=`, `+`, `-`, `@`, `\t`, or `\r` is prefixed with a literal `'` in both Google Sheets and CSV exports so malicious book metadata cannot execute spreadsheet formulas.
  - Enforces a **2 MB payload cap**, **500-book per-batch cap**, field length limits, and `LockService.getScriptLock()` write serialization.
  - Instant revocation anytime via **Kindle Sync → Rotate Secret Token** in Google Sheets.

### 3. Extension Hardening
- **Strict Manifest V3 CSP:** Zero `eval()`, zero inline scripts/event handlers, and zero `innerHTML` (all DOM text written via `.textContent`).
- **SSRF Protection:** `metadataUrl` links returned by Amazon are strictly validated against an HTTPS Amazon/AWS CDN hostname allowlist and fetched with `credentials: "omit"` (zero cookie transmission).
- **Sanitized Diagnostics:** Clicking **Copy Diagnostics** automatically redacts secret tokens, Google deployment IDs, cookies, and session headers before copying to your clipboard.

> **Best practice:** Treat your Google Apps Script `/exec` URL and Secret Token like passwords—do not share them publicly. If either is ever exposed, click **Kindle Sync → Rotate Secret Token** in Google Sheets.

---

## Architecture Overview

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Browser Extension (Manifest V3 — Chrome, Edge, Brave, Firefox)         │
│                                                                         │
│  Stage 1: Paginate read.amazon.com/kindle-library/search                │
│           (Purchases, KU, Prime Reading, Docs, active Libby loans)      │
│                                                                         │
│  Stage 2: Delta-sync against Sheet syncMap -> throttled per-book        │
│           getDeviceToken + startReading + YJmetadata.jsonp (% read)     │
│                                                                         │
│  Stage 3: Non-fatal MYCD GetContentOwnershipData pass                   │
│           (Captures returned/expired PublicLibraryLending loans +       │
│            original acquired dates)                                     │
│                                                                         │
│  Scheduler: chrome.alarms background auto-sync (default 7d, 1–99d)      │
│             with missed-sync catch-up, offline retries, & clearable     │
│             persistent errors + optional overdue reminders              │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTPS POST (Content-Type: text/plain,
                                │  token in JSON body, redirect: follow)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Your Own Google Apps Script Web App (apps-script/Code.gs)              │
│  - 256-bit Secret Token + constant-time check + CacheService rate limit │
│  - LockService.getScriptLock() concurrency protection                   │
│  - Strict A:J write boundary (never reads or writes K:N)                │
│  - Formula-injection neutralization, ASIN dedup & monotonic % guard     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                ▼
                   Google Sheet ("Library" tab)
```

---

## Google Sheet Schema (`Library` Tab)

### Sync-Owned Columns (`A:J`) — Managed Automatically

| Col | Header | Format / Values |
|---|---|---|
| `A` | `ASIN` | Primary key (leave blank or use `MANUAL-...` for books added by hand) |
| `B` | `Title` | Book title |
| `C` | `Authors` | Comma-separated author names |
| `D` | `Origin` | `Purchase`, `Library Loan`, `Kindle Unlimited`, `Prime Reading`, `Sample`, `Document`, `Manual` |
| `E` | `Loan Status` | `Owned`, `Active Loan`, `Returned Loan`, `Manual` |
| `F` | `Reading Status` | `Unread` (0%), `Reading` (1%–94%), `Finished` (≥95% or Amazon `READ` flag) |
| `G` | `Percent Read` | Numeric `0` to `1`, formatted as `0%` |
| `H` | `Acquired Date` | `YYYY-MM-DD` (enriched from Stage 3 MYCD) |
| `I` | `Kindle Sync Date` | ISO-8601 timestamp from Kindle device position sync |
| `J` | `Last Sheet Sync` | ISO-8601 timestamp of last row update |

### User-Owned Columns (`K:N`) — Never Touched by Sync

| Col | Header | Purpose |
|---|---|---|
| `K` | `Rating` | Your personal rating (e.g. `1–5` or stars) |
| `L` | `Notes` | Your personal notes or review |
| `M` | `Tags` | Custom tags or shelves |
| `N` | `Manual Status Override` | Optional override (e.g. `DNF`, `Re-reading`) |

---

## Workspace Structure

```text
├── apps-script/
│   └── Code.gs                  # Self-contained Google Apps Script backend (v1.1.0)
├── extension/                   # Uncompiled zero-build-step MV3 extension source
│   ├── manifest.json            # Chromium MV3 manifest (Chrome, Edge, Brave)
│   ├── manifest.firefox.json    # Firefox MV3 manifest (with gecko settings)
│   ├── icons/                   # 16x16, 48x48, 128x128 PNG icons
│   ├── lib/
│   │   ├── parsers.js           # Pure Amazon parsers, delta filter, CSV, SSRF & log sanitizer
│   │   ├── reminders.js         # Pure auto-sync, retry, persistent error & reminder scheduler
│   │   ├── amazon-client.js     # 3-stage browser fetch() pipeline with throttling & backoff
│   │   └── sheets-client.js     # GAS Web App HTTP client (POST body auth, 200-book batching)
│   ├── background/
│   │   └── service-worker.js    # MV3 background sync runner, alarms, context menu & notifications
│   └── popup/
│       ├── popup.html           # Guided Settings Wizard + Sync UI + persistent error banner
│       ├── popup.css            # Light/dark accessible styling
│       └── popup.js             # Auto-saving external ES module popup controller
├── dist/
│   ├── chrome/                  # Ready-to-load unpacked Chromium extension
│   └── firefox/                 # Ready-to-load unpacked Firefox extension
├── scripts/
│   ├── generate-icons.py        # Regenerates extension/icons/*.png via Pillow
│   └── package-extensions.mjs   # Zero-dep builder for dist/chrome/, dist/firefox/ & release ZIPs
├── tests/
│   ├── fixtures/                # Mock Amazon JSON/JSONP response fixtures
│   ├── apps-script.test.mjs     # Runs Code.gs in a mock GAS sandbox (merge + security tests)
│   ├── parsers.test.mjs         # Stage 1/2/3 parser, merger, CSV & SSRF tests
│   ├── reminders.test.mjs       # Auto-sync, sleep catch-up, retries, persistent error & reminder tests
│   └── manifests.test.mjs       # MV3 manifest, CSP & PNG dimension validation
├── INSTALL_GUIDE.md             # Plain-English setup & daily usage guide
├── CHANGELOG.md                 # Version history
└── LICENSE                      # MIT License
```

---

## Developer Commands

End users do not need Node.js. For contributors modifying the extension or Apps Script:

```bash
# Run all automated unit tests (Node 20+ built-in test runner, zero npm dependencies)
npm test

# Rebuild dist/chrome/, dist/firefox/, and dist/releases/*.zip + Code.gs
npm run build:dist

# Regenerate extension PNG icons (requires Python + Pillow)
python scripts/generate-icons.py
```

---

## Maintenance Notes: Updating Amazon Endpoints

Amazon's private web endpoints are undocumented and may change over time. All Amazon-specific code is isolated in two files:
1. **HTTP Requests & Headers:** `extension/lib/amazon-client.js`
2. **Response Parsing & Merging:** `extension/lib/parsers.js`

| Stage | Endpoint | Key Parameters / Headers | Parsed Response Paths |
|---|---|---|---|
| **Stage 1** | `GET https://read.<domain>/kindle-library/search` | `query=&libraryType=BOOKS&sortType=recency&resourceType=EBOOK&querySize=50&paginationToken=...` | `itemsList[]` (`asin`, `title`, `authors`, `originType`, `resourceType`, `percentageRead`, `lastPageReadData.syncTime`), `paginationToken` |
| **Stage 2a** | `GET https://read.<domain>/service/web/register/getDeviceToken` | `serialNumber=A2CTZ977SKFQZY&deviceType=A2CTZ977SKFQZY`, header `x-amzn-sessionid` | `deviceSessionToken` → sent as `x-adp-session-token` |
| **Stage 2b** | `GET https://read.<domain>/service/mobile/reader/startReading` | `asin`, `clientVersion=20000100`, headers `x-adp-session-token`, `x-amzn-sessionid` | `lastPageReadData.position`, `lastPageReadData.syncTime`, `metadataUrl` |
| **Stage 2c** | `GET <metadataUrl>` (`YJmetadata.jsonp`) | Pre-signed AWS S3/CloudFront URL (`credentials: "omit"`, strict hostname allowlist) | JSONP `loadMetadata({...})` → `startPosition`, `endPosition` |
| **Stage 3a** | `GET https://www.<domain>/hz/mycd/digital-console/contentlist/booksAll/dateDsc/` | Authenticated HTML page | `csrfToken` extracted by `extractCsrfTokenFromHtml()` |
| **Stage 3b** | `POST https://www.<domain>/hz/mycd/digital-console/ajax` | `activity=GetContentOwnershipData`, `activityInput` JSON (`contentType: "Ebook"`, `contentCategoryReference: "booksAll"`, `itemStatusList: ["Active","Expired"]`, `originTypes: ["PublicLibraryLending","Purchase"]`), `csrfToken` | `GetContentOwnershipData.items[]` (or `OwnershipData.items[]`), `hasMoreItems` |

### Diagnosing Schema Changes
1. Click **Copy Diagnostics** in the extension popup to inspect sanitized logs (tokens/cookies stripped).
2. Inspect live requests in Chrome DevTools (`F12` → **Network**) while loading `read.amazon.com` or Amazon Content Library.
3. Update `tests/fixtures/`, patch `extension/lib/parsers.js` or `extension/lib/amazon-client.js`, and run `npm test && npm run build:dist`.

---

## License

MIT — see [LICENSE](./LICENSE).
