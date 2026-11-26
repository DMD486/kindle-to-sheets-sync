import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_AUTO_SYNC_INTERVAL_DAYS,
  DEFAULT_AUTO_SYNC_MAX_RETRIES,
  DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES,
  DEFAULT_REMINDER_INTERVAL_DAYS,
  MAX_INTERVAL_DAYS,
  MIN_INTERVAL_DAYS,
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MINUTE,
  classifyAutoSyncFailure,
  clearPersistentAutoSyncError,
  evaluateReminder,
  formatReminderMessage,
  normalizeAutoSyncIntervalDays,
  normalizeAutoSyncMaxRetries,
  normalizeAutoSyncRetryDelayMinutes,
  normalizeReminderIntervalDays,
  recordAutoSyncAttempt,
  recordAutoSyncFailure,
  recordReminderDismissed,
  recordSyncCompleted
} from '../extension/lib/reminders.js';

const CONNECTED_BASE = {
  webAppUrl: 'https://script.google.com/macros/s/AKfycb123/exec',
  secretToken: 'k2s_1234567890abcdef'
};

test('Defaults: Auto-sync is ON (7 days), Reminder is OFF (7 days), bounds are 1..99 days', () => {
  assert.equal(MIN_INTERVAL_DAYS, 1);
  assert.equal(MAX_INTERVAL_DAYS, 99);
  assert.equal(DEFAULT_AUTO_SYNC_INTERVAL_DAYS, 7);
  assert.equal(DEFAULT_REMINDER_INTERVAL_DAYS, 7);

  const syncMs = Date.parse('2026-01-01T12:00:00.000Z');
  const state = recordSyncCompleted({}, new Date(syncMs).toISOString());

  // With only connection credentials (all schedule flags omitted):
  // Auto-sync defaults ON (7d), Reminder defaults OFF (7d)
  const day6 = evaluateReminder({
    settings: CONNECTED_BASE,
    reminderState: state,
    nowMs: syncMs + 6 * MS_PER_DAY
  });
  assert.equal(day6.autoSyncEnabled, true);
  assert.equal(day6.enabled, false);
  assert.equal(day6.shouldAutoSync, false);
  assert.equal(day6.isDue, false);
  assert.equal(day6.autoSyncNextDueAt, new Date(syncMs + 7 * MS_PER_DAY).toISOString());

  const day7 = evaluateReminder({
    settings: CONNECTED_BASE,
    reminderState: state,
    nowMs: syncMs + 7 * MS_PER_DAY
  });
  assert.equal(day7.shouldAutoSync, true);
  assert.equal(day7.isDue, false, 'Reminder is OFF by default');

  // Interval bounds clamping: 1..99 days, fallback 7
  assert.equal(normalizeAutoSyncIntervalDays(0), 7);
  assert.equal(normalizeAutoSyncIntervalDays(-5), 7);
  assert.equal(normalizeAutoSyncIntervalDays(1), 1);
  assert.equal(normalizeAutoSyncIntervalDays(99), 99);
  assert.equal(normalizeAutoSyncIntervalDays(120), 99);
  assert.equal(normalizeReminderIntervalDays(0), 7);
  assert.equal(normalizeReminderIntervalDays(1), 1);
  assert.equal(normalizeReminderIntervalDays(99), 99);
  assert.equal(normalizeReminderIntervalDays(365), 99);
});

test('Opt-in reminders default to 7 days and keep reminding until dismissed or synced', () => {
  const syncMs = Date.parse('2026-01-01T12:00:00.000Z');
  let state = recordSyncCompleted({}, new Date(syncMs).toISOString());

  const reminderSettings = {
    ...CONNECTED_BASE,
    autoSyncEnabled: false,
    reminderEnabled: true,
    reminderRepeatHours: 24
  };

  // Day 6: not due
  const day6 = evaluateReminder({
    settings: reminderSettings,
    reminderState: state,
    nowMs: syncMs + 6 * MS_PER_DAY
  });
  assert.equal(day6.isDue, false);
  assert.equal(day6.shouldNotify, false);

  // Day 7: due and triggers notification
  const dueMs = syncMs + 7 * MS_PER_DAY;
  const day7 = evaluateReminder({
    settings: reminderSettings,
    reminderState: state,
    nowMs: dueMs
  });
  assert.equal(day7.isDue, true);
  assert.equal(day7.shouldNotify, true);
  assert.equal(day7.daysSinceLastSync, 7);
  assert.match(formatReminderMessage(day7), /7 days/);

  state = { ...state, lastNotifiedAt: new Date(dueMs).toISOString() };

  // 6 hours later: still overdue, no repeat popup yet
  const plus6h = evaluateReminder({
    settings: reminderSettings,
    reminderState: state,
    nowMs: dueMs + 6 * MS_PER_HOUR
  });
  assert.equal(plus6h.isDue, true);
  assert.equal(plus6h.shouldNotify, false);

  // 24 hours later: repeats notification
  const plus24h = evaluateReminder({
    settings: reminderSettings,
    reminderState: state,
    nowMs: dueMs + 24 * MS_PER_HOUR
  });
  assert.equal(plus24h.isDue, true);
  assert.equal(plus24h.shouldNotify, true);
});

test('Dismissing reminder hides it until the next cycle, while independent auto-sync interval stays separate', () => {
  const syncMs = Date.parse('2026-01-01T12:00:00.000Z');
  let state = recordSyncCompleted({}, new Date(syncMs).toISOString());

  const dualSettings = {
    ...CONNECTED_BASE,
    autoSyncEnabled: true,
    autoSyncIntervalDays: 14,
    reminderEnabled: true,
    reminderIntervalDays: 5
  };

  // Day 5: reminder due, auto-sync NOT due yet (14d)
  const day5 = evaluateReminder({
    settings: dualSettings,
    reminderState: state,
    nowMs: syncMs + 5 * MS_PER_DAY
  });
  assert.equal(day5.isDue, true);
  assert.equal(day5.shouldAutoSync, false);

  // Dismiss reminder on Day 6 -> hidden for 5 days (until Day 11)
  const dismissMs = syncMs + 6 * MS_PER_DAY;
  state = recordReminderDismissed(state, new Date(dismissMs).toISOString());

  const day10 = evaluateReminder({
    settings: dualSettings,
    reminderState: state,
    nowMs: syncMs + 10 * MS_PER_DAY
  });
  assert.equal(day10.isDue, false);
  assert.equal(day10.shouldAutoSync, false);

  // Day 11: reminder reappears
  const day11 = evaluateReminder({
    settings: dualSettings,
    reminderState: state,
    nowMs: syncMs + 11 * MS_PER_DAY
  });
  assert.equal(day11.isDue, true);
  assert.equal(day11.shouldAutoSync, false);

  // Day 14: auto-sync becomes due!
  const day14 = evaluateReminder({
    settings: dualSettings,
    reminderState: state,
    nowMs: syncMs + 14 * MS_PER_DAY
  });
  assert.equal(day14.shouldAutoSync, true);
});

test('Completing a sync resets both schedules and clears any persistent error', () => {
  const syncMs = Date.parse('2026-01-01T12:00:00.000Z');
  const overdueMs = syncMs + 20 * MS_PER_DAY;

  const resetState = recordSyncCompleted(
    {
      lastSyncedAt: new Date(syncMs).toISOString(),
      lastNotifiedAt: new Date(overdueMs).toISOString(),
      autoSyncRetryCount: 2,
      persistentError: { code: 'config', title: 'Error', message: 'Invalid token' }
    },
    new Date(overdueMs).toISOString()
  );

  assert.equal(resetState.persistentError, null);
  assert.equal(resetState.autoSyncRetryCount, 0);

  const check = evaluateReminder({
    settings: { ...CONNECTED_BASE, autoSyncEnabled: true, reminderEnabled: true },
    reminderState: resetState,
    nowMs: overdueMs + MS_PER_HOUR
  });
  assert.equal(check.isDue, false);
  assert.equal(check.shouldAutoSync, false);
  assert.equal(check.autoSyncNextDueAt, new Date(overdueMs + 7 * MS_PER_DAY).toISOString());
});

test('Auto-sync catches up after sleep, retries transient/offline errors up to maxRetries, then raises persistent error', () => {
  const syncMs = Date.parse('2026-01-01T12:00:00.000Z');
  let state = recordSyncCompleted({}, new Date(syncMs).toISOString());

  const autoSettings = {
    ...CONNECTED_BASE,
    autoSyncEnabled: true,
    autoSyncIntervalDays: 7,
    reminderEnabled: false,
    autoSyncMaxRetries: 2,
    autoSyncRetryDelayMinutes: 30
  };

  // Laptop was asleep on day 7..9, wakes on day 10 -> catches up immediately
  const wakeMs = syncMs + 10 * MS_PER_DAY;
  const wakeEval = evaluateReminder({ settings: autoSettings, reminderState: state, nowMs: wakeMs });
  assert.equal(wakeEval.shouldAutoSync, true);
  assert.equal(wakeEval.autoSyncRetryCount, 0);

  // Attempt 1 fails offline -> schedules retry 1/2 in 30 min
  state = recordAutoSyncAttempt(state, new Date(wakeMs).toISOString());
  const fail1 = recordAutoSyncFailure(state, {
    errorMessage: 'TypeError: Failed to fetch',
    isOnline: false,
    settings: autoSettings,
    nowIso: new Date(wakeMs).toISOString()
  });
  assert.equal(fail1.outcome, 'retry_scheduled');
  assert.equal(fail1.retryNumber, 1);
  assert.equal(fail1.state.persistentError, null);
  state = fail1.state;

  // 15 minutes later: still waiting
  const wait1 = evaluateReminder({
    settings: autoSettings,
    reminderState: state,
    nowMs: wakeMs + 15 * MS_PER_MINUTE
  });
  assert.equal(wait1.shouldAutoSync, false);

  // 30 minutes later: retry 1 eligible
  const retry1Ms = wakeMs + 30 * MS_PER_MINUTE;
  const retry1Eval = evaluateReminder({ settings: autoSettings, reminderState: state, nowMs: retry1Ms });
  assert.equal(retry1Eval.shouldAutoSync, true);
  assert.equal(retry1Eval.autoSyncRetryCount, 1);

  // Retry 1 fails with HTTP 503 -> schedules retry 2/2
  const fail2 = recordAutoSyncFailure(state, {
    errorMessage: 'Kindle library request failed with HTTP 503.',
    isOnline: true,
    settings: autoSettings,
    nowIso: new Date(retry1Ms).toISOString()
  });
  assert.equal(fail2.outcome, 'retry_scheduled');
  assert.equal(fail2.retryNumber, 2);
  state = fail2.state;

  // Retry 2 fails -> exhausted -> persistent error!
  const retry2Ms = retry1Ms + 30 * MS_PER_MINUTE;
  const fail3 = recordAutoSyncFailure(state, {
    errorMessage: 'TypeError: Failed to fetch',
    isOnline: false,
    settings: autoSettings,
    nowIso: new Date(retry2Ms).toISOString()
  });
  assert.equal(fail3.outcome, 'persistent_error');
  assert.equal(fail3.persistentError.code, 'retries_exhausted');
  assert.match(fail3.persistentError.title, /after 2 retries/i);
  state = fail3.state;

  // While persistent error is un-cleared, auto-sync pauses
  const pausedEval = evaluateReminder({
    settings: autoSettings,
    reminderState: state,
    nowMs: retry2Ms + 5 * MS_PER_HOUR
  });
  assert.equal(pausedEval.shouldAutoSync, false);
  assert.ok(pausedEval.persistentError);
});

test('Non-transient failures (wrong secret token or expired Amazon login) immediately produce a persistent error until cleared', () => {
  const syncMs = Date.parse('2026-01-01T12:00:00.000Z');
  const dueMs = syncMs + 7 * MS_PER_DAY;
  let state = recordSyncCompleted({}, new Date(syncMs).toISOString());

  const autoSettings = {
    ...CONNECTED_BASE,
    autoSyncEnabled: true,
    autoSyncMaxRetries: DEFAULT_AUTO_SYNC_MAX_RETRIES,
    autoSyncRetryDelayMinutes: DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES
  };

  assert.equal(classifyAutoSyncFailure('Unauthorized: invalid secret token.'), 'config');
  assert.equal(classifyAutoSyncFailure('Please sign in', { isAuthError: true }), 'auth');
  assert.equal(classifyAutoSyncFailure('Failed to fetch', { isOnline: true }), 'transient');
  assert.equal(normalizeAutoSyncMaxRetries(0), 0);
  assert.equal(normalizeAutoSyncMaxRetries(99), 10);
  assert.equal(normalizeAutoSyncRetryDelayMinutes(15), 15);
  assert.equal(normalizeAutoSyncRetryDelayMinutes(2), 60);

  const badTokenFail = recordAutoSyncFailure(state, {
    errorMessage: 'Unauthorized: invalid secret token.',
    isAuthError: false,
    isOnline: true,
    settings: autoSettings,
    nowIso: new Date(dueMs).toISOString()
  });
  assert.equal(badTokenFail.outcome, 'persistent_error');
  assert.equal(badTokenFail.persistentError.code, 'config');
  state = badTokenFail.state;

  const stillVisible = evaluateReminder({
    settings: autoSettings,
    reminderState: state,
    nowMs: dueMs + 2 * MS_PER_DAY
  });
  assert.equal(stillVisible.shouldAutoSync, false);
  assert.equal(stillVisible.persistentError.code, 'config');

  state = clearPersistentAutoSyncError(state);
  assert.equal(state.persistentError, null);
  assert.equal(state.autoSyncRetryCount, 0);
});
