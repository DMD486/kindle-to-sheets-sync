# Kindle-to-Sheets Sync — Step-by-Step Setup & Usage Guide

This guide walks you through setting up **Kindle-to-Sheets Sync** from scratch in under 10 minutes. **No coding experience, command-line tools, or paid services are required.**

Everything runs privately inside your own web browser and your own Google account. Your Amazon password is never asked for, and your book list is never sent to any third-party server.

---

## Before You Start

Make sure you have:
- A **Google account** (for Google Sheets).
- An **Amazon account** with Kindle books (and optionally Libby/OverDrive library loans sent to Kindle).
- **Google Chrome**, **Microsoft Edge**, **Brave**, or **Mozilla Firefox** on a desktop/laptop computer.
- The extension files downloaded from the GitHub **Releases** page (`kindle-to-sheets-sync-chrome-*.zip` or `kindle-to-sheets-sync-firefox-*.zip` plus `Code.gs`)—or the full repository unzipped on your computer.

---

## Part 1: Set Up Your Google Sheet (About 4 Minutes)

### Step 1 — Create a new Google Sheet
1. Go to [sheets.new](https://sheets.new) in your browser to create a blank Google Sheet.
2. Click **Untitled spreadsheet** in the top-left corner and rename it to **`My Kindle Library`** (or any name you prefer).

### Step 2 — Paste the Apps Script code
1. In your new Google Sheet's top menu, click **Extensions → Apps Script**.
   - A new browser tab will open with the Google Apps Script editor.
2. Select all the placeholder text in the editor (`function myFunction() { ... }`) and delete it so the editor is completely blank.
3. On your computer, open the file **`apps-script/Code.gs`** in Notepad, TextEdit, or any text editor, select everything (**Ctrl+A** / **Cmd+A**), and copy it (**Ctrl+C** / **Cmd+C**).
4. Paste it into the blank Google Apps Script editor (**Ctrl+V** / **Cmd+V**).
5. Click the **Save project** (floppy disk) icon at the top, or press **Ctrl+S** / **Cmd+S**.
6. *(Optional)* Click **Untitled project** at the top-left and rename it **`Kindle-to-Sheets Sync`**.

### Step 3 — Initialize the `Library` tab and generate your Secret Token
1. Switch back to your **Google Sheet** browser tab and **refresh the page** (press **F5** or click the browser Reload button).
2. Wait 3–5 seconds for the top menu bar to finish loading. You will see a new menu item called **`Kindle Sync`** to the right of *Help*.
3. Click **`Kindle Sync` → `Initialize / Setup Sheet`**.
4. Google will pop up an **Authorization required** dialog — click **OK** (or **Continue**).
5. Choose your Google account.
6. **Handling Google's "Google hasn't verified this app" warning:**
   > **Why does Google show this?** Because *you* just created this private script inside your own Google account instead of publishing it to Google's public app store. You are simply granting your own script permission to edit your own spreadsheet.
   - Click **Advanced** (small link in the bottom-left of the warning box).
   - Click **Go to Kindle-to-Sheets Sync (unsafe)** at the bottom.
   - Click **Allow**.
7. If the sheet did not automatically initialize right after granting permission, click **`Kindle Sync` → `Initialize / Setup Sheet`** one more time.
8. A popup window titled **Kindle-to-Sheets Connection Details** will appear showing:
   - Your **Secret Token** (starts with `k2s_...`) — keep this handy!
   - Your **Google Sheet URL** (optional shortcut for the extension).
   - Behind the popup, you'll see your brand-new **`Library`** tab with dark-blue headers (`A–J`, updated by sync) and green headers (`K–N`, your personal notes & ratings).

> **Tip:** You can reopen this window anytime by clicking **`Kindle Sync` → `Show Connection Details`** in Google Sheets.

### Step 4 — Deploy your Google Apps Script as a Web App
This creates the private web address (URL) that your browser extension sends your book list to.

1. Switch back to the **Apps Script** browser tab (or open it again via **Extensions → Apps Script**).
2. In the top-right corner, click the blue **Deploy** button, then click **New deployment**.
3. Next to *Select type*, click the **gear icon (⚙️)** and choose **Web app**.
4. Fill out the 3 fields carefully:
   - **Description:** `Kindle Sync v1`
   - **Execute as:** **`Me (your email)`**
   - **Who has access:** **`Anyone`**
     > **Is "Anyone" safe?** Yes! Google requires "Anyone" so your browser extension can reach the Web App without breaking on Google OAuth sign-in screens. Your script rejects every request unless it includes your private **Secret Token** (`k2s_...`), which only you have.
5. Click **Deploy**.
6. Under **Web app**, click **Copy** next to the URL.
   - Double-check that it starts with `https://script.google.com/macros/s/` and **ends with `/exec`**.
7. Click **Done**.

---

## Part 2: Load the Browser Extension (About 2 Minutes)

Choose the instructions for your browser below.

### Option A: Google Chrome, Microsoft Edge, or Brave
1. Download **`kindle-to-sheets-sync-chrome-*.zip`** from the GitHub **Releases** page and **unzip** it (or if you downloaded the full repository, use the **`dist/chrome`** folder).
2. Open a new browser tab and go to:
   - **Chrome:** `chrome://extensions`
   - **Edge:** `edge://extensions`
   - **Brave:** `brave://extensions`
3. Turn ON **Developer mode** (toggle switch in the top-right corner in Chrome/Brave, or left sidebar in Edge).
4. Click **Load unpacked** (top-left).
5. Select the unzipped Chrome extension folder (the folder containing `manifest.json`).
6. Click **Select Folder**.
7. *(Recommended)* Click the **puzzle-piece icon (🧩)** next to your browser's address bar and click the **pin icon** next to **Kindle-to-Sheets Sync** so it stays visible in your toolbar.

### Option B: Mozilla Firefox
1. Download **`kindle-to-sheets-sync-firefox-*.zip`** from the GitHub **Releases** page and **unzip** it (or if you downloaded the full repository, use the **`dist/firefox`** folder).
2. Open a new tab in Firefox and go to **`about:debugging#/runtime/this-firefox`**.
3. Click **Load Temporary Add-on…**.
4. Open the unzipped Firefox extension folder and select **`manifest.json`**.
5. Click **Open**. The **Kindle-to-Sheets Sync** icon will appear in your toolbar (or under the Extensions puzzle icon).

> **Firefox note:** Temporary add-ons stay loaded until you restart Firefox. After restarting Firefox, repeat steps 1–3 to reload it (your saved Web App URL and Secret Token are preserved automatically).

---

## Part 3: Connect the Extension to Your Google Sheet (About 2 Minutes)

1. Click the **Kindle-to-Sheets Sync** icon in your browser toolbar.
2. The extension will open directly to the **Settings** tab:
   - **Step 1:** Paste the **Web App URL** (ending in `/exec`) that you copied in Part 1, Step 4.
   - **Step 2:** Paste your **Secret Token** (`k2s_...`) from Google Sheets (**Kindle Sync → Show Connection Details**).
   - **Schedule & Reminders:** **Auto-sync in background** is **ON by default** every **7 days** (configurable from **1 to 99 days**), with automatic missed-sync catch-up and configurable offline retries. Optional **Remind me to re-sync** alerts are **OFF by default** and also configurable from **1 to 99 days** (default **7 days**).
   - *(Optional)* Click **Optional Settings** if you use a non-US Amazon store (like `amazon.co.uk` or `amazon.ca`) or want to paste your **Google Sheet URL** to add a one-click **"Open My Google Sheet"** button.
3. Click **Test Connection**.
   - You should see a green banner: **`Connected! Found "Library" tab (0 synced books).`**
4. Click the **Sync** tab at the top-right of the popup.

---

## Part 4: Run Your First Sync & Daily Usage

### Running a Sync
1. Make sure you are signed into Amazon Kindle Cloud Reader in your browser: open **[https://read.amazon.com](https://read.amazon.com)** and log in if prompted. *(If you forget, the extension will detect this automatically and show a button to open the login page.)*
2. Start a sync in either of two one-click ways:
   - **Quick right-click shortcut:** Right-click the **Kindle-to-Sheets Sync** toolbar icon and click **Sync Kindle Library Now** (runs silently in the background and notifies you when finished!).
   - **Popup dropdown:** Left-click the **Kindle-to-Sheets Sync** icon, check your toggles, and click **Sync Kindle Library**.
3. Review the toggles (the defaults are best for most people):
   - ✅ **Include reading progress (%)** — Fetches accurate reading percentages. After your first sync, future syncs only re-check new or updated books so they run much faster!
   - ✅ **Include returned library loans** — Checks Amazon's Content Library so returned Libby/OverDrive books appear with `Loan Status: Returned Loan`.
   - ⬜ **Force full re-sync** — Leave unchecked for normal daily syncs. Check it only if you want to force-recheck every single book's progress from scratch.
4. **Background Auto-Sync & Reminders:** By default, **Auto-sync in background** runs automatically every **7 days** (adjustable from **1–99 days** in **Settings**), catches up after laptop sleep, and retries if offline (default **3 retries**, **1 hour** apart). If a non-network issue occurs—such as an invalid Secret Token or expired Amazon sign-in—it pauses retries and displays a persistent red error banner + badge until you clear it or sync successfully. You can also turn on optional **Remind me to re-sync** alerts (off by default, **1–99 days**, default **7 days**).
5. Watch the live progress bar move through **Login → Library → Progress → Loans → Sheet**.
   - Even if you click outside the popup window during a large first sync, the sync safely continues running in the background—just click the extension icon again to check progress!
6. When finished, you'll see a summary card with counts for **Added**, **Updated**, **Unchanged**, and **Warnings**, plus an **Open My Google Sheet ↗** button (if you saved your Sheet URL).

---

## How Your Spreadsheet Stays Safe

- **Your personal notes are never overwritten:** Sync **only** writes to columns **`A` through `J`** (dark-blue headers). Columns **`K` through `N`** (`Rating`, `Notes`, `Tags`, `Manual Status Override` — green headers) are 100% yours to edit, sort, or annotate.
- **Returned library books never disappear:** Sync only **adds** new books and **updates** existing ones—it **never deletes rows**. When a Libby/OverDrive loan expires and vanishes from Kindle Cloud Reader, its row stays in your sheet permanently, and its reading percentage is protected from being reset to `0%`.
- **Adding physical paperbacks, audiobooks, or non-Kindle books:** You can type your own rows directly at the bottom of the `Library` tab! Just leave column **`A` (`ASIN`) blank** or give it an ID starting with **`MANUAL-`** (like `MANUAL-001`). Sync will always skip and preserve those rows.
- **Offline CSV Backup:** Click **Download CSV Backup** at the bottom of the Sync tab anytime to save a local `.csv` spreadsheet copy to your computer (this works even if you haven't set up Google Sheets yet!).

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| **"Please sign in to Kindle Cloud Reader"** | Click the **Open Kindle Cloud Reader & Sign In** button in the extension, sign in to Amazon, wait for your books to appear, then click **Sync Kindle Library** again. |
| **"Google Apps Script returned a sign-in or error page instead of JSON"** | Open **Extensions → Apps Script → Deploy → Manage deployments**, click the pencil icon (Edit), make sure **Who has access** is set to **`Anyone`**, click **Deploy**, and verify your URL ends in **`/exec`** (not `/dev`). |
| **"Unauthorized: invalid secret token"** | In Google Sheets, click **Kindle Sync → Show Connection Details**, copy the exact Secret Token, and re-paste it into Step 2 of the extension's **Setup** tab. |
| **Warning banner: "Could not check returned library loans"** | Your active Kindle books still synced! To also include returned Libby/OverDrive loans, open [https://www.amazon.com/hz/mycd/digital-console/contentlist/booksAll/dateDsc/](https://www.amazon.com/hz/mycd/digital-console/contentlist/booksAll/dateDsc/) in your browser, sign in if Amazon asks for your password/2FA, and run Sync again. |
| **Want to share logs for help?** | Click **Copy Diagnostics** in the extension popup. It automatically strips your Secret Token, deployment ID, and cookies before copying so it is safe to share. |
