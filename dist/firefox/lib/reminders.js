/**
 * Pure background auto-sync and sync-reminder scheduling helpers
 * for Kindle-to-Sheets Sync.
 *
 * Defaults:
 *   - Background auto-sync: ON by default, every 7 days (configurable 1..99 days)
 *   - Sync reminder:        OFF by default, every 7 days (configurable 1..99 days)
 *   - Auto-sync retries:    3 retries, 60 min apart for transient/offline errors
 *   - Permanent/auth/config errors (e.g. invalid secret token, expired Amazon login)
 *     or exhausted retries produce a persistent visible error until cleared or synced.
 */

export const MS_PER_MINUTE = 60 * 1000;
export const MS_PER_HOUR = 60 * MS_PER_MINUTE;
export const MS_PER_DAY = 24 * MS_PER_HOUR;

export const MIN_INTERVAL_DAYS = 1;
export const MAX_INTERVAL_DAYS = 99;
export const DEFAULT_AUTO_SYNC_INTERVAL_DAYS = 7;
export const DEFAULT_REMINDER_INTERVAL_DAYS = 7;
export const MIN_REMINDER_INTERVAL_DAYS = MIN_INTERVAL_DAYS;
export const MAX_REMINDER_INTERVAL_DAYS = MAX_INTERVAL_DAYS;

export const DEFAULT_REMINDER_REPEAT_HOURS = 24;         // Re-notify daily while overdue
export const DEFAULT_AUTO_SYNC_MAX_RETRIES = 3;          // Default: retry 3 times if offline/transient
export const DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES = 60; // Default: wait 60 min between retries
export const MAX_AUTO_SYNC_RETRIES = 10;
export const MIN_AUTO_SYNC_RETRY_DELAY_MINUTES = 5;
export const MAX_AUTO_SYNC_RETRY_DELAY_MINUTES = 1440;   // 24 hours

export const DEFAULT_REMINDER_STATE = {
  lastSyncedAt: null,
  dismissedAt: null,
  configuredAt: null,
  lastNotifiedAt: null,
  lastAutoSyncAttemptAt: null,
  autoSyncRetryCount: 0,
  autoSyncNextRetryAt: null,
  persistentError: null,
  dueSince: null
};

/**
 * Clamps and normalizes a schedule interval in days (1..99, default 7).
 */
export function normalizeIntervalDays(raw, fallback = DEFAULT_AUTO_SYNC_INTERVAL_DAYS) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < MIN_INTERVAL_DAYS) {
    return fallback;
  }
  return Math.min(MAX_INTERVAL_DAYS, Math.round(num));
}

export function normalizeReminderIntervalDays(raw) {
  return normalizeIntervalDays(raw, DEFAULT_REMINDER_INTERVAL_DAYS);
}

export function normalizeAutoSyncIntervalDays(raw) {
  return normalizeIntervalDays(raw, DEFAULT_AUTO_SYNC_INTERVAL_DAYS);
}

/**
 * Normalizes repeat notification cadence in hours (0 = popup/badge only, >= 1 = hours).
 */
export function normalizeReminderRepeatHours(raw) {
  if (raw === 0 || raw === '0') return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return DEFAULT_REMINDER_REPEAT_HOURS;
  }
  return Math.min(168, Math.round(num));
}

/**
 * Normalizes max auto-sync retries (0..10, default 3).
 */
export function normalizeAutoSyncMaxRetries(raw) {
  if (raw === 0 || raw === '0') return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return DEFAULT_AUTO_SYNC_MAX_RETRIES;
  }
  return Math.min(MAX_AUTO_SYNC_RETRIES, Math.round(num));
}

/**
 * Normalizes delay between auto-sync retries in minutes (5..1440, default 60).
 */
export function normalizeAutoSyncRetryDelayMinutes(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < MIN_AUTO_SYNC_RETRY_DELAY_MINUTES) {
    return DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES;
  }
  return Math.min(MAX_AUTO_SYNC_RETRY_DELAY_MINUTES, Math.round(num));
}

/**
 * Classifies an auto-sync failure so transient/offline errors can retry automatically
 * while permanent auth/config errors (e.g. invalid secret token, expired Amazon login,
 * bad deployment permissions) immediately produce a persistent visible error and pause retries.
 *
 * @param {string} errorMessage
 * @param {{ isAuthError?: boolean, isOnline?: boolean }} context
 * @return {'transient' | 'auth' | 'config' | 'permanent'}
 */
export function classifyAutoSyncFailure(errorMessage = '', { isAuthError = false, isOnline = true } = {}) {
  if (isAuthError) {
    return 'auth';
  }

  const msg = String(errorMessage || '');
  if (
    /unauthorized|invalid secret token|missing secret token|not initialized|too many failed|sign-in or error page|who has access|not look like a valid url|end with \/exec|google sheet link|\/dev test url|library.*tab does not exist/i.test(
      msg
    )
  ) {
    return 'config';
  }

  if (
    isOnline === false ||
    /failed to fetch|networkerror|network request failed|internet_disconnected|offline|timeout|timed out|abort|http 429|http 50[0234]/i.test(
      msg
    )
  ) {
    return 'transient';
  }

  return 'permanent';
}

/**
 * Anchor timestamp (ms) for reminders: latest of `lastSyncedAt`, `dismissedAt`, `configuredAt`.
 */
export function getReminderAnchorMs(reminderState = {}) {
  const candidates = [
    reminderState.lastSyncedAt,
    reminderState.dismissedAt,
    reminderState.configuredAt
  ]
    .map((ts) => (ts ? Date.parse(ts) : NaN))
    .filter((ms) => Number.isFinite(ms));

  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

/**
 * Anchor timestamp (ms) for background auto-sync: latest of `lastSyncedAt`, `configuredAt`.
 */
export function getAutoSyncAnchorMs(reminderState = {}) {
  const candidates = [
    reminderState.lastSyncedAt,
    reminderState.configuredAt
  ]
    .map((ts) => (ts ? Date.parse(ts) : NaN))
    .filter((ms) => Number.isFinite(ms));

  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

/**
 * Evaluates independent schedules for:
 *   1. Automatic background sync (ON by default, 1..99 days, default 7)
 *   2. Sync reminders (OFF by default, 1..99 days, default 7)
 */
export function evaluateReminder({ settings = {}, reminderState = {}, nowMs = Date.now() }) {
  const autoSyncEnabled = settings.autoSyncEnabled !== false; // ON by default
  const enabled = settings.reminderEnabled === true;          // OFF by default
  const isConfigured = Boolean(settings.webAppUrl && settings.secretToken);

  const autoSyncIntervalDays = normalizeAutoSyncIntervalDays(
    settings.autoSyncIntervalDays ?? settings.reminderIntervalDays
  );
  const intervalDays = normalizeReminderIntervalDays(settings.reminderIntervalDays);
  const repeatHours = normalizeReminderRepeatHours(settings.reminderRepeatHours);
  const autoSyncMaxRetries = normalizeAutoSyncMaxRetries(settings.autoSyncMaxRetries);
  const autoSyncRetryDelayMinutes = normalizeAutoSyncRetryDelayMinutes(
    settings.autoSyncRetryDelayMinutes
  );

  const retryCount = Math.max(0, Number(reminderState.autoSyncRetryCount || 0));
  const nextRetryAt = reminderState.autoSyncNextRetryAt || null;
  const persistentError = reminderState.persistentError || null;

  const lastSyncedMs = reminderState.lastSyncedAt ? Date.parse(reminderState.lastSyncedAt) : NaN;
  const daysSinceLastSync = Number.isFinite(lastSyncedMs)
    ? Math.max(0, Math.floor((nowMs - lastSyncedMs) / MS_PER_DAY))
    : null;

  if ((!enabled && !autoSyncEnabled) || !isConfigured) {
    return {
      enabled,
      autoSyncEnabled,
      isConfigured,
      isDue: false,
      shouldNotify: false,
      shouldAutoSync: false,
      nextDueAt: null,
      autoSyncNextDueAt: null,
      daysSinceLastSync,
      daysOverdue: 0,
      intervalDays,
      autoSyncIntervalDays,
      repeatHours,
      autoSyncMaxRetries,
      autoSyncRetryDelayMinutes,
      autoSyncRetryCount: retryCount,
      autoSyncNextRetryAt: nextRetryAt,
      persistentError
    };
  }

  // 1. Evaluate Automatic Background Sync schedule
  let autoSyncNextDueAt = null;
  let shouldAutoSync = false;
  const autoAnchorMs = getAutoSyncAnchorMs(reminderState);

  if (autoSyncEnabled && autoAnchorMs !== null) {
    const autoDueMs = autoAnchorMs + autoSyncIntervalDays * MS_PER_DAY;
    autoSyncNextDueAt = new Date(autoDueMs).toISOString();

    if (nowMs >= autoDueMs && !persistentError) {
      if (nextRetryAt) {
        const nextRetryMs = Date.parse(nextRetryAt);
        if (Number.isFinite(nextRetryMs) && nowMs >= nextRetryMs && retryCount <= autoSyncMaxRetries) {
          shouldAutoSync = true;
        }
      } else {
        const lastAttemptMs = reminderState.lastAutoSyncAttemptAt
          ? Date.parse(reminderState.lastAutoSyncAttemptAt)
          : NaN;
        if (!Number.isFinite(lastAttemptMs) || lastAttemptMs < autoDueMs) {
          shouldAutoSync = true;
        }
      }
    }
  }

  // 2. Evaluate Sync Reminder schedule
  let nextDueAt = null;
  let isDue = false;
  let shouldNotify = false;
  let daysOverdue = 0;
  const reminderAnchorMs = getReminderAnchorMs(reminderState);

  if (enabled && reminderAnchorMs !== null) {
    const reminderDueMs = reminderAnchorMs + intervalDays * MS_PER_DAY;
    nextDueAt = new Date(reminderDueMs).toISOString();

    if (nowMs >= reminderDueMs) {
      isDue = true;
      daysOverdue = Math.max(0, Math.floor((nowMs - reminderDueMs) / MS_PER_DAY));
      if (repeatHours > 0) {
        const lastNotifiedMs = reminderState.lastNotifiedAt
          ? Date.parse(reminderState.lastNotifiedAt)
          : NaN;
        if (!Number.isFinite(lastNotifiedMs) || lastNotifiedMs < reminderDueMs) {
          shouldNotify = true;
        } else if (nowMs - lastNotifiedMs >= repeatHours * MS_PER_HOUR) {
          shouldNotify = true;
        }
      }
    }
  }

  return {
    enabled,
    autoSyncEnabled,
    isConfigured: true,
    isDue,
    shouldNotify,
    shouldAutoSync,
    nextDueAt,
    autoSyncNextDueAt,
    daysSinceLastSync,
    daysOverdue,
    intervalDays,
    autoSyncIntervalDays,
    repeatHours,
    autoSyncMaxRetries,
    autoSyncRetryDelayMinutes,
    autoSyncRetryCount: retryCount,
    autoSyncNextRetryAt: nextRetryAt,
    persistentError
  };
}

/**
 * Returns updated reminderState after a successful Google Sheets sync.
 */
export function recordSyncCompleted(reminderState = {}, syncedAtIso = new Date().toISOString()) {
  return {
    ...DEFAULT_REMINDER_STATE,
    ...reminderState,
    lastSyncedAt: syncedAtIso,
    dismissedAt: null,
    lastNotifiedAt: null,
    lastAutoSyncAttemptAt: null,
    autoSyncRetryCount: 0,
    autoSyncNextRetryAt: null,
    persistentError: null,
    dueSince: null
  };
}

/**
 * Returns updated reminderState after the user explicitly dismisses the reminder
 * until the next full reminder cycle.
 */
export function recordReminderDismissed(reminderState = {}, dismissedAtIso = new Date().toISOString()) {
  return {
    ...DEFAULT_REMINDER_STATE,
    ...reminderState,
    dismissedAt: dismissedAtIso,
    lastNotifiedAt: null,
    dueSince: null
  };
}

/**
 * Records that an auto-sync attempt has started.
 */
export function recordAutoSyncAttempt(reminderState = {}, attemptedAtIso = new Date().toISOString()) {
  return {
    ...DEFAULT_REMINDER_STATE,
    ...reminderState,
    lastAutoSyncAttemptAt: attemptedAtIso
  };
}

/**
 * Handles a failed background auto-sync attempt.
 */
export function recordAutoSyncFailure(
  reminderState = {},
  {
    errorMessage = 'Background auto-sync failed.',
    isAuthError = false,
    isOnline = true,
    loginUrl = null,
    settings = {},
    nowIso = new Date().toISOString()
  } = {}
) {
  const maxRetries = normalizeAutoSyncMaxRetries(settings.autoSyncMaxRetries);
  const retryDelayMinutes = normalizeAutoSyncRetryDelayMinutes(settings.autoSyncRetryDelayMinutes);
  const category = classifyAutoSyncFailure(errorMessage, { isAuthError, isOnline });
  const prevRetryCount = Math.max(0, Number(reminderState.autoSyncRetryCount || 0));
  const nowMs = Date.parse(nowIso) || Date.now();

  if (category === 'transient' && prevRetryCount < maxRetries) {
    const nextRetryCount = prevRetryCount + 1;
    const nextRetryAt = new Date(nowMs + retryDelayMinutes * MS_PER_MINUTE).toISOString();
    return {
      outcome: 'retry_scheduled',
      category,
      retryNumber: nextRetryCount,
      maxRetries,
      retryDelayMinutes,
      nextRetryAt,
      state: {
        ...DEFAULT_REMINDER_STATE,
        ...reminderState,
        lastAutoSyncAttemptAt: nowIso,
        autoSyncRetryCount: nextRetryCount,
        autoSyncNextRetryAt: nextRetryAt
      }
    };
  }

  const totalAttempts = prevRetryCount + 1;
  let title;
  let code;

  if (category === 'auth') {
    code = 'auth';
    title = 'Auto-sync failed — Amazon sign-in required';
  } else if (category === 'config') {
    code = 'config';
    title = 'Auto-sync failed — Check Google Sheet settings';
  } else if (category === 'transient') {
    code = 'retries_exhausted';
    title =
      maxRetries > 0
        ? `Auto-sync failed after ${maxRetries} ${maxRetries === 1 ? 'retry' : 'retries'}`
        : 'Auto-sync failed — Connection error';
  } else {
    code = 'error';
    title = 'Auto-sync failed — Action needed';
  }

  const persistentError = {
    code,
    title,
    message: String(errorMessage || 'Background auto-sync could not complete.'),
    occurredAt: nowIso,
    attempts: totalAttempts,
    maxRetries,
    loginUrl: loginUrl || null
  };

  return {
    outcome: 'persistent_error',
    category,
    retryNumber: prevRetryCount,
    maxRetries,
    retryDelayMinutes,
    nextRetryAt: null,
    persistentError,
    state: {
      ...DEFAULT_REMINDER_STATE,
      ...reminderState,
      lastAutoSyncAttemptAt: nowIso,
      autoSyncRetryCount: prevRetryCount,
      autoSyncNextRetryAt: null,
      persistentError
    }
  };
}

/**
 * Explicitly clears a persistent auto-sync error after the user acknowledges/dismisses it.
 */
export function clearPersistentAutoSyncError(reminderState = {}) {
  return {
    ...DEFAULT_REMINDER_STATE,
    ...reminderState,
    autoSyncRetryCount: 0,
    autoSyncNextRetryAt: null,
    persistentError: null
  };
}

/**
 * Formats a human-friendly reminder message for both popup banner and OS notification.
 */
export function formatReminderMessage(evaluation) {
  if (evaluation.daysSinceLastSync !== null) {
    const dayWord = evaluation.daysSinceLastSync === 1 ? 'day' : 'days';
    return `It has been ${evaluation.daysSinceLastSync} ${dayWord} since your last Kindle library sync. Sync now to keep your reading progress and Libby loans up to date.`;
  }
  return 'It is time to sync your Kindle library to Google Sheets to keep your reading progress and library loans up to date.';
}
