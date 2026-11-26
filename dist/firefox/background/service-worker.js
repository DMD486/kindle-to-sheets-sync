/**
 * Kindle-to-Sheets Sync — MV3 Background Service Worker
 *
 * Runs the 3-stage Kindle extraction and Google Sheets batch upload in the
 * background so closing the popup does not interrupt an active sync.
 * Also provides:
 *   - Right-click toolbar icon context menu ("Sync Kindle Library Now" / "Open My Google Sheet")
 *   - Configurable interval sync reminders via chrome.alarms + chrome.notifications
 *   - Optional background auto-sync (OFF by default) with missed-schedule catch-up,
 *     configurable retries for offline/transient failures, and persistent visible
 *     errors for auth/config failures or exhausted retries
 *
 * All durable state is persisted in chrome.storage.local.
 */

import {
  AmazonAuthError,
  SyncCancelledError,
  checkAmazonLogin,
  fetchStage1Library,
  fetchStage2Progress,
  fetchStage3MycdLoans
} from '../lib/amazon-client.js';
import {
  DEFAULT_AUTHOR_FORMAT,
  mergeLibraryRecords,
  normalizeAuthorFormat,
  sanitizeDiagnosticsLog,
  validateWebAppUrl
} from '../lib/parsers.js';
import {
  DEFAULT_AUTO_SYNC_INTERVAL_DAYS,
  DEFAULT_AUTO_SYNC_MAX_RETRIES,
  DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES,
  DEFAULT_REMINDER_INTERVAL_DAYS,
  DEFAULT_REMINDER_REPEAT_HOURS,
  DEFAULT_REMINDER_STATE,
  clearPersistentAutoSyncError,
  evaluateReminder,
  formatReminderMessage,
  recordAutoSyncAttempt,
  recordAutoSyncFailure,
  recordReminderDismissed,
  recordSyncCompleted
} from '../lib/reminders.js';
import {
  fetchSyncMap,
  pushBooksInBatches,
  testConnection
} from '../lib/sheets-client.js';

const STORAGE_KEYS = {
  SETTINGS: 'k2s_settings',
  SYNC_STATE: 'k2s_sync_state',
  REMINDER_STATE: 'k2s_reminder_state',
  LAST_BOOKS: 'k2s_last_books',
  LOGS: 'k2s_logs'
};

const REMINDER_ALARM_NAME = 'k2s_reminder_check';
const AUTOSYNC_RETRY_ALARM_NAME = 'k2s_autosync_retry';
const REMINDER_NOTIFICATION_ID = 'k2s_sync_due_notification';
const STATUS_NOTIFICATION_ID = 'k2s_sync_status_notification';
const REMINDER_CHECK_PERIOD_MINUTES = 60;

const CONTEXT_MENU_IDS = {
  SYNC_NOW: 'k2s_ctx_sync_now',
  OPEN_SHEET: 'k2s_ctx_open_sheet'
};

const MAX_LOG_ENTRIES = 250;
const STALE_RUN_TIMEOUT_MS = 10 * 60 * 1000;

// Transient controller only valid while this SW turn is actively running fetch()
let activeAbortController = null;

const DEFAULT_SETTINGS = {
  webAppUrl: '',
  secretToken: '',
  amazonDomain: 'amazon.com',
  sheetUrl: '',
  authorFormat: DEFAULT_AUTHOR_FORMAT, // 'last_first' (default) | 'first_last' | 'as_is'
  includeProgress: true,
  includeReturnedLoans: true,
  forceFullResync: false,
  connectionVerified: false,
  autoSyncEnabled: true, // ON by default (7 days)
  autoSyncIntervalDays: DEFAULT_AUTO_SYNC_INTERVAL_DAYS,
  autoSyncMaxRetries: DEFAULT_AUTO_SYNC_MAX_RETRIES,
  autoSyncRetryDelayMinutes: DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES,
  reminderEnabled: false, // OFF by default (7 days)
  reminderIntervalDays: DEFAULT_REMINDER_INTERVAL_DAYS,
  reminderRepeatHours: DEFAULT_REMINDER_REPEAT_HOURS
};

const DEFAULT_SYNC_STATE = {
  status: 'idle', // 'idle' | 'running' | 'success' | 'auth_required' | 'error'
  mode: 'sheets', // 'sheets' | 'csv_only'
  trigger: 'manual', // 'manual' | 'context_menu' | 'notification' | 'auto'
  stage: '',
  message: 'Ready to sync your Kindle library.',
  percent: 0,
  startedAt: null,
  updatedAt: null,
  loginUrl: null,
  error: null,
  warnings: [],
  lastResult: null
};

// ============================================================================
// Top-Level Synchronous Event Registration (Required for MV3 Service Workers)
// ============================================================================

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    const existing = await chrome.storage.local.get([
      STORAGE_KEYS.SETTINGS,
      STORAGE_KEYS.SYNC_STATE,
      STORAGE_KEYS.REMINDER_STATE
    ]);

    const mergedSettings = {
      ...DEFAULT_SETTINGS,
      ...(existing[STORAGE_KEYS.SETTINGS] || {})
    };
    const mergedSyncState = {
      ...DEFAULT_SYNC_STATE,
      ...(existing[STORAGE_KEYS.SYNC_STATE] || {})
    };
    const mergedReminderState = {
      ...DEFAULT_REMINDER_STATE,
      ...(existing[STORAGE_KEYS.REMINDER_STATE] || {})
    };

    if (
      !mergedReminderState.lastSyncedAt &&
      mergedSyncState.lastResult?.mode === 'sheets' &&
      mergedSyncState.lastResult?.completedAt
    ) {
      mergedReminderState.lastSyncedAt = mergedSyncState.lastResult.completedAt;
    }

    const toWrite = {
      [STORAGE_KEYS.SETTINGS]: mergedSettings,
      [STORAGE_KEYS.SYNC_STATE]: mergedSyncState,
      [STORAGE_KEYS.REMINDER_STATE]: mergedReminderState
    };
    if (details.reason === 'install') {
      toWrite[STORAGE_KEYS.LOGS] = [];
    }

    await chrome.storage.local.set(toWrite);
    await registerActionContextMenus();
    await ensureReminderAlarm();
    await checkAndUpdateReminder();
  } catch (err) {
    console.error('Failed to initialize extension storage:', err);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    await registerActionContextMenus();
    await ensureReminderAlarm();
    await checkAndUpdateReminder();
  } catch (err) {
    console.error('Failed to check reminders on startup:', err);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm?.name === REMINDER_ALARM_NAME || alarm?.name === AUTOSYNC_RETRY_ALARM_NAME) {
    try {
      await checkAndUpdateReminder();
    } catch (err) {
      console.error('Scheduled alarm check failed:', err);
    }
  }
});

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info) => {
    try {
      if (info.menuItemId === CONTEXT_MENU_IDS.SYNC_NOW) {
        const result = await handleStartSync({ localOnly: false, trigger: 'context_menu' });
        if (result.ok) {
          await showStatusNotification(
            'Syncing Kindle Library…',
            'Running in the background. You will be notified when your Google Sheet finishes updating.'
          );
        } else {
          await showStatusNotification(
            'Could not start Kindle sync',
            result.error || 'Open the extension Settings tab to finish connecting your Google Sheet.'
          );
        }
      } else if (info.menuItemId === CONTEXT_MENU_IDS.OPEN_SHEET) {
        const settings = await getSettings();
        if (settings.sheetUrl && /^https?:\/\//i.test(settings.sheetUrl)) {
          await chrome.tabs.create({ url: settings.sheetUrl });
        } else {
          await showStatusNotification(
            'No Google Sheet URL saved yet',
            'Add your Google Sheet link under Settings -> Optional Settings to use this shortcut.'
          );
        }
      }
    } catch (err) {
      console.error('Context menu action failed:', err);
    }
  });
}

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes[STORAGE_KEYS.SETTINGS]?.newValue) {
    try {
      const nextSettings = { ...DEFAULT_SETTINGS, ...changes[STORAGE_KEYS.SETTINGS].newValue };
      const reminderState = await getReminderState();
      const hasValidConfig =
        validateWebAppUrl(nextSettings.webAppUrl).valid && Boolean(nextSettings.secretToken);
      if (hasValidConfig && !reminderState.configuredAt) {
        await chrome.storage.local.set({
          [STORAGE_KEYS.REMINDER_STATE]: {
            ...reminderState,
            configuredAt: new Date().toISOString()
          }
        });
      }
      await ensureReminderAlarm();
      await checkAndUpdateReminder();
    } catch (err) {
      console.error('Failed to re-evaluate schedule after settings change:', err);
    }
  }
});

if (chrome.notifications?.onButtonClicked) {
  chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
    if (notificationId !== REMINDER_NOTIFICATION_ID) return;
    try {
      await clearReminderNotification();
      if (buttonIndex === 0) {
        await handleStartSync({ localOnly: false, trigger: 'notification' });
      } else if (buttonIndex === 1) {
        await handleDismissReminder();
      }
    } catch (err) {
      console.error('Notification button handler failed:', err);
    }
  });
}

if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener(async (notificationId) => {
    try {
      if (notificationId === STATUS_NOTIFICATION_ID) {
        const [syncState, reminderState] = await Promise.all([
          getSyncState(),
          getReminderState()
        ]);
        const loginUrl = reminderState.persistentError?.loginUrl || syncState.loginUrl;
        if ((reminderState.persistentError?.code === 'auth' || syncState.status === 'auth_required') && loginUrl) {
          await chrome.tabs.create({ url: loginUrl });
          return;
        }
        if (chrome.action?.openPopup) {
          await chrome.action.openPopup();
        }
        return;
      }
      if (notificationId === REMINDER_NOTIFICATION_ID && chrome.action?.openPopup) {
        await chrome.action.openPopup();
      }
    } catch {
      // Some browsers restrict openPopup outside direct toolbar click; banner remains visible in popup
    }
  });
}

// Keep-alive port from popup while popup is open
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'popup') {
    port.onDisconnect.addListener(() => {
      // No-op: sync continues safely in background via periodic storage writes
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'GET_STATE': {
          await ensureReminderAlarm();
          const state = await getHydratedState();
          sendResponse({ ok: true, ...state });
          break;
        }
        case 'TEST_CONNECTION': {
          const result = await handleTestConnection(message.payload || {});
          sendResponse(result);
          break;
        }
        case 'START_SYNC': {
          const started = await handleStartSync({ ...(message.payload || {}), trigger: 'manual' });
          sendResponse(started);
          break;
        }
        case 'CANCEL_SYNC': {
          const cancelled = await handleCancelSync();
          sendResponse(cancelled);
          break;
        }
        case 'DISMISS_REMINDER': {
          const reminder = await handleDismissReminder();
          sendResponse({ ok: true, reminder });
          break;
        }
        case 'CLEAR_PERSISTENT_ERROR': {
          const reminder = await handleClearPersistentError();
          sendResponse({ ok: true, reminder });
          break;
        }
        case 'GET_DIAGNOSTICS': {
          const report = await buildSanitizedDiagnostics();
          sendResponse({ ok: true, report });
          break;
        }
        case 'GET_LAST_BOOKS': {
          const stored = await chrome.storage.local.get(STORAGE_KEYS.LAST_BOOKS);
          sendResponse({ ok: true, books: stored[STORAGE_KEYS.LAST_BOOKS] || [] });
          break;
        }
        default: {
          sendResponse({ ok: false, error: `Unknown message type: ${message?.type}` });
        }
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});

// ============================================================================
// Context Menu Setup (Right-Click Extension Icon Dropdown)
// ============================================================================

async function registerActionContextMenus() {
  if (!chrome.contextMenus?.removeAll || !chrome.contextMenus?.create) return;
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.SYNC_NOW,
      title: 'Sync Kindle Library Now',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.OPEN_SHEET,
      title: 'Open My Google Sheet',
      contexts: ['action']
    });
  } catch (err) {
    console.error('Failed to register action context menus:', err);
  }
}

// ============================================================================
// Storage & State Helpers
// ============================================================================

async function getSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(stored[STORAGE_KEYS.SETTINGS] || {}) };
}

async function getReminderState() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.REMINDER_STATE);
  return { ...DEFAULT_REMINDER_STATE, ...(stored[STORAGE_KEYS.REMINDER_STATE] || {}) };
}

async function getSyncState() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.SYNC_STATE);
  const state = { ...DEFAULT_SYNC_STATE, ...(stored[STORAGE_KEYS.SYNC_STATE] || {}) };

  if (state.status === 'running' && !activeAbortController) {
    const updatedMs = state.updatedAt ? Date.parse(state.updatedAt) : 0;
    if (!updatedMs || Date.now() - updatedMs > STALE_RUN_TIMEOUT_MS) {
      const recovered = {
        ...state,
        status: 'error',
        error: 'Previous sync was interrupted before completing. Please click Sync to try again.',
        message: 'Previous sync was interrupted.',
        percent: 0,
        updatedAt: new Date().toISOString()
      };
      await chrome.storage.local.set({ [STORAGE_KEYS.SYNC_STATE]: recovered });
      return recovered;
    }
  }
  return state;
}

async function getHydratedState() {
  const [settings, syncState, reminderState, booksObj] = await Promise.all([
    getSettings(),
    getSyncState(),
    getReminderState(),
    chrome.storage.local.get(STORAGE_KEYS.LAST_BOOKS)
  ]);
  const lastBooks = booksObj[STORAGE_KEYS.LAST_BOOKS] || [];
  const evalResult = evaluateReminder({ settings, reminderState });
  return {
    settings,
    syncState,
    reminder: {
      ...evalResult,
      message: formatReminderMessage(evalResult),
      lastSyncedAt: reminderState.lastSyncedAt,
      dismissedAt: reminderState.dismissedAt
    },
    cachedBookCount: lastBooks.length
  };
}

async function updateSyncState(patch) {
  const current = await getSyncState();
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString()
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.SYNC_STATE]: next });
  return next;
}

async function appendLog(level, stage, message) {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.LOGS);
    const logs = Array.isArray(stored[STORAGE_KEYS.LOGS]) ? stored[STORAGE_KEYS.LOGS] : [];
    logs.push({
      ts: new Date().toISOString(),
      level,
      stage,
      message: String(message)
    });
    const trimmed = logs.length > MAX_LOG_ENTRIES ? logs.slice(-MAX_LOG_ENTRIES) : logs;
    await chrome.storage.local.set({ [STORAGE_KEYS.LOGS]: trimmed });
  } catch {
    // Non-critical logging error
  }
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    if (color) {
      await chrome.action.setBadgeBackgroundColor({ color });
    }
  } catch {
    // Ignore badge errors on browsers with restricted action APIs
  }
}

// ============================================================================
// Notifications, Reminders & Optional Background Auto-Sync
// ============================================================================

async function ensureReminderAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create) return;
  const existing = await chrome.alarms.get(REMINDER_ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(REMINDER_ALARM_NAME, {
      delayInMinutes: 1,
      periodInMinutes: REMINDER_CHECK_PERIOD_MINUTES
    });
  }
}

async function scheduleAutoSyncRetryAlarm(delayMinutes) {
  if (!chrome.alarms?.create) return;
  const mins = Math.max(1, Number(delayMinutes || DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES));
  chrome.alarms.create(AUTOSYNC_RETRY_ALARM_NAME, { delayInMinutes: mins });
}

async function clearAutoSyncRetryAlarm() {
  if (!chrome.alarms?.clear) return;
  try {
    await chrome.alarms.clear(AUTOSYNC_RETRY_ALARM_NAME);
  } catch {
    // Ignore
  }
}

async function clearReminderNotification() {
  if (!chrome.notifications?.clear) return;
  try {
    await chrome.notifications.clear(REMINDER_NOTIFICATION_ID);
  } catch {
    // Ignore if already dismissed
  }
}

async function showStatusNotification(title, message, requireInteraction = false) {
  if (!chrome.notifications?.create) return;
  const iconUrl = chrome.runtime.getURL('icons/icon-128.png');
  try {
    await chrome.notifications.create(STATUS_NOTIFICATION_ID, {
      type: 'basic',
      iconUrl,
      title,
      message,
      requireInteraction
    });
  } catch {
    // Fallback for browsers (e.g. Firefox) that reject `requireInteraction`
    try {
      await chrome.notifications.create(STATUS_NOTIFICATION_ID, {
        type: 'basic',
        iconUrl,
        title,
        message
      });
    } catch (err) {
      await appendLog('warn', 'notifications', `Status notification failed: ${err?.message || err}`);
    }
  }
}

async function showReminderNotification(evaluation) {
  if (!chrome.notifications?.create) return;
  const iconUrl = chrome.runtime.getURL('icons/icon-128.png');
  const title = 'Time to sync your Kindle library';
  const message = formatReminderMessage(evaluation);

  try {
    await chrome.notifications.create(REMINDER_NOTIFICATION_ID, {
      type: 'basic',
      iconUrl,
      title,
      message,
      priority: 1,
      requireInteraction: true,
      buttons: [
        { title: 'Sync Now' },
        { title: 'Dismiss until next cycle' }
      ]
    });
  } catch {
    try {
      await chrome.notifications.create(REMINDER_NOTIFICATION_ID, {
        type: 'basic',
        iconUrl,
        title,
        message
      });
    } catch (fallbackErr) {
      await appendLog('warn', 'reminder', `Notification could not be displayed: ${fallbackErr?.message || fallbackErr}`);
    }
  }
}

async function checkAndUpdateReminder() {
  const [settings, reminderState, syncState] = await Promise.all([
    getSettings(),
    getReminderState(),
    getSyncState()
  ]);

  if (syncState.status === 'running' && activeAbortController) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const evaluation = evaluateReminder({
    settings,
    reminderState,
    nowMs: Date.parse(nowIso)
  });

  // Preserve red '!' badge if an un-cleared persistent auto-sync error exists
  if (evaluation.persistentError) {
    await setBadge('!', '#DC2626');
    return evaluation;
  }

  // 1. Optional Background Auto-Sync (OFF by default)
  if (evaluation.shouldAutoSync) {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
    const stamped = recordAutoSyncAttempt(reminderState, nowIso);
    await chrome.storage.local.set({ [STORAGE_KEYS.REMINDER_STATE]: stamped });

    if (!isOnline) {
      // Device woke up offline: schedule configured retry (or raise persistent error if retries exhausted)
      await handleAutoSyncFailureOutcome({
        errorMessage: 'Device appears to be offline while attempting scheduled auto-sync.',
        isAuthError: false,
        isOnline: false,
        loginUrl: null,
        settings
      });
      return evaluation;
    }

    const attemptLabel =
      evaluation.autoSyncRetryCount > 0
        ? `retry ${evaluation.autoSyncRetryCount}/${evaluation.autoSyncMaxRetries}`
        : 'initial scheduled attempt';
    await appendLog(
      'info',
      'autosync',
      `Scheduled auto-sync is due (${attemptLabel}, interval=${evaluation.autoSyncIntervalDays}d). Starting background sync.`
    );
    const started = await handleStartSync({ localOnly: false, trigger: 'auto' });
    if (started.ok) {
      return evaluation;
    }

    // Pre-flight config check failed (e.g. invalid URL or missing token) -> record failure
    await handleAutoSyncFailureOutcome({
      errorMessage: started.error || 'Auto-sync could not start.',
      isAuthError: false,
      isOnline: true,
      loginUrl: null,
      settings
    });
    return evaluation;
  }

  // 2. Sync Reminder Badge & Desktop Notification
  if (evaluation.isDue) {
    const nextReminderState = {
      ...reminderState,
      dueSince: reminderState.dueSince || nowIso
    };

    await setBadge('DUE', '#D97706');

    if (evaluation.shouldNotify) {
      await showReminderNotification(evaluation);
      nextReminderState.lastNotifiedAt = nowIso;
      await appendLog(
        'info',
        'reminder',
        `Displayed sync reminder notification (interval=${evaluation.intervalDays}d, repeat=${evaluation.repeatHours}h).`
      );
    }

    await chrome.storage.local.set({ [STORAGE_KEYS.REMINDER_STATE]: nextReminderState });
  } else {
    try {
      const currentBadge = await chrome.action.getBadgeText({});
      if (currentBadge === 'DUE') {
        await setBadge('', '#1E3A5F');
      }
    } catch {
      // Ignore
    }
    await clearReminderNotification();
  }

  return evaluation;
}

async function handleAutoSyncFailureOutcome({
  errorMessage,
  isAuthError = false,
  isOnline = true,
  loginUrl = null,
  settings
}) {
  const currentReminder = await getReminderState();
  const activeSettings = settings || (await getSettings());
  const result = recordAutoSyncFailure(currentReminder, {
    errorMessage,
    isAuthError,
    isOnline,
    loginUrl,
    settings: activeSettings,
    nowIso: new Date().toISOString()
  });

  await chrome.storage.local.set({ [STORAGE_KEYS.REMINDER_STATE]: result.state });

  if (result.outcome === 'retry_scheduled') {
    await scheduleAutoSyncRetryAlarm(result.retryDelayMinutes);
    await appendLog(
      'warn',
      'autosync',
      `Auto-sync failed (${result.category}): retry ${result.retryNumber}/${result.maxRetries} scheduled in ${result.retryDelayMinutes} min (${errorMessage}).`
    );
    await setBadge('…', '#D97706');
  } else {
    await clearAutoSyncRetryAlarm();
    await appendLog(
      'error',
      'autosync',
      `Auto-sync produced persistent error (${result.persistentError.code}): ${result.persistentError.message}`
    );
    await setBadge('!', '#DC2626');
    await showStatusNotification(
      result.persistentError.title,
      result.persistentError.message,
      true
    );
  }

  return result;
}

async function handleDismissReminder() {
  const [settings, reminderState] = await Promise.all([
    getSettings(),
    getReminderState()
  ]);
  const nowIso = new Date().toISOString();
  const nextState = recordReminderDismissed(reminderState, nowIso);
  await chrome.storage.local.set({ [STORAGE_KEYS.REMINDER_STATE]: nextState });
  await clearReminderNotification();
  await clearAutoSyncRetryAlarm();

  try {
    const currentBadge = await chrome.action.getBadgeText({});
    if (currentBadge === 'DUE') {
      await setBadge('', '#1E3A5F');
    }
  } catch {
    // Ignore
  }

  const evalResult = evaluateReminder({ settings, reminderState: nextState, nowMs: Date.parse(nowIso) });
  await appendLog(
    'info',
    'reminder',
    `User dismissed sync reminder until next cycle (next due: ${evalResult.nextDueAt || 'n/a'}).`
  );

  return {
    ...evalResult,
    message: formatReminderMessage(evalResult),
    lastSyncedAt: nextState.lastSyncedAt,
    dismissedAt: nextState.dismissedAt
  };
}

async function handleClearPersistentError() {
  const [settings, reminderState] = await Promise.all([
    getSettings(),
    getReminderState()
  ]);
  const nextState = clearPersistentAutoSyncError(reminderState);
  await chrome.storage.local.set({ [STORAGE_KEYS.REMINDER_STATE]: nextState });
  await clearAutoSyncRetryAlarm();
  await setBadge('', '#1E3A5F');

  await appendLog('info', 'autosync', 'User cleared persistent auto-sync error notice.');
  const evalResult = evaluateReminder({ settings, reminderState: nextState });

  return {
    ...evalResult,
    message: formatReminderMessage(evalResult),
    lastSyncedAt: nextState.lastSyncedAt,
    dismissedAt: nextState.dismissedAt
  };
}

// ============================================================================
// Command Handlers
// ============================================================================

async function runSheetPingSafe(webAppUrl, secretToken) {
  try {
    const data = await testConnection(webAppUrl, secretToken);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function handleTestConnection({ webAppUrl, secretToken, amazonDomain }) {
  const settings = await getSettings();
  const domain = amazonDomain || settings.amazonDomain || 'amazon.com';

  // Verify Google Sheet Web App AND Amazon Kindle Cloud Reader login in parallel
  const [sheetOutcome, amazonStatus] = await Promise.all([
    runSheetPingSafe(webAppUrl, secretToken),
    checkAmazonLogin(domain)
  ]);

  if (sheetOutcome.ok) {
    await appendLog(
      'info',
      'setup',
      `Connection test: sheet="${sheetOutcome.data.sheetName}" (books=${sheetOutcome.data.bookCount}), amazonSignedIn=${amazonStatus.signedIn} (${domain})`
    );
    return {
      ok: true,
      data: sheetOutcome.data,
      amazon: amazonStatus
    };
  }

  await appendLog(
    'error',
    'setup',
    `Connection test failed: ${sheetOutcome.error} (amazonSignedIn=${amazonStatus.signedIn})`
  );
  return {
    ok: false,
    error: sheetOutcome.error,
    amazon: amazonStatus
  };
}

async function handleCancelSync() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
    await appendLog('warn', 'sync', 'User cancelled active sync.');
  }
  await updateSyncState({
    status: 'idle',
    stage: '',
    message: 'Sync cancelled.',
    percent: 0,
    error: null
  });
  await setBadge('', '#1E3A5F');
  await checkAndUpdateReminder();
  return { ok: true };
}

async function handleStartSync(overrides = {}) {
  const currentState = await getSyncState();
  if (currentState.status === 'running' && activeAbortController) {
    return { ok: false, error: 'A sync is already in progress.' };
  }

  const settings = await getSettings();
  const mode = overrides.localOnly ? 'csv_only' : 'sheets';
  const trigger = overrides.trigger || 'manual';
  const domain = overrides.amazonDomain || settings.amazonDomain || 'amazon.com';
  const includeProgress = overrides.includeProgress ?? settings.includeProgress ?? true;
  const includeReturnedLoans = overrides.includeReturnedLoans ?? settings.includeReturnedLoans ?? true;
  const forceFullResync = overrides.forceFullResync ?? settings.forceFullResync ?? false;

  if (mode === 'sheets') {
    const urlCheck = validateWebAppUrl(settings.webAppUrl);
    if (!urlCheck.valid) {
      return { ok: false, error: urlCheck.error };
    }
    if (!String(settings.secretToken || '').trim()) {
      return { ok: false, error: 'Secret Token is missing. Complete Step 2 in the Settings tab first.' };
    }
  }

  activeAbortController = new AbortController();
  const startedAt = new Date().toISOString();

  await updateSyncState({
    status: 'running',
    mode,
    trigger,
    stage: 'auth',
    message: 'Checking Amazon login...',
    percent: 4,
    startedAt,
    loginUrl: null,
    error: null,
    warnings: []
  });
  await setBadge('...', '#1E3A5F');

  runSyncPipeline({
    mode,
    trigger,
    domain,
    webAppUrl: settings.webAppUrl,
    secretToken: settings.secretToken,
    includeProgress,
    includeReturnedLoans,
    forceFullResync,
    settings,
    signal: activeAbortController.signal
  });

  return { ok: true };
}

async function runSyncPipeline({
  mode,
  trigger,
  domain,
  webAppUrl,
  secretToken,
  includeProgress,
  includeReturnedLoans,
  forceFullResync,
  settings,
  signal
}) {
  const warnings = [];
  const notifyOutsidePopup = trigger === 'context_menu' || trigger === 'notification' || trigger === 'auto';
  const log = (level, stage, msg) => {
    void appendLog(level, stage, msg);
  };
  const onProgress = ({ stage, message, percent }) => {
    void updateSyncState({ stage, message, percent });
  };

  try {
    await appendLog(
      'info',
      'sync',
      `Starting sync (trigger=${trigger}, mode=${mode}, domain=${domain}, progress=${includeProgress}, loans=${includeReturnedLoans}, force=${forceFullResync})`
    );

    // Stage 1: Active Kindle Library Pagination
    const stage1Books = await fetchStage1Library(domain, { signal, onProgress, log });
    await appendLog('info', 'stage1', `Stage 1 complete: ${stage1Books.length} active library items.`);

    // Stage 2: Accurate Reading Percentage (Delta-Synced)
    let progressChecked = 0;
    let progressUpdated = 0;

    if (includeProgress && stage1Books.length > 0) {
      let syncMap = {};
      let percentMap = {};

      if (mode === 'sheets' && !forceFullResync) {
        onProgress({
          stage: 'stage2_map',
          message: 'Checking existing books in Google Sheet...',
          percent: 30
        });
        try {
          const maps = await fetchSyncMap(webAppUrl, secretToken, { signal });
          syncMap = maps.syncMap;
          percentMap = maps.percentMap;
          await appendLog(
            'info',
            'stage2',
            `Loaded delta sync map (${Object.keys(syncMap).length} books already in sheet).`
          );
        } catch (mapErr) {
          // If the token/deployment itself is unauthorized or misconfigured, fail fast instead of falling back
          const mapMsg = mapErr?.message || String(mapErr);
          if (/unauthorized|invalid secret token|sign-in or error page|not initialized|too many failed/i.test(mapMsg)) {
            throw mapErr;
          }
          warnings.push(`Delta-sync map lookup fell back to full progress check: ${mapMsg}`);
          await appendLog('warn', 'stage2', `syncMap fetch failed, falling back: ${mapMsg}`);
        }
      }

      const stage2Result = await fetchStage2Progress(
        domain,
        stage1Books,
        { syncMap, percentMap, forceFullResync: forceFullResync || mode === 'csv_only' },
        { signal, onProgress, log }
      );
      progressChecked = stage2Result.checkedCount;
      progressUpdated = stage2Result.updatedCount;
      if (stage2Result.warnings.length > 0) {
        warnings.push(...stage2Result.warnings);
      }
    }

    // Stage 3: Historical & Returned Library Loans (Non-Fatal)
    let stage3Books = [];
    if (includeReturnedLoans) {
      const stage3Result = await fetchStage3MycdLoans(domain, { signal, onProgress, log });
      stage3Books = stage3Result.books || [];
      if (stage3Result.warning) {
        warnings.push(stage3Result.warning);
      }
    }

    // Merge Stage 1/2 + Stage 3 by ASIN and normalize authors to user's preferred format
    const authorFormat = normalizeAuthorFormat(settings?.authorFormat);
    const mergedBooks = mergeLibraryRecords(stage1Books, stage3Books, { authorFormat });
    const returnedLoanCount = mergedBooks.filter((b) => b.loanStatus === 'Returned Loan').length;
    await appendLog(
      'info',
      'merge',
      `Merged library: ${mergedBooks.length} unique books (${returnedLoanCount} returned library loans).`
    );

    await chrome.storage.local.set({ [STORAGE_KEYS.LAST_BOOKS]: mergedBooks });

    // Stage 4: Send Batches to Google Sheet (unless local CSV-only mode)
    let sheetResult = {
      added: 0,
      updated: 0,
      unchanged: 0,
      manualRowsPreserved: 0,
      syncedAt: new Date().toISOString()
    };

    if (mode === 'sheets') {
      onProgress({
        stage: 'sheets',
        message: `Sending ${mergedBooks.length} books to Google Sheet...`,
        percent: 86
      });

      sheetResult = await pushBooksInBatches(webAppUrl, secretToken, mergedBooks, {
        batchSize: 200,
        forceResetProgress: forceFullResync,
        signal,
        log,
        onBatchProgress: ({ batchIndex, totalBatches }) => {
          const pct = 86 + Math.round(((batchIndex - 1) / totalBatches) * 12);
          onProgress({
            stage: 'sheets',
            message:
              totalBatches > 1
                ? `Sending to Google Sheet (batch ${batchIndex}/${totalBatches})...`
                : 'Sending to Google Sheet...',
            percent: pct
          });
        }
      });
    }

    const completedAt = sheetResult.syncedAt || new Date().toISOString();

    const lastResult = {
      mode,
      trigger,
      totalExtracted: mergedBooks.length,
      returnedLoanCount,
      progressChecked,
      progressUpdated,
      added: sheetResult.added,
      updated: sheetResult.updated,
      unchanged: sheetResult.unchanged,
      manualRowsPreserved: sheetResult.manualRowsPreserved,
      warningCount: warnings.length,
      warnings,
      completedAt
    };

    if (mode === 'sheets') {
      const currentReminder = await getReminderState();
      const nextReminder = recordSyncCompleted(currentReminder, completedAt);
      await chrome.storage.local.set({ [STORAGE_KEYS.REMINDER_STATE]: nextReminder });
      await clearReminderNotification();
      await clearAutoSyncRetryAlarm();
    }

    const summaryLine =
      mode === 'csv_only'
        ? `Extracted ${mergedBooks.length} books. Your CSV backup is ready.`
        : `${sheetResult.added} added, ${sheetResult.updated} updated, ${sheetResult.unchanged} unchanged.`;

    await updateSyncState({
      status: 'success',
      stage: 'done',
      message: mode === 'csv_only' ? summaryLine : `Sync complete! ${summaryLine}`,
      percent: 100,
      warnings,
      error: null,
      lastResult
    });

    await setBadge('OK', '#16A34A');
    if (notifyOutsidePopup) {
      const title = trigger === 'auto' ? 'Kindle Library Auto-Synced' : 'Kindle Sync Complete';
      await showStatusNotification(title, summaryLine);
    }

    await appendLog(
      'info',
      'sync',
      `Sync completed successfully (trigger=${trigger}): extracted=${mergedBooks.length}, added=${sheetResult.added}, updated=${sheetResult.updated}, unchanged=${sheetResult.unchanged}, warnings=${warnings.length}`
    );
  } catch (err) {
    if (err instanceof SyncCancelledError) {
      await updateSyncState({
        status: 'idle',
        stage: '',
        message: 'Sync cancelled.',
        percent: 0,
        error: null
      });
      await setBadge('', '#1E3A5F');
      await checkAndUpdateReminder();
      return;
    }

    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;

    if (err instanceof AmazonAuthError) {
      await appendLog('warn', 'auth', err.message);
      await updateSyncState({
        status: 'auth_required',
        stage: 'auth',
        message: err.message,
        percent: 0,
        loginUrl: err.loginUrl,
        error: err.message
      });

      if (trigger === 'auto') {
        await handleAutoSyncFailureOutcome({
          errorMessage: err.message,
          isAuthError: true,
          isOnline,
          loginUrl: err.loginUrl,
          settings
        });
      } else {
        await setBadge('!', '#D97706');
        if (notifyOutsidePopup) {
          await showStatusNotification(
            'Amazon Sign-In Required',
            'Click this notification to open Kindle Cloud Reader and sign in, then sync again.'
          );
        }
      }
      return;
    }

    const errMsg = err?.message || String(err);
    await appendLog('error', 'sync', `Sync failed: ${errMsg}`);
    await updateSyncState({
      status: 'error',
      stage: 'error',
      message: 'Sync failed.',
      percent: 0,
      error: errMsg,
      warnings
    });

    if (trigger === 'auto') {
      await handleAutoSyncFailureOutcome({
        errorMessage: errMsg,
        isAuthError: false,
        isOnline,
        loginUrl: null,
        settings
      });
    } else {
      await setBadge('!', '#DC2626');
      if (notifyOutsidePopup) {
        await showStatusNotification('Kindle Sync Failed', errMsg);
      }
    }
  } finally {
    activeAbortController = null;
  }
}

async function buildSanitizedDiagnostics() {
  const [settings, syncState, reminderState, logsObj] = await Promise.all([
    getSettings(),
    getSyncState(),
    getReminderState(),
    chrome.storage.local.get(STORAGE_KEYS.LOGS)
  ]);

  const rawLogs = Array.isArray(logsObj[STORAGE_KEYS.LOGS]) ? logsObj[STORAGE_KEYS.LOGS] : [];
  const secrets = [settings.secretToken, settings.webAppUrl];
  const manifest = chrome.runtime.getManifest();
  const reminderEval = evaluateReminder({ settings, reminderState });

  const sanitizedLogs = sanitizeDiagnosticsLog(rawLogs, secrets);
  const sanitizedError = syncState.error
    ? sanitizeDiagnosticsLog([syncState.error], secrets)[0]
    : null;
  const sanitizedWarnings = sanitizeDiagnosticsLog(syncState.warnings || [], secrets);
  const sanitizedPersistentError = reminderEval.persistentError
    ? {
        ...reminderEval.persistentError,
        message: sanitizeDiagnosticsLog([reminderEval.persistentError.message], secrets)[0]
      }
    : null;

  return JSON.stringify(
    {
      extension: manifest.name,
      version: manifest.version,
      generatedAt: new Date().toISOString(),
      config: {
        amazonDomain: settings.amazonDomain,
        authorFormat: normalizeAuthorFormat(settings.authorFormat),
        hasWebAppUrl: Boolean(settings.webAppUrl),
        hasSecretToken: Boolean(settings.secretToken),
        connectionVerified: Boolean(settings.connectionVerified),
        includeProgress: Boolean(settings.includeProgress),
        includeReturnedLoans: Boolean(settings.includeReturnedLoans),
        forceFullResync: Boolean(settings.forceFullResync),
        autoSyncEnabled: settings.autoSyncEnabled !== false,
        autoSyncIntervalDays: reminderEval.autoSyncIntervalDays,
        autoSyncMaxRetries: reminderEval.autoSyncMaxRetries,
        autoSyncRetryDelayMinutes: reminderEval.autoSyncRetryDelayMinutes,
        reminderEnabled: settings.reminderEnabled === true,
        reminderIntervalDays: reminderEval.intervalDays,
        reminderRepeatHours: reminderEval.repeatHours
      },
      reminder: {
        isDue: reminderEval.isDue,
        shouldAutoSync: reminderEval.shouldAutoSync,
        autoSyncNextDueAt: reminderEval.autoSyncNextDueAt,
        nextDueAt: reminderEval.nextDueAt,
        daysSinceLastSync: reminderEval.daysSinceLastSync,
        autoSyncRetryCount: reminderEval.autoSyncRetryCount,
        autoSyncNextRetryAt: reminderEval.autoSyncNextRetryAt,
        persistentError: sanitizedPersistentError
      },
      status: syncState.status,
      stage: syncState.stage,
      lastResult: syncState.lastResult
        ? {
            trigger: syncState.lastResult.trigger,
            totalExtracted: syncState.lastResult.totalExtracted,
            returnedLoanCount: syncState.lastResult.returnedLoanCount,
            added: syncState.lastResult.added,
            updated: syncState.lastResult.updated,
            unchanged: syncState.lastResult.unchanged,
            warningCount: syncState.lastResult.warningCount,
            completedAt: syncState.lastResult.completedAt
          }
        : null,
      error: sanitizedError,
      warnings: sanitizedWarnings,
      logs: sanitizedLogs
    },
    null,
    2
  );
}
