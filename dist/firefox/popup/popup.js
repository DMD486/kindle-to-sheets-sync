/**
 * Kindle-to-Sheets Sync — Popup Controller
 *
 * Strictly uses external module JS, async/await, addEventListener, and
 * chrome.storage.local (no inline handlers, no eval).
 */

import {
  DEFAULT_AUTHOR_FORMAT,
  booksToCsv,
  normalizeAuthorFormat,
  validateWebAppUrl
} from '../lib/parsers.js';
import {
  DEFAULT_AUTO_SYNC_INTERVAL_DAYS,
  DEFAULT_AUTO_SYNC_MAX_RETRIES,
  DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES,
  DEFAULT_REMINDER_INTERVAL_DAYS,
  DEFAULT_REMINDER_REPEAT_HOURS,
  MAX_INTERVAL_DAYS,
  MIN_INTERVAL_DAYS,
  normalizeAutoSyncIntervalDays,
  normalizeAutoSyncMaxRetries,
  normalizeAutoSyncRetryDelayMinutes,
  normalizeReminderIntervalDays,
  normalizeReminderRepeatHours
} from '../lib/reminders.js';

const STORAGE_KEYS = {
  SETTINGS: 'k2s_settings',
  SYNC_STATE: 'k2s_sync_state',
  REMINDER_STATE: 'k2s_reminder_state',
  LAST_BOOKS: 'k2s_last_books'
};

const STAGE_ORDER = ['auth', 'stage1', 'stage2', 'stage3', 'sheets'];

const dom = {
  tabSyncBtn: document.getElementById('tabSyncBtn'),
  tabSetupBtn: document.getElementById('tabSetupBtn'),
  panelSync: document.getElementById('panelSync'),
  panelSetup: document.getElementById('panelSetup'),

  // Sync tab
  persistentErrorBanner: document.getElementById('persistentErrorBanner'),
  persistentErrorTitle: document.getElementById('persistentErrorTitle'),
  persistentErrorText: document.getElementById('persistentErrorText'),
  persistentErrorMeta: document.getElementById('persistentErrorMeta'),
  persistentErrorFixBtn: document.getElementById('persistentErrorFixBtn'),
  persistentErrorRetryBtn: document.getElementById('persistentErrorRetryBtn'),
  persistentErrorClearBtn: document.getElementById('persistentErrorClearBtn'),

  reminderBanner: document.getElementById('reminderBanner'),
  reminderBannerText: document.getElementById('reminderBannerText'),
  reminderSyncNowBtn: document.getElementById('reminderSyncNowBtn'),
  reminderDismissBtn: document.getElementById('reminderDismissBtn'),
  nextReminderNote: document.getElementById('nextReminderNote'),

  notConfiguredBanner: document.getElementById('notConfiguredBanner'),
  goToSetupBtn: document.getElementById('goToSetupBtn'),
  authBanner: document.getElementById('authBanner'),
  authBannerText: document.getElementById('authBannerText'),
  openKindleLoginBtn: document.getElementById('openKindleLoginBtn'),
  errorBanner: document.getElementById('errorBanner'),
  errorBannerText: document.getElementById('errorBannerText'),
  warningBanner: document.getElementById('warningBanner'),
  warningList: document.getElementById('warningList'),

  syncBtn: document.getElementById('syncBtn'),
  cancelSyncBtn: document.getElementById('cancelSyncBtn'),
  openSheetRow: document.getElementById('openSheetRow'),
  openSheetBtn: document.getElementById('openSheetBtn'),

  progressCard: document.getElementById('progressCard'),
  progressMessage: document.getElementById('progressMessage'),
  progressPercent: document.getElementById('progressPercent'),
  progressBar: document.getElementById('progressBar'),
  stepItems: Array.from(document.querySelectorAll('.step-tracker li')),

  optIncludeProgress: document.getElementById('optIncludeProgress'),
  optIncludeLoans: document.getElementById('optIncludeLoans'),
  optForceFull: document.getElementById('optForceFull'),

  summaryCard: document.getElementById('summaryCard'),
  summaryTime: document.getElementById('summaryTime'),
  statAdded: document.getElementById('statAdded'),
  statUpdated: document.getElementById('statUpdated'),
  statUnchanged: document.getElementById('statUnchanged'),
  statWarnings: document.getElementById('statWarnings'),
  summaryFootnote: document.getElementById('summaryFootnote'),

  downloadCsvBtn: document.getElementById('downloadCsvBtn'),
  copyDiagnosticsBtn: document.getElementById('copyDiagnosticsBtn'),
  utilityFeedback: document.getElementById('utilityFeedback'),

  // Settings tab
  setupForm: document.getElementById('setupForm'),
  inputWebAppUrl: document.getElementById('inputWebAppUrl'),
  inputSecretToken: document.getElementById('inputSecretToken'),
  toggleTokenVisBtn: document.getElementById('toggleTokenVisBtn'),
  testConnBtn: document.getElementById('testConnBtn'),
  saveSetupBtn: document.getElementById('saveSetupBtn'),
  connFeedback: document.getElementById('connFeedback'),
  optionalDetails: document.getElementById('optionalDetails'),
  selectAmazonDomain: document.getElementById('selectAmazonDomain'),
  selectAuthorFormat: document.getElementById('selectAuthorFormat'),
  inputSheetUrl: document.getElementById('inputSheetUrl'),

  // Schedule & reminder settings
  optAutoSyncEnabled: document.getElementById('optAutoSyncEnabled'),
  autoSyncControlsGroup: document.getElementById('autoSyncControlsGroup'),
  inputAutoSyncDays: document.getElementById('inputAutoSyncDays'),
  autoSyncRetryGroup: document.getElementById('autoSyncRetryGroup'),
  selectAutoSyncMaxRetries: document.getElementById('selectAutoSyncMaxRetries'),
  selectAutoSyncRetryDelay: document.getElementById('selectAutoSyncRetryDelay'),
  optReminderEnabled: document.getElementById('optReminderEnabled'),
  reminderControlsGroup: document.getElementById('reminderControlsGroup'),
  inputReminderDays: document.getElementById('inputReminderDays'),
  repeatCadenceGroup: document.getElementById('repeatCadenceGroup'),
  selectReminderRepeat: document.getElementById('selectReminderRepeat'),
  reminderSettingsPreview: document.getElementById('reminderSettingsPreview')
};

let currentSettings = {};
let currentSyncState = {};
let currentReminder = {};
let cachedBookCount = 0;
let pendingCsvDownloadAfterSync = false;

// Keep service worker awake while popup is open
try {
  chrome.runtime.connect({ name: 'popup' });
} catch {
  // Non-fatal if background isn't ready yet
}

document.addEventListener('DOMContentLoaded', async () => {
  bindEvents();
  await loadAndRender();

  // Default to Settings tab on first run if not yet configured
  const isConfigured = Boolean(
    currentSettings.webAppUrl &&
    currentSettings.secretToken &&
    currentSettings.connectionVerified
  );
  switchTab(isConfigured ? 'sync' : 'setup');
});

// Live reactive updates when background service worker updates storage
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;

  if (changes[STORAGE_KEYS.SETTINGS]?.newValue) {
    currentSettings = changes[STORAGE_KEYS.SETTINGS].newValue;
    populateFormFromSettings(currentSettings);
    renderSyncControls();
  }

  if (changes[STORAGE_KEYS.LAST_BOOKS]?.newValue) {
    cachedBookCount = changes[STORAGE_KEYS.LAST_BOOKS].newValue.length;
  }

  if (changes[STORAGE_KEYS.REMINDER_STATE]?.newValue || changes[STORAGE_KEYS.SETTINGS]?.newValue) {
    void refreshHydratedReminder();
  }

  if (changes[STORAGE_KEYS.SYNC_STATE]?.newValue) {
    const prevStatus = currentSyncState.status;
    currentSyncState = changes[STORAGE_KEYS.SYNC_STATE].newValue;
    renderSyncState(currentSyncState);

    if (
      pendingCsvDownloadAfterSync &&
      prevStatus === 'running' &&
      currentSyncState.status === 'success'
    ) {
      pendingCsvDownloadAfterSync = false;
      void triggerCsvDownloadFromCache();
    }
  }
});

// ============================================================================
// Event Binding
// ============================================================================

function bindEvents() {
  dom.tabSyncBtn.addEventListener('click', () => switchTab('sync'));
  dom.tabSetupBtn.addEventListener('click', () => switchTab('setup'));
  dom.goToSetupBtn.addEventListener('click', () => switchTab('setup'));

  dom.toggleTokenVisBtn.addEventListener('click', () => {
    const isPassword = dom.inputSecretToken.type === 'password';
    dom.inputSecretToken.type = isPassword ? 'text' : 'password';
    dom.toggleTokenVisBtn.textContent = isPassword ? 'Hide' : 'Show';
  });

  // Sync options auto-save
  dom.optIncludeProgress.addEventListener('change', () => {
    void savePartialSettings({ includeProgress: dom.optIncludeProgress.checked });
  });
  dom.optIncludeLoans.addEventListener('change', () => {
    void savePartialSettings({ includeReturnedLoans: dom.optIncludeLoans.checked });
  });
  dom.optForceFull.addEventListener('change', () => {
    void savePartialSettings({ forceFullResync: dom.optForceFull.checked });
  });

  // Auto-save every connection/optional field immediately so clicking away to copy values never loses progress
  dom.inputWebAppUrl.addEventListener('input', () => {
    void savePartialSettings({
      webAppUrl: dom.inputWebAppUrl.value.trim(),
      connectionVerified: false
    });
  });
  dom.inputSecretToken.addEventListener('input', () => {
    void savePartialSettings({
      secretToken: dom.inputSecretToken.value.trim(),
      connectionVerified: false
    });
  });
  dom.inputSheetUrl.addEventListener('input', () => {
    void savePartialSettings({ sheetUrl: dom.inputSheetUrl.value.trim() });
  });
  dom.selectAmazonDomain.addEventListener('change', handleAmazonDomainChange);
  dom.selectAuthorFormat.addEventListener('change', () => {
    void savePartialSettings({
      authorFormat: normalizeAuthorFormat(dom.selectAuthorFormat.value)
    });
  });
  dom.optionalDetails?.addEventListener('toggle', () => {
    void savePartialSettings({ optionalSectionOpen: dom.optionalDetails.open });
  });

  // Schedule & reminder settings auto-save immediately on change
  dom.optAutoSyncEnabled.addEventListener('change', handleReminderSettingsChange);
  dom.inputAutoSyncDays.addEventListener('input', () => {
    const raw = dom.inputAutoSyncDays.value.trim();
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      if (n >= MIN_INTERVAL_DAYS && n <= MAX_INTERVAL_DAYS) {
        void savePartialSettings({ autoSyncIntervalDays: n });
      }
    }
  });
  dom.inputAutoSyncDays.addEventListener('change', handleReminderSettingsChange);
  dom.selectAutoSyncMaxRetries.addEventListener('change', handleReminderSettingsChange);
  dom.selectAutoSyncRetryDelay.addEventListener('change', handleReminderSettingsChange);

  dom.optReminderEnabled.addEventListener('change', handleReminderSettingsChange);
  dom.inputReminderDays.addEventListener('input', () => {
    const raw = dom.inputReminderDays.value.trim();
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      if (n >= MIN_INTERVAL_DAYS && n <= MAX_INTERVAL_DAYS) {
        void savePartialSettings({ reminderIntervalDays: n });
      }
    }
  });
  dom.inputReminderDays.addEventListener('change', handleReminderSettingsChange);
  dom.selectReminderRepeat.addEventListener('change', handleReminderSettingsChange);

  // Persistent auto-sync error & overdue reminder banner buttons
  dom.persistentErrorFixBtn.addEventListener('click', handlePersistentErrorFixClick);
  dom.persistentErrorRetryBtn.addEventListener('click', handleStartSyncClick);
  dom.persistentErrorClearBtn.addEventListener('click', handleClearPersistentErrorClick);
  dom.reminderSyncNowBtn.addEventListener('click', handleStartSyncClick);
  dom.reminderDismissBtn.addEventListener('click', handleDismissReminderClick);

  // Setup Form: Test Connection & Save
  dom.testConnBtn.addEventListener('click', handleTestConnectionClick);
  dom.setupForm.addEventListener('submit', handleSaveSetupSubmit);

  // Sync Tab Actions
  dom.syncBtn.addEventListener('click', handleStartSyncClick);
  dom.cancelSyncBtn.addEventListener('click', handleCancelSyncClick);
  dom.openKindleLoginBtn.addEventListener('click', handleOpenKindleLogin);
  dom.openSheetBtn.addEventListener('click', handleOpenSheetClick);
  dom.downloadCsvBtn.addEventListener('click', handleDownloadCsvClick);
  dom.copyDiagnosticsBtn.addEventListener('click', handleCopyDiagnosticsClick);
}

function switchTab(tabName) {
  const showSync = tabName === 'sync';
  dom.tabSyncBtn.setAttribute('aria-selected', String(showSync));
  dom.tabSetupBtn.setAttribute('aria-selected', String(!showSync));
  dom.panelSync.classList.toggle('hidden', !showSync);
  dom.panelSetup.classList.toggle('hidden', showSync);
}

// ============================================================================
// Load & Render
// ============================================================================

async function loadAndRender() {
  const response = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (!response?.ok) return;

  currentSettings = response.settings || {};
  currentSyncState = response.syncState || {};
  currentReminder = response.reminder || {};
  cachedBookCount = response.cachedBookCount || 0;

  populateFormFromSettings(currentSettings);
  renderSyncControls();
  renderSyncState(currentSyncState);
  renderReminderUI(currentReminder);
}

async function refreshHydratedReminder() {
  const response = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (!response?.ok) return;
  currentReminder = response.reminder || {};
  renderReminderUI(currentReminder);
}

function setInputValueSafely(inputEl, nextVal) {
  if (document.activeElement === inputEl) return;
  if (inputEl.value !== nextVal) {
    inputEl.value = nextVal;
  }
}

function populateFormFromSettings(settings) {
  setInputValueSafely(dom.inputWebAppUrl, settings.webAppUrl || '');
  setInputValueSafely(dom.inputSecretToken, settings.secretToken || '');
  setInputValueSafely(dom.inputSheetUrl, settings.sheetUrl || '');
  if (document.activeElement !== dom.selectAmazonDomain) {
    dom.selectAmazonDomain.value = settings.amazonDomain || 'amazon.com';
  }
  if (document.activeElement !== dom.selectAuthorFormat) {
    dom.selectAuthorFormat.value = normalizeAuthorFormat(settings.authorFormat ?? DEFAULT_AUTHOR_FORMAT);
  }
  if (dom.optionalDetails) {
    const shouldBeOpen =
      Boolean(settings.optionalSectionOpen) ||
      Boolean(settings.sheetUrl) ||
      (Boolean(settings.amazonDomain) && settings.amazonDomain !== 'amazon.com');
    if (shouldBeOpen && !dom.optionalDetails.open) {
      dom.optionalDetails.open = true;
    }
  }

  dom.optIncludeProgress.checked = settings.includeProgress !== false;
  dom.optIncludeLoans.checked = settings.includeReturnedLoans !== false;
  dom.optForceFull.checked = Boolean(settings.forceFullResync);

  // Schedule & reminder settings (Auto-sync ON by default 7d, Reminder OFF by default 7d)
  const autoSyncEnabled = settings.autoSyncEnabled !== false;
  const autoSyncIntervalDays = normalizeAutoSyncIntervalDays(
    settings.autoSyncIntervalDays ?? DEFAULT_AUTO_SYNC_INTERVAL_DAYS
  );
  const autoSyncMaxRetries = normalizeAutoSyncMaxRetries(
    settings.autoSyncMaxRetries ?? DEFAULT_AUTO_SYNC_MAX_RETRIES
  );
  const autoSyncRetryDelayMinutes = normalizeAutoSyncRetryDelayMinutes(
    settings.autoSyncRetryDelayMinutes ?? DEFAULT_AUTO_SYNC_RETRY_DELAY_MINUTES
  );
  const reminderEnabled = settings.reminderEnabled === true;
  const reminderIntervalDays = normalizeReminderIntervalDays(
    settings.reminderIntervalDays ?? DEFAULT_REMINDER_INTERVAL_DAYS
  );
  const repeatHours = normalizeReminderRepeatHours(
    settings.reminderRepeatHours ?? DEFAULT_REMINDER_REPEAT_HOURS
  );

  dom.optAutoSyncEnabled.checked = autoSyncEnabled;
  dom.autoSyncControlsGroup.classList.toggle('hidden', !autoSyncEnabled);
  setInputValueSafely(dom.inputAutoSyncDays, String(autoSyncIntervalDays));
  dom.selectAutoSyncMaxRetries.value = String(autoSyncMaxRetries);
  dom.selectAutoSyncRetryDelay.value = String(autoSyncRetryDelayMinutes);

  dom.optReminderEnabled.checked = reminderEnabled;
  dom.reminderControlsGroup.classList.toggle('hidden', !reminderEnabled);
  setInputValueSafely(dom.inputReminderDays, String(reminderIntervalDays));
  dom.selectReminderRepeat.value = String(repeatHours);
}

function renderSyncControls() {
  const hasConfig = Boolean(currentSettings.webAppUrl && currentSettings.secretToken);
  dom.notConfiguredBanner.classList.toggle('hidden', hasConfig);

  const hasSheetUrl = isValidHttpUrl(currentSettings.sheetUrl);
  dom.openSheetRow.classList.toggle('hidden', !hasSheetUrl);
}

function renderReminderUI(reminder) {
  const isRunning = currentSyncState.status === 'running';

  // Persistent auto-sync error banner (stays visible until explicitly cleared or a sync succeeds)
  const pErr = reminder?.persistentError || null;
  dom.persistentErrorBanner.classList.toggle('hidden', !pErr);
  if (pErr) {
    dom.persistentErrorTitle.textContent = pErr.title || 'Auto-sync failed — Action needed';
    dom.persistentErrorText.textContent = pErr.message || '';
    const when = pErr.occurredAt ? formatRelativeTime(pErr.occurredAt) : '';
    const attemptInfo =
      pErr.attempts > 1 ? `${pErr.attempts} attempts` : 'Stopped immediately to avoid repeated errors';
    dom.persistentErrorMeta.textContent = [when, attemptInfo].filter(Boolean).join(' · ');

    if (pErr.code === 'auth') {
      dom.persistentErrorFixBtn.textContent = 'Open Kindle & Sign In';
      dom.persistentErrorFixBtn.classList.remove('hidden');
    } else if (pErr.code === 'config') {
      dom.persistentErrorFixBtn.textContent = 'Open Settings';
      dom.persistentErrorFixBtn.classList.remove('hidden');
    } else {
      dom.persistentErrorFixBtn.classList.add('hidden');
    }
  }

  const showBanner = Boolean(reminder?.isDue) && !isRunning && !pErr;

  dom.reminderBanner.classList.toggle('hidden', !showBanner);
  if (showBanner) {
    dom.reminderBannerText.textContent =
      reminder.message || 'It is time to sync your Kindle library to Google Sheets.';
  }

  const anyScheduleOn = Boolean(reminder?.enabled || reminder?.autoSyncEnabled);

  const scheduleParts = [];
  if (reminder?.autoSyncEnabled && reminder?.autoSyncNextDueAt) {
    scheduleParts.push(
      `Next auto-sync: ${formatShortDate(reminder.autoSyncNextDueAt)} (every ${reminder.autoSyncIntervalDays}d)`
    );
  }
  if (reminder?.enabled && !reminder.isDue && reminder?.nextDueAt) {
    scheduleParts.push(
      `Next reminder: ${formatShortDate(reminder.nextDueAt)} (every ${reminder.intervalDays}d)`
    );
  }

  // Next scheduled sync/reminder or pending retry note on Sync tab
  if (reminder?.autoSyncNextRetryAt && !pErr) {
    dom.nextReminderNote.textContent =
      `Auto-sync retry ${reminder.autoSyncRetryCount}/${reminder.autoSyncMaxRetries} scheduled for ${formatRelativeTime(reminder.autoSyncNextRetryAt)}`;
    dom.nextReminderNote.classList.remove('hidden');
  } else if (anyScheduleOn && reminder?.isConfigured && scheduleParts.length > 0 && !pErr) {
    dom.nextReminderNote.textContent = scheduleParts.join(' · ');
    dom.nextReminderNote.classList.remove('hidden');
  } else {
    dom.nextReminderNote.classList.add('hidden');
  }

  // Live preview inside Settings tab
  if (!anyScheduleOn) {
    dom.reminderSettingsPreview.textContent = 'Auto-sync and sync reminders are both turned off.';
  } else if (!reminder?.isConfigured) {
    dom.reminderSettingsPreview.textContent = 'Schedule will activate automatically once your Google Sheet is connected.';
  } else if (pErr) {
    dom.reminderSettingsPreview.textContent =
      'Auto-sync is paused until you clear the error banner on the Sync tab or complete a sync.';
  } else if (reminder.autoSyncNextRetryAt) {
    dom.reminderSettingsPreview.textContent =
      `Pending retry ${reminder.autoSyncRetryCount}/${reminder.autoSyncMaxRetries} at ${formatRelativeTime(reminder.autoSyncNextRetryAt)}.`;
  } else if (reminder.isDue) {
    dom.reminderSettingsPreview.textContent =
      `Reminder is due now (every ${reminder.intervalDays} days). Sync or dismiss to reset the cycle.`;
  } else if (scheduleParts.length > 0) {
    dom.reminderSettingsPreview.textContent = scheduleParts.join(' · ');
  } else {
    dom.reminderSettingsPreview.textContent =
      'Will schedule automatically after your next sync.';
  }
}

function renderSyncState(state) {
  const isRunning = state.status === 'running';

  // Primary buttons
  dom.syncBtn.classList.toggle('hidden', isRunning);
  dom.cancelSyncBtn.classList.toggle('hidden', !isRunning);
  dom.optIncludeProgress.disabled = isRunning;
  dom.optIncludeLoans.disabled = isRunning;
  dom.optForceFull.disabled = isRunning;
  dom.downloadCsvBtn.disabled = isRunning;

  // Hide reminder banner while actively syncing
  renderReminderUI(currentReminder);

  // Auth banner
  const needsAuth = state.status === 'auth_required';
  dom.authBanner.classList.toggle('hidden', !needsAuth);
  if (needsAuth) {
    dom.authBannerText.textContent =
      state.message || 'Please sign in to Kindle Cloud Reader first, then click Sync again.';
  }

  // Error banner
  const hasError = state.status === 'error' && Boolean(state.error);
  dom.errorBanner.classList.toggle('hidden', !hasError);
  if (hasError) {
    dom.errorBannerText.textContent = state.error;
  }

  // Warnings banner
  const warnings = Array.isArray(state.warnings) ? state.warnings : [];
  dom.warningBanner.classList.toggle('hidden', warnings.length === 0);
  if (warnings.length > 0) {
    dom.warningList.textContent = '';
    for (const w of warnings) {
      const li = document.createElement('li');
      li.textContent = w;
      dom.warningList.appendChild(li);
    }
  }

  // Progress bar & stage pills
  dom.progressCard.classList.toggle('hidden', !isRunning);
  if (isRunning) {
    const pct = Math.max(0, Math.min(100, Number(state.percent || 0)));
    dom.progressMessage.textContent = state.message || 'Syncing...';
    dom.progressPercent.textContent = `${pct}%`;
    dom.progressBar.value = pct;

    const activeStageKey = state.stage === 'stage2_map' ? 'stage2' : state.stage;
    const activeIdx = STAGE_ORDER.indexOf(activeStageKey);

    for (const item of dom.stepItems) {
      const key = item.dataset.stage;
      const idx = STAGE_ORDER.indexOf(key);
      item.classList.toggle('active', idx === activeIdx);
      item.classList.toggle('done', activeIdx > idx);
    }
  }

  // Results summary card
  const res = state.lastResult;
  dom.summaryCard.classList.toggle('hidden', !res);
  if (res) {
    dom.statAdded.textContent = String(res.added ?? 0);
    dom.statUpdated.textContent = String(res.updated ?? 0);
    dom.statUnchanged.textContent = String(res.unchanged ?? 0);
    dom.statWarnings.textContent = String(res.warningCount ?? 0);
    dom.summaryTime.textContent = formatRelativeTime(res.completedAt);

    const parts = [`${res.totalExtracted || 0} Kindle books found`];
    if (res.returnedLoanCount > 0) {
      parts.push(`${res.returnedLoanCount} returned library loans`);
    }
    if (res.manualRowsPreserved > 0) {
      parts.push(`${res.manualRowsPreserved} manual rows preserved`);
    }
    if (res.mode === 'csv_only') {
      parts.push('Local CSV export');
    }
    dom.summaryFootnote.textContent = parts.join(' · ');
  }
}

// ============================================================================
// Reminder Settings & Banner Handlers
// ============================================================================

function readReminderFormValues() {
  const autoSyncEnabled = dom.optAutoSyncEnabled.checked;
  const autoSyncIntervalDays = normalizeAutoSyncIntervalDays(dom.inputAutoSyncDays.value);
  const autoSyncMaxRetries = normalizeAutoSyncMaxRetries(dom.selectAutoSyncMaxRetries.value);
  const autoSyncRetryDelayMinutes = normalizeAutoSyncRetryDelayMinutes(
    dom.selectAutoSyncRetryDelay.value
  );
  const reminderEnabled = dom.optReminderEnabled.checked;
  const reminderIntervalDays = normalizeReminderIntervalDays(dom.inputReminderDays.value);
  const reminderRepeatHours = normalizeReminderRepeatHours(dom.selectReminderRepeat.value);

  return {
    autoSyncEnabled,
    autoSyncIntervalDays,
    autoSyncMaxRetries,
    autoSyncRetryDelayMinutes,
    reminderEnabled,
    reminderIntervalDays,
    reminderRepeatHours
  };
}

async function handleReminderSettingsChange() {
  const values = readReminderFormValues();
  dom.autoSyncControlsGroup.classList.toggle('hidden', !values.autoSyncEnabled);
  dom.reminderControlsGroup.classList.toggle('hidden', !values.reminderEnabled);
  dom.inputAutoSyncDays.value = String(values.autoSyncIntervalDays);
  dom.inputReminderDays.value = String(values.reminderIntervalDays);
  await savePartialSettings(values);
  await refreshHydratedReminder();
}

async function handlePersistentErrorFixClick() {
  const pErr = currentReminder?.persistentError;
  if (!pErr) return;
  if (pErr.code === 'auth') {
    const domain = currentSettings.amazonDomain || 'amazon.com';
    await chrome.tabs.create({ url: pErr.loginUrl || `https://read.${domain}` });
  } else {
    switchTab('setup');
  }
}

async function handleClearPersistentErrorClick() {
  dom.persistentErrorClearBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'CLEAR_PERSISTENT_ERROR' });
    if (response?.ok && response.reminder) {
      currentReminder = response.reminder;
      renderReminderUI(currentReminder);
      setUtilityFeedback('Auto-sync error cleared.');
    }
  } finally {
    dom.persistentErrorClearBtn.disabled = false;
  }
}

async function handleDismissReminderClick() {
  dom.reminderDismissBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'DISMISS_REMINDER' });
    if (response?.ok && response.reminder) {
      currentReminder = response.reminder;
      renderReminderUI(currentReminder);
      setUtilityFeedback(
        `Reminder dismissed until ${formatShortDate(currentReminder.nextDueAt)}.`
      );
    }
  } finally {
    dom.reminderDismissBtn.disabled = false;
  }
}

// ============================================================================
// Setup Wizard Handlers
// ============================================================================

async function savePartialSettings(patch) {
  currentSettings = { ...currentSettings, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: currentSettings });
  renderSyncControls();
}

function readSetupFormValues() {
  return {
    webAppUrl: dom.inputWebAppUrl.value.trim(),
    secretToken: dom.inputSecretToken.value.trim(),
    amazonDomain: dom.selectAmazonDomain.value || 'amazon.com',
    authorFormat: normalizeAuthorFormat(dom.selectAuthorFormat.value),
    sheetUrl: dom.inputSheetUrl.value.trim(),
    ...readReminderFormValues()
  };
}

function showConnFeedback(type, message, { loginUrl = null } = {}) {
  dom.connFeedback.className = `alert alert-${type}`;
  dom.connFeedback.textContent = '';

  const lines = Array.isArray(message) ? message : [message];
  for (const line of lines) {
    const p = document.createElement('p');
    p.textContent = line;
    dom.connFeedback.appendChild(p);
  }

  if (loginUrl) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm';
    btn.textContent = 'Open Kindle Cloud Reader & Sign In';
    btn.addEventListener('click', async () => {
      await chrome.tabs.create({ url: loginUrl });
    });
    dom.connFeedback.appendChild(btn);
  }

  dom.connFeedback.classList.remove('hidden');
}

/**
 * Requests optional_host_permissions for non-amazon.com domains directly inside
 * the user gesture turn (before any storage awaits).
 */
async function ensureDomainPermission(domain) {
  if (!domain || domain === 'amazon.com') return true;
  if (!chrome.permissions?.request) return true;

  const origins = [`https://read.${domain}/*`, `https://www.${domain}/*`];
  const granted = await chrome.permissions.request({ origins });
  return Boolean(granted);
}

async function handleAmazonDomainChange() {
  const domain = dom.selectAmazonDomain.value || 'amazon.com';
  if (domain !== 'amazon.com') {
    const granted = await ensureDomainPermission(domain);
    if (!granted) {
      dom.selectAmazonDomain.value = currentSettings.amazonDomain || 'amazon.com';
      showConnFeedback(
        'warn',
        `Browser permission for ${domain} was declined. Please approve it or keep ${dom.selectAmazonDomain.value}.`
      );
      return;
    }
  }
  await savePartialSettings({ amazonDomain: domain });
}

async function handleSaveSetupSubmit(event) {
  event.preventDefault();
  const values = readSetupFormValues();

  // Request regional Amazon domain permission first while user gesture is active
  if (values.amazonDomain !== 'amazon.com') {
    const granted = await ensureDomainPermission(values.amazonDomain);
    if (!granted) {
      showConnFeedback(
        'warn',
        `Browser permission for ${values.amazonDomain} was declined. Please approve it or switch back to amazon.com.`
      );
      return;
    }
  }

  const urlCheck = validateWebAppUrl(values.webAppUrl);
  if (!urlCheck.valid) {
    showConnFeedback('error', urlCheck.error);
    return;
  }

  if (!values.secretToken) {
    showConnFeedback('error', 'Please paste your Secret Token from Google Sheets.');
    return;
  }

  if (values.sheetUrl && !isValidHttpUrl(values.sheetUrl)) {
    showConnFeedback('error', 'Optional Google Sheet URL must start with https://');
    return;
  }

  await savePartialSettings({
    webAppUrl: urlCheck.url,
    secretToken: values.secretToken,
    amazonDomain: values.amazonDomain,
    authorFormat: values.authorFormat,
    sheetUrl: values.sheetUrl,
    autoSyncEnabled: values.autoSyncEnabled,
    autoSyncIntervalDays: values.autoSyncIntervalDays,
    autoSyncMaxRetries: values.autoSyncMaxRetries,
    autoSyncRetryDelayMinutes: values.autoSyncRetryDelayMinutes,
    reminderEnabled: values.reminderEnabled,
    reminderIntervalDays: values.reminderIntervalDays,
    reminderRepeatHours: values.reminderRepeatHours
  });

  showConnFeedback('info', 'Settings saved! Click "Test Connection" to verify your Google Sheet responds.');
}

async function handleTestConnectionClick() {
  const values = readSetupFormValues();

  // Request regional Amazon domain permission first while user gesture is active
  if (values.amazonDomain !== 'amazon.com') {
    const granted = await ensureDomainPermission(values.amazonDomain);
    if (!granted) {
      showConnFeedback(
        'warn',
        `Browser permission for ${values.amazonDomain} was declined. Please approve it to sync from ${values.amazonDomain}.`
      );
      return;
    }
  }

  const urlCheck = validateWebAppUrl(values.webAppUrl);
  if (!urlCheck.valid) {
    showConnFeedback('error', urlCheck.error);
    return;
  }

  if (!values.secretToken) {
    showConnFeedback('error', 'Please paste your Secret Token before testing.');
    return;
  }

  dom.testConnBtn.disabled = true;
  dom.testConnBtn.textContent = 'Testing...';
  showConnFeedback('info', `Testing Google Sheet and Amazon (read.${values.amazonDomain}) sign-in...`);

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'TEST_CONNECTION',
      payload: {
        webAppUrl: urlCheck.url,
        secretToken: values.secretToken,
        amazonDomain: values.amazonDomain
      }
    });

    const amazon = response?.amazon || null;

    if (response?.ok) {
      await savePartialSettings({
        webAppUrl: urlCheck.url,
        secretToken: values.secretToken,
        amazonDomain: values.amazonDomain,
        authorFormat: values.authorFormat,
        sheetUrl: isValidHttpUrl(values.sheetUrl) ? values.sheetUrl : '',
        autoSyncEnabled: values.autoSyncEnabled,
        autoSyncIntervalDays: values.autoSyncIntervalDays,
        autoSyncMaxRetries: values.autoSyncMaxRetries,
        autoSyncRetryDelayMinutes: values.autoSyncRetryDelayMinutes,
        reminderEnabled: values.reminderEnabled,
        reminderIntervalDays: values.reminderIntervalDays,
        reminderRepeatHours: values.reminderRepeatHours,
        connectionVerified: true
      });
      const count = response.data?.bookCount ?? 0;
      const sheetName = response.data?.sheetName || 'Library';

      if (amazon && !amazon.signedIn) {
        showConnFeedback(
          'warn',
          [
            `✓ Google Sheet connected ("${sheetName}" tab, ${count} synced books).`,
            `⚠ Amazon Kindle not signed in (${amazon.reason || `read.${values.amazonDomain}`}). Sign in below, then test again or switch to the Sync tab.`
          ],
          { loginUrl: amazon.loginUrl || `https://read.${values.amazonDomain}` }
        );
      } else {
        showConnFeedback('success', [
          `✓ Google Sheet connected ("${sheetName}" tab, ${count} synced books).`,
          `✓ Amazon Kindle signed in (read.${values.amazonDomain}).`,
          'You are ready to switch to the Sync tab!'
        ]);
      }
    } else {
      await savePartialSettings({ connectionVerified: false });
      const lines = [`✕ Google Sheet: ${response?.error || 'Could not connect to Google Apps Script.'}`];
      let loginUrl = null;
      if (amazon) {
        if (amazon.signedIn) {
          lines.push(`✓ Amazon Kindle signed in (read.${values.amazonDomain}).`);
        } else {
          lines.push(`⚠ Amazon Kindle: ${amazon.reason || `Not signed in on read.${values.amazonDomain}`}.`);
          loginUrl = amazon.loginUrl || `https://read.${values.amazonDomain}`;
        }
      }
      showConnFeedback('error', lines, { loginUrl });
    }
  } catch (err) {
    showConnFeedback('error', err?.message || 'Connection test failed.');
  } finally {
    dom.testConnBtn.disabled = false;
    dom.testConnBtn.textContent = 'Test Connection';
  }
}

// ============================================================================
// Sync Tab Handlers
// ============================================================================

async function handleStartSyncClick() {
  const domain = currentSettings.amazonDomain || 'amazon.com';
  if (domain !== 'amazon.com') {
    const granted = await ensureDomainPermission(domain);
    if (!granted) {
      dom.errorBannerText.textContent = `Permission for ${domain} is required to sync your Kindle library.`;
      dom.errorBanner.classList.remove('hidden');
      return;
    }
  }

  if (!currentSettings.webAppUrl || !currentSettings.secretToken) {
    switchTab('setup');
    showConnFeedback('info', 'Please enter your Web App URL and Secret Token before syncing to Google Sheets.');
    return;
  }

  const response = await chrome.runtime.sendMessage({
    type: 'START_SYNC',
    payload: {
      localOnly: false,
      amazonDomain: domain,
      includeProgress: dom.optIncludeProgress.checked,
      includeReturnedLoans: dom.optIncludeLoans.checked,
      forceFullResync: dom.optForceFull.checked
    }
  });

  if (!response?.ok) {
    dom.errorBannerText.textContent = response?.error || 'Could not start sync.';
    dom.errorBanner.classList.remove('hidden');
  }
}

async function handleCancelSyncClick() {
  pendingCsvDownloadAfterSync = false;
  await chrome.runtime.sendMessage({ type: 'CANCEL_SYNC' });
}

async function handleOpenKindleLogin() {
  const domain = currentSettings.amazonDomain || 'amazon.com';
  const url = currentSyncState.loginUrl || `https://read.${domain}`;
  await chrome.tabs.create({ url });
}

async function handleOpenSheetClick() {
  if (isValidHttpUrl(currentSettings.sheetUrl)) {
    await chrome.tabs.create({ url: currentSettings.sheetUrl });
  }
}

async function handleDownloadCsvClick() {
  if (cachedBookCount > 0) {
    await triggerCsvDownloadFromCache();
    return;
  }

  // No cached extraction yet: run a local-only extraction (works even without Google Sheets configured!)
  const domain = currentSettings.amazonDomain || 'amazon.com';
  if (domain !== 'amazon.com') {
    const granted = await ensureDomainPermission(domain);
    if (!granted) {
      setUtilityFeedback(`Permission for ${domain} is required to extract books.`);
      return;
    }
  }

  pendingCsvDownloadAfterSync = true;
  setUtilityFeedback('Extracting your Kindle library for CSV download...');

  const response = await chrome.runtime.sendMessage({
    type: 'START_SYNC',
    payload: {
      localOnly: true,
      amazonDomain: domain,
      includeProgress: dom.optIncludeProgress.checked,
      includeReturnedLoans: dom.optIncludeLoans.checked,
      forceFullResync: true
    }
  });

  if (!response?.ok) {
    pendingCsvDownloadAfterSync = false;
    setUtilityFeedback(response?.error || 'Could not extract Kindle library.');
  }
}

async function triggerCsvDownloadFromCache() {
  const response = await chrome.runtime.sendMessage({ type: 'GET_LAST_BOOKS' });
  const books = response?.books || [];
  if (books.length === 0) {
    setUtilityFeedback('No extracted books found yet.');
    return;
  }

  const nowIso = new Date().toISOString();
  const csvText = '\uFEFF' + booksToCsv(books, nowIso);
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);

  const dateStamp = nowIso.slice(0, 10);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = `kindle-library-backup-${dateStamp}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();

  setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  setUtilityFeedback(`Downloaded CSV backup (${books.length} books).`);
}

async function handleCopyDiagnosticsClick() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_DIAGNOSTICS' });
    if (!response?.ok || !response.report) {
      setUtilityFeedback('Could not generate diagnostics.');
      return;
    }
    await navigator.clipboard.writeText(response.report);
    setUtilityFeedback('Sanitized diagnostics copied to clipboard (tokens & cookies stripped).');
  } catch (err) {
    setUtilityFeedback(`Copy failed: ${err?.message || err}`);
  }
}

function setUtilityFeedback(msg) {
  dom.utilityFeedback.textContent = msg;
  setTimeout(() => {
    if (dom.utilityFeedback.textContent === msg) {
      dom.utilityFeedback.textContent = '';
    }
  }, 4000);
}

function isValidHttpUrl(str) {
  if (!str) return false;
  try {
    const u = new URL(str);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatRelativeTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function formatShortDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}
