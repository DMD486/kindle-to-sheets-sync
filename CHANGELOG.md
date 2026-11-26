# Changelog

All notable changes to **Kindle-to-Sheets Sync** are documented in this file.

## [1.6.0] — Smart Author Name Normalization (`Last, First` Default)

### Browser Extension
- **Configurable Author Name Format (Settings → Library Formatting):**
  - **`Last, First` (default):** Standardizes mixed Amazon author formats into consistent sortable `"Last, First"` format (e.g., `"Weir, Andy"`), using `; ` between co-authors (`"Weir, Andy; Smith, Jane"`).
  - **`First Last`:** Standardizes all authors to `"First Last"` (e.g., `"Andy Weir"`).
  - **`As returned by Amazon`:** Keeps Amazon's original strings with only trailing colons stripped.
- **Smart Edge-Case Handling:**
  - Preserves Amazon's native `"Last, First"` format whenever provided by Stage 1 or Stage 3 (accurately keeping double surnames like `"García Márquez, Gabriel"`).
  - Recognizes multi-word surname particles (`Le Guin`, `van Gogh`, `de la Cruz`, `du Maurier`, `St. Clair`, etc.), generational/academic suffixes (`Jr.`, `Sr.`, `III`, `M.D.`, `PhD`), single-word pen names (`Plato`), and organizations (`The Economist`, `O'Reilly Media, Inc.`, `Harvard Business Review`).

## [1.5.0] — Verify Amazon Sign-In in Test Connection

### Browser Extension
- **Full End-to-End Test Connection:** Clicking **Test Connection** in **Settings** now checks **both** your Google Sheet Apps Script Web App **and** whether you are currently signed in to Amazon Kindle Cloud Reader (`read.<domain>`) in parallel.
- **Actionable Sign-In Prompt:** If Google Sheets connects but you aren't signed in to Amazon yet, Settings displays a clear two-line status summary with a one-click **Open Kindle Cloud Reader & Sign In** button right inside the feedback banner.

## [1.4.0] — Initial Public Release

### Browser Extension (Chrome, Edge, Brave, Firefox — Manifest V3)
- **3-Stage Kindle Extraction Pipeline:**
  - Stage 1: Paginates `read.amazon.com/kindle-library/search` for purchases, Kindle Unlimited, Prime Reading, Samples, Personal Documents, and active Libby/OverDrive loans.
  - Stage 2: Delta-synced accurate reading percentage (`0–100%`) and `Kindle Sync Date` using `/service/web/register/getDeviceToken`, `/service/mobile/reader/startReading`, and `YJmetadata.jsonp` with concurrency throttling (`2` workers, jittered delay, 429/503 backoff).
  - Stage 3: Non-fatal Amazon Content Library (`GetContentOwnershipData`) pass capturing returned/expired `PublicLibraryLending` (Libby/OverDrive) loans and original `Acquired Date`.
- **Automatic Background Sync & Optional Reminders:**
  - Background auto-sync **ON by default** every **7 days** (configurable **1–99 days**), catches up automatically after laptop sleep/offline periods, and retries transient/offline errors with configurable max retries (default `3`) and retry delay (default `60 min`).
  - Permanent auth/config failures (e.g. invalid Secret Token or expired Amazon session) or exhausted retries pause further retries and display a **persistent red error banner + toolbar badge** until explicitly cleared or a sync succeeds.
  - Optional recurring sync reminders (**OFF by default**, configurable **1–99 days**, default **7 days**) that persist until synced or dismissed until the next cycle.
- **Novice-First UX:**
  - Auto-saving 3-step Setup Wizard (switching tabs to copy your URL or token never loses entered fields).
  - One-click **Sync Kindle Library Now** & **Open My Google Sheet** right-click shortcuts directly on the toolbar icon.
  - Support for 11 regional Amazon stores via `optional_host_permissions`.
  - Offline **Download CSV Backup** (with CSV formula-injection neutralization) and secret-scrubbing **Copy Diagnostics**.

### Google Apps Script Backend (`apps-script/Code.gs` v1.1.0)
- **Custom Google Sheets Menu (`Kindle Sync`):** One-click `Initialize / Setup Sheet`, `Show Connection Details`, and `Rotate Secret Token`.
- **Strict Column Ownership:** Sync writes strictly to columns `A:J`, leaving user-owned columns `K:N` (`Rating`, `Notes`, `Tags`, `Manual Status Override`) untouched.
- **Append/Update Only & Preservation:** Never deletes rows (returned library loans stay permanently), preserves manual books (`ASIN` blank or `MANUAL-*`), deduplicates batches by `ASIN`, and enforces a **Monotonic Progress Guard** so `0%` or `null` borrow-log records never overwrite existing reading progress.
- **Security Hardening:**
  - 256-bit random Secret Token (`k2s_...`) with constant-time comparison.
  - POST-body token authentication for `ping`, `syncMap`, and `sync` (tokens never appear in URL query strings).
  - `CacheService` brute-force rate limiting (lockout after 20 failed auth attempts in 10 minutes).
  - Spreadsheet formula injection neutralization (`CWE-1236`) on text cells.
  - 2 MB payload cap, 500-book batch cap, field length limits, and `LockService.getScriptLock()` concurrency protection.
