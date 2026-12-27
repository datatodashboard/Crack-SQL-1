import {evaluateThinking, thinkingIsReady, thinkingText, isEngine3Assessment} from './thinking.js';
import {EMPTY, readProgress, saveProgress, mergeProgress, sanitize, nextTimestamp, workFingerprint, stage, isCompleted, isAttempted, chooseNext, importLegacy, storageKey} from './progress.js';
import {getEffectiveScenario, recordSkillAttempt} from './curriculum.js';
import {createCloudSync} from './cloud.js';
import {renderSchemaCards, renderSelectedSchemaDetail, buildFiddlePracticePackage, DOMAIN_SCHEMA_ASSETS, parseSampleRecords} from './schema.js';
import {escapeHtml, getOAuthRedirectUrl, validateAndFormatIndianMobile} from './util.js';
import {SqlEngineManager, loadBrowserPGlite} from './sql-evaluator.js';
import {initContest, renderContestCard, closeContestModal, getContestState} from './contest.js';
import {
  initNotificationsState,
  getNotifications,
  claimCertificateNotification,
  markNotificationRead,
  markAllNotificationsAsRead,
  renderNotificationsUI
} from './notifications.js';
import {
  CERTIFICATE_DOMAINS,
  CERTIFICATE_LEVELS,
  ORDERED_DOMAINS,
  ORDERED_LEVELS,
  isDomainUnlocked,
  isDomainCompleted,
  isLevelUnlocked,
  isLevelCompleted,
  isLevelQuestionsCompleted,
  isLevelFeedbackSubmitted,
  getFirstUnlockedLevel,
  getNextProgressionTarget,
  checkLevelCompletion,
  getEarnedCertificates,
  getAllCertificatesStatus,
  generateCertificateSvg,
  downloadCertificateImage,
  printCertificate,
  getLearnerDisplayName,
  formatCertificateLevel,
  formatCertificateDomain,
  formatCompletionDate,
  generateInstagramShareSvg,
  getInstagramShareCaption,
  downloadInstagramShareImage,
  getLinkedInShareCaption,
  downloadLinkedInShareImage
} from './certificate.js';

const $ = id => document.getElementById(id);
let data, scenarios=[], ids=new Set(), state=EMPTY(), current=null, user=null;
let selectedDomain=null, selectedLevel=null, client=null, deferredPrompt=null, syncTimer=null;
let isPaidUnlocked = false, userPendingPayment = null;
let authNotice='';
let currentUsername = null;
let storage;
try { storage=window.localStorage; } catch { storage={getItem(){return null;},setItem(){throw Error('Storage unavailable');}}; }

// Centralized SQL Engine Manager instance
const sqlEngineManager = new SqlEngineManager({ loadPGlite: loadBrowserPGlite, timeoutMs: 4000 });

sqlEngineManager.onStateChange((engineState, details) => {
  const isBusy = sqlEngineManager.isBusy();
  const runBtn = $('checkSqlButton');
  const runLabel = $('checkSqlBtnLabel');
  const resetBtn = $('resetSqlButton');
  const resetIdeBtn = $('resetSqlIdeBtn');
  const resetLabel = $('resetSqlBtnLabel');

  if (resetBtn) resetBtn.disabled = isBusy;
  if (resetIdeBtn) resetIdeBtn.disabled = isBusy;

  switch (engineState) {
    case 'initializing':
      updateSqlEditorStatus('PostgreSQL • Initializing database...', 'initializing');
      if (runBtn) runBtn.disabled = true;
      if (runLabel) runLabel.textContent = 'Initializing...';
      if (resetLabel) resetLabel.textContent = 'Reset SQL';
      break;
    case 'ready':
      updateSqlEditorStatus('PostgreSQL • Ready', 'ready');
      if (runLabel) runLabel.textContent = 'Check / Run SQL';
      if (resetLabel) resetLabel.textContent = 'Reset SQL';
      updateGates();
      break;
    case 'running':
      updateSqlEditorStatus('PostgreSQL • Running query...', 'running');
      if (runBtn) runBtn.disabled = true;
      if (runLabel) runLabel.textContent = 'Checking query…';
      break;
    case 'completed':
      if (details?.passed) {
        updateSqlEditorStatus('PostgreSQL • Query verified ✓', 'verified');
      } else {
        updateSqlEditorStatus('PostgreSQL • Query error', 'error');
      }
      if (runLabel) runLabel.textContent = 'Check / Run SQL';
      if (resetLabel) resetLabel.textContent = 'Reset SQL';
      updateGates();
      break;
    case 'error':
      updateSqlEditorStatus('PostgreSQL • Engine error', 'error');
      if (runLabel) runLabel.textContent = 'Check / Run SQL';
      if (resetLabel) resetLabel.textContent = 'Reset SQL';
      updateGates();
      break;
    case 'resetting':
      updateSqlEditorStatus('PostgreSQL • Resetting database...', 'resetting');
      if (runBtn) runBtn.disabled = true;
      if (runLabel) runLabel.textContent = 'Resetting...';
      if (resetLabel) resetLabel.textContent = 'Resetting...';
      break;
    default:
      updateSqlEditorStatus('PostgreSQL • Ready', 'ready');
      if (runLabel) runLabel.textContent = 'Check / Run SQL';
      updateGates();
      break;
  }
});
const labels={not_started:'Not started',thinking:'Thinking in progress',answer_viewed:'Earlier answer viewed — thinking not assessed',thinking_ready:'Thinking ready',sql_written:'SQL draft saved',fiddle_opened:'SQL draft saved',verified:'SQL verified'};
const cloud=createCloudSync({
  client: () => client,
  getContext:()=>({userId:user?.id,state:structuredClone(state)}),
  onMerged(remote,owner) {
    if(!user || owner!==user.id) return;
    const before=current?JSON.stringify(state.entries[current.id]):null;
    state=mergeProgress(state,remote,ids);
    saveProgress(storage, user.id, state);
    updateProgress();
    // Local edits have their own timestamp and win over older cloud snapshots.
    if(current && before!==JSON.stringify(state.entries[current.id])) renderScenario();
  },
  onStatus:message=>{
    if ($('syncStatus')) $('syncStatus').textContent=message;
    if ($('modalProfileSync')) {
      $('modalProfileSync').textContent = user ? message : 'Saved on Device';
      $('modalProfileSync').style.color = (message.includes('synced') || message.includes('Sync')) ? '#166534' : '#64748b';
    }
  }
});

function isSandboxSessionActive() {
  try {
    return sessionStorage.getItem('sandbox:active') === 'true';
  } catch (_) {
    return false;
  }
}

function getSandboxState() {
  try {
    const raw = sessionStorage.getItem('sandbox:state');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (_) {}
  return { entries: {}, completedCount: 0, startedAt: Date.now() };
}

function saveSandboxState(stateToSave) {
  try {
    const entries = (stateToSave && stateToSave.entries) || {};
    const completedCount = Object.values(entries).filter(e => e && (e.completed || e.status === 'completed' || (typeof e.score === 'number' && e.score >= 7))).length;
    const s = {
      entries,
      completedCount,
      savedAt: Date.now()
    };
    sessionStorage.setItem('sandbox:state', JSON.stringify(s));
  } catch (_) {}
}

function clearSandboxSession() {
  try {
    sessionStorage.removeItem('sandbox:active');
    sessionStorage.removeItem('sandbox:state');
  } catch (_) {}
}

function updateSandboxUI() {
  const active = isSandboxSessionActive();
  const headerBtn = $('sandboxHeaderSignInBtn');
  const practiceBtn = $('practiceSandboxSignInBtn');
  const notifHome = $('notificationsContainer');
  const profileHome = $('profileContainer');
  const notifPractice = $('practiceNotificationsContainer');
  const profilePractice = $('practiceProfileContainer');
  const sandboxEntryBtn = $('sandboxEntryBtn');

  if (active) {
    if (headerBtn) { headerBtn.style.display = 'inline-flex'; headerBtn.hidden = false; }
    if (practiceBtn) { practiceBtn.style.display = 'inline-flex'; practiceBtn.hidden = false; }
    if (notifHome) notifHome.style.display = 'none';
    if (profileHome) profileHome.style.display = 'none';
    if (notifPractice) notifPractice.style.display = 'none';
    if (profilePractice) profilePractice.style.display = 'none';
  } else {
    if (headerBtn) { headerBtn.style.display = 'none'; headerBtn.hidden = true; }
    if (practiceBtn) { practiceBtn.style.display = 'none'; practiceBtn.hidden = true; }
    if (notifHome) notifHome.style.display = '';
    if (profileHome) profileHome.style.display = '';
    if (notifPractice) notifPractice.style.display = '';
    if (profilePractice) profilePractice.style.display = '';
  }

  if (sandboxEntryBtn) {
    if (user && user.id) {
      sandboxEntryBtn.style.display = 'none';
      sandboxEntryBtn.hidden = true;
    } else {
      sandboxEntryBtn.style.display = '';
      sandboxEntryBtn.hidden = false;
    }
  }
}

function openSandboxAuthModal() {
  const modal = $('sandboxAuthRequiredModal');
  if (modal) {
    modal.hidden = false;
    modal.style.display = 'flex';
  }
}

function closeSandboxAuthModal() {
  const modal = $('sandboxAuthRequiredModal');
  if (modal) {
    modal.hidden = true;
    modal.style.display = 'none';
  }
}

function handleSandboxSignInClick() {
  closeSandboxAuthModal();
  clearSandboxSession();
  state = EMPTY();
  updateSandboxUI();
  updateProgress();
  signInWithGoogle();
}

function startSandboxSession() {
  if (user && user.id) {
    closeLoginModal();
    return;
  }
  try {
    sessionStorage.setItem('sandbox:active', 'true');
    saveSandboxState({ entries: {}, completedCount: 0 });
  } catch (_) {}

  state = { version: 2, resetAt: 0, entries: {} };
  closeLoginModal();
  updateSandboxUI();
  updateProgress();

  const intent = readPendingAuthIntent();
  clearPendingAuthIntent();
  if (intent && intent.scenarioId) {
    void openScenario(intent.scenarioId);
  } else if (intent && intent.domain && intent.level) {
    selectedDomain = intent.domain;
    selectedLevel = intent.level;
    renderDomainAndLevelPickers();
    updateStartPracticeUI();
    void startPracticeSession();
  } else if (selectedDomain && selectedLevel) {
    void startPracticeSession();
  } else {
    showScreen('home');
  }
}

function persist(sync=true, immediateSync=true) {
  if (isSandboxSessionActive()) {
    saveSandboxState(state);
    updateProgress();
    return;
  }
  if (!user || !user.id) {
    updateProgress();
    return;
  }
  const saved=saveProgress(storage,user?.id,state);
  if(!saved) {
    if ($('syncStatus')) $('syncStatus').textContent='Browser storage is unavailable. Keep this page open; local progress cannot be saved.';
  } else if(!user) {
    if ($('syncStatus')) $('syncStatus').textContent='Guest progress saved on this device.';
  } else if (sync && user && !navigator.onLine) {
    // Draft separation: local drafts preserved during connection failures with pending sync status
    const pendingDraftMeta = { syncPending: true, syncStatus: 'pending' };
    if (state && state.entries) {
      for (const eId of Object.keys(state.entries)) {
        if (state.entries[eId]) {
          state.entries[eId].syncPending = pendingDraftMeta.syncPending;
          state.entries[eId].syncStatus = pendingDraftMeta.syncStatus;
        }
      }
    }
    if ($('syncStatus')) $('syncStatus').textContent = 'Saved on this device. Pending cloud sync...';
  }
  if(sync && user && client) {
    clearTimeout(syncTimer);
    if (immediateSync) {
      cloud.request();
    } else {
      syncTimer=setTimeout(()=>cloud.request(),100);
    }
  }
  updateProgress();
}
function entry() { return current ? state.entries[current.id] || {} : {}; }
function changeEntry(patch, immediateSync=true) {
  if (isSandboxSessionActive()) {
    if (!current) return;
    state.entries[current.id]={...entry(),...patch,updatedAt:nextTimestamp(state)};
    persist(true, immediateSync);
    return;
  }
  if(!current || !user || !user.id) return;
  state.entries[current.id]={...entry(),...patch,updatedAt:nextTimestamp(state)};
  persist(true, immediateSync);
}
function readThinking() {
  return {response:$('thinking').value};
}
const CORE_DOMAINS = ['Banking', 'Healthcare', 'Insurance', 'Retail'];
let currentDomainTrack = 'all'; // 'core' (240 scenarios) or 'all' (420 scenarios)

const PENDING_AUTH_INTENT_KEY = 'crack_sql_pending_auth_intent_v1';
let pendingAuthIntent = null;
let loginPopupOpen = false;

function handleProfileGoogleSignIn() {
  closeProfileDropdown();
  requestGoogleLogin({
    destination: currentActiveScreen === 'progress' ? 'progressScreen' : 'practice',
    domain: current?.domain || selectedDomain,
    level: current?.level || selectedLevel,
    scenarioId: current?.id || null
  });
}

function savePendingAuthIntent(intent) {
  if (!intent || typeof intent !== 'object') return;
  const normalized = {
    destination: intent.destination || 'practice',
    domain: intent.domain !== undefined ? intent.domain : (selectedDomain || null),
    level: intent.level !== undefined ? intent.level : (selectedLevel || null),
    scenarioId: intent.scenarioId || null,
    certData: intent.certData || null,
    savedAt: Date.now()
  };
  pendingAuthIntent = normalized;
  try {
    sessionStorage.setItem(PENDING_AUTH_INTENT_KEY, JSON.stringify(normalized));
  } catch (_) {}
  try {
    storage.setItem(PENDING_AUTH_INTENT_KEY, JSON.stringify(normalized));
  } catch (_) {}
}

function readPendingAuthIntent() {
  if (pendingAuthIntent) return pendingAuthIntent;
  try {
    const rawSession = sessionStorage.getItem(PENDING_AUTH_INTENT_KEY);
    if (rawSession) {
      const parsed = JSON.parse(rawSession);
      if (parsed && typeof parsed === 'object') {
        pendingAuthIntent = parsed;
        return parsed;
      }
    }
  } catch (_) {}
  try {
    const rawLocal = storage.getItem(PENDING_AUTH_INTENT_KEY);
    if (rawLocal) {
      const parsed = JSON.parse(rawLocal);
      if (parsed && typeof parsed === 'object') {
        pendingAuthIntent = parsed;
        return parsed;
      }
    }
  } catch (_) {}
  return null;
}

function clearPendingAuthIntent() {
  pendingAuthIntent = null;
  try { sessionStorage.removeItem(PENDING_AUTH_INTENT_KEY); } catch (_) {}
  try { storage.removeItem(PENDING_AUTH_INTENT_KEY); } catch (_) {}
}

function openLoginModal(options = {}) {
  const messageText = options.message || 'Sign in with Google to save your Thinking Scores and learning progress.';
  const descEl = $('loginPopupDesc');
  if (descEl) {
    descEl.textContent = messageText;
  }
  const badgeEl = $('loginSelectedTargetBadge');
  const dom = options.domain || selectedDomain;
  const lvl = options.level || selectedLevel;
  if (badgeEl) {
    if (dom && lvl) {
      badgeEl.textContent = `Selected: ${dom} • ${lvl} Practice`;
      badgeEl.style.display = 'inline-block';
    } else if (options.destination === 'progress' || options.destination === 'progressScreen') {
      badgeEl.textContent = 'Destination: My Progress';
      badgeEl.style.display = 'inline-block';
    } else if (options.destination === 'profile') {
      badgeEl.textContent = 'Destination: My Profile';
      badgeEl.style.display = 'inline-block';
    } else if (options.destination === 'certificates' || options.destination === 'certificate') {
      badgeEl.textContent = 'Destination: Certificates';
      badgeEl.style.display = 'inline-block';
    } else if (options.destination === 'paywall') {
      badgeEl.textContent = 'Destination: Premium Unlock';
      badgeEl.style.display = 'inline-block';
    } else {
      badgeEl.style.display = 'none';
    }
  }
  if ($('appMain')) $('appMain').hidden = false;
  if ($('bottomNav')) $('bottomNav').hidden = false;
  const loginScreen = $('loginScreen');
  if (loginScreen) {
    loginScreen.hidden = false;
  }
  loginPopupOpen = true;
}

function closeLoginModal() {
  const loginScreen = $('loginScreen');
  if (loginScreen) {
    loginScreen.hidden = true;
  }
  loginPopupOpen = false;
}

function cancelGoogleLoginPopup() {
  const intent = readPendingAuthIntent();
  if (intent) {
    if (intent.domain && !selectedDomain) selectedDomain = intent.domain;
    if (intent.level && !selectedLevel) selectedLevel = intent.level;
  }
  clearPendingAuthIntent();
  closeLoginModal();
  authNotice = '';
  if ($('loginErrorMessage')) $('loginErrorMessage').textContent = '';
  if ($('appMain')) $('appMain').hidden = false;
  if ($('bottomNav')) $('bottomNav').hidden = false;
  if ($('home')) $('home').classList.add('active');
  if ($('practice')) $('practice').classList.remove('active');
  if ($('progressScreen')) $('progressScreen').classList.remove('active');
  if ($('navHome')) $('navHome').classList.add('active');
  if ($('navPractice')) $('navPractice').classList.remove('active');
  if ($('navProgress')) $('navProgress').classList.remove('active');
  currentActiveScreen = 'home';
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  updateStartPracticeUI();
}

function requestGoogleLogin(intent = {}) {
  const normalizedIntent = {
    destination: intent.destination || 'practice',
    domain: intent.domain !== undefined ? intent.domain : selectedDomain,
    level: intent.level !== undefined ? intent.level : selectedLevel,
    scenarioId: intent.scenarioId || null,
    certData: intent.certData || null
  };
  savePendingAuthIntent(normalizedIntent);
  openLoginModal({
    ...normalizedIntent,
    message: 'Sign in with Google to save your Thinking Scores and learning progress.'
  });
}

function showChooseLevelNotice(msg, isError = true) {
  const noticeEl = $('chooseLevelNotice');
  if (!noticeEl) return;
  if (!msg) {
    noticeEl.hidden = true;
    noticeEl.style.display = 'none';
    noticeEl.textContent = '';
    return;
  }
  noticeEl.hidden = false;
  noticeEl.style.display = 'block';
  noticeEl.style.background = isError ? 'rgba(239, 68, 68, 0.16)' : 'rgba(6, 182, 212, 0.14)';
  noticeEl.style.borderColor = isError ? 'rgba(248, 113, 113, 0.45)' : 'rgba(34, 211, 238, 0.35)';
  noticeEl.style.color = isError ? '#fecaca' : '#a5f3fc';
  noticeEl.textContent = msg;
}

function updateStartPracticeUI() {
  const btn = $('startPracticeBtn');
  const label = $('startPracticeBtnLabel') || $('startPracticeBtnText');
  const hint = $('startPracticeHint');
  if (selectedDomain && selectedLevel) {
    if (btn) {
      btn.disabled = false;
      btn.style.opacity = '1';
    }
    if (label) {
      label.textContent = `Go to Practice (${selectedLevel}) →`;
    }
    if (hint) {
      hint.textContent = user
        ? `Ready to practice ${selectedDomain} (${selectedLevel}). Click Go to Practice to open your next question.`
        : `Selected ${selectedDomain} (${selectedLevel}). Click Go to Practice to sign in with Google.`;
      hint.style.color = '#38bdf8';
    }
  } else {
    if (btn) {
      btn.disabled = true;
      btn.style.opacity = '0.6';
    }
    if (label) {
      label.textContent = 'Go to Practice';
    }
    if (hint) {
      if (selectedDomain && !selectedLevel) {
        hint.textContent = `Selected ${selectedDomain}. Choose a level above to enable Go to Practice.`;
      } else {
        hint.textContent = 'Select a Domain and Difficulty Level above to start your practice session.';
      }
      hint.style.color = 'var(--muted)';
    }
  }
}

let isStartingPracticeSession = false;
let domainWarningTimer = null;

function showDomainSelectionWarning() {
  const warningEl = $('domainSelectionWarning');
  const domainSection = $('domainMissionsSection') || document.querySelector('.domain-missions-section');

  if (warningEl) {
    warningEl.style.display = 'flex';
    const inner = warningEl.querySelector('.domain-selection-toast-inner');
    if (inner) {
      inner.style.animation = 'none';
      void inner.offsetWidth; // trigger reflow
      inner.style.animation = 'domainToastSlideIn 0.25s cubic-bezier(0.16, 1, 0.3, 1) forwards';
    }
    const selectBtn = $('domainWarningSelectBtn') || $('domainWarningOkBtn');
    if (selectBtn && typeof selectBtn.focus === 'function') {
      try { selectBtn.focus(); } catch (_) {}
    }
  }

  if (domainSection) {
    domainSection.classList.add('highlight-choose-domain');
    try {
      const rect = domainSection.getBoundingClientRect();
      const inView = rect.top >= 40 && rect.bottom <= (window.innerHeight || document.documentElement.clientHeight);
      if (!inView) {
        domainSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    } catch (_) {}
  }

  if (domainWarningTimer) {
    clearTimeout(domainWarningTimer);
    domainWarningTimer = null;
  }

  domainWarningTimer = setTimeout(() => {
    clearDomainSelectionWarning(true);
  }, 4000);
}

function clearDomainSelectionWarning(animate = false) {
  if (domainWarningTimer) {
    clearTimeout(domainWarningTimer);
    domainWarningTimer = null;
  }

  const warningEl = $('domainSelectionWarning');
  const domainSection = $('domainMissionsSection') || document.querySelector('.domain-missions-section');

  if (domainSection) {
    domainSection.classList.remove('highlight-choose-domain');
  }

  if (!warningEl) return;

  if (animate) {
    const inner = warningEl.querySelector('.domain-selection-toast-inner');
    if (inner) {
      inner.style.animation = 'domainToastSlideOut 0.2s ease-in forwards';
      setTimeout(() => {
        if (!domainWarningTimer) {
          warningEl.style.display = 'none';
        }
      }, 200);
      return;
    }
  }

  warningEl.style.display = 'none';
}

function goToSelectDomain() {
  clearDomainSelectionWarning(false);
  if (currentActiveScreen !== 'home') {
    showScreen('home');
  }
  const domainSection = $('domainMissionsSection') || $('allDomainsGrid') || document.querySelector('.domain-missions-section');
  if (domainSection) {
    domainSection.classList.add('highlight-choose-domain');
    try {
      domainSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (_) {
      try { domainSection.scrollIntoView(); } catch (e) {}
    }
  }
  setTimeout(() => {
    const firstCard = document.querySelector('#allDomainsGrid .domain-mission-card, .domain-missions-grid .domain-mission-card');
    if (firstCard && typeof firstCard.focus === 'function') {
      try { firstCard.focus(); } catch (_) {}
    }
  }, 250);
}

window.showDomainSelectionWarning = showDomainSelectionWarning;
window.clearDomainSelectionWarning = clearDomainSelectionWarning;
window.goToSelectDomain = goToSelectDomain;
window.pauseDomainWarningTimer = () => {
  if (domainWarningTimer) {
    clearTimeout(domainWarningTimer);
    domainWarningTimer = null;
  }
};
window.resumeDomainWarningTimer = () => {
  const warningEl = $('domainSelectionWarning');
  if (warningEl && warningEl.style.display !== 'none' && !domainWarningTimer) {
    domainWarningTimer = setTimeout(() => {
      clearDomainSelectionWarning(true);
    }, 4000);
  }
};

async function startPracticeSession() {
  const evt = typeof window !== 'undefined' ? window.event : null;
  if (evt && typeof evt.stopPropagation === 'function') {
    evt.stopPropagation();
  }
  if (isStartingPracticeSession) return;
  isStartingPracticeSession = true;
  try {
    if (activeSessionInitPromise) {
      await activeSessionInitPromise;
    }
    const chosenDomain = selectedDomain;
    const chosenLevel = selectedLevel;
    if (!chosenDomain) {
      showDomainSelectionWarning();
      if (currentActiveScreen !== 'home') {
        showScreen('home');
      }
      return;
    }
    if (!chosenLevel) {
      openChooseLevelModal(chosenDomain);
      return;
    }
    if (!isDomainUnlocked(chosenDomain, scenarios, state) || !isLevelUnlocked(chosenDomain, chosenLevel, scenarios, state)) {
      onLockedLevelClick(chosenDomain, chosenLevel);
      return;
    }
    closeChooseLevelModal();
    selectedDomain = chosenDomain;
    selectedLevel = chosenLevel;
    renderDomainAndLevelPickers();
    updateStartPracticeUI();
    await loadDomainScenarios(chosenDomain, { includeSql: true });
    if (!Array.isArray(scenarios) || scenarios.length === 0) {
      await loadFullScenariosInBackground();
    }
    if (!Array.isArray(scenarios) || scenarios.length === 0) {
      showAccessCheckError('Exercises could not be loaded. Please check your connection and try again.');
      return;
    }
    if (isSandboxSessionActive()) {
      if ($('missionMap')) {
        openMissionMap(selectedDomain, selectedLevel);
        return;
      }
      await loadScenario();
      await showScreen('practice');
      return;
    }
    if (!user) {
      requestGoogleLogin({
        destination: 'practice',
        domain: selectedDomain,
        level: selectedLevel
      });
      return;
    }
    if ($('missionMap')) {
      openMissionMap(selectedDomain, selectedLevel);
      return;
    }
    await loadScenario();
    await showScreen('practice');
  } finally {
    isStartingPracticeSession = false;
  }
}

function setDomainTrack(track) {
  currentDomainTrack = track;
  if ($('trackCoreBtn')) $('trackCoreBtn').classList.toggle('active', track === 'core');
  if ($('trackAllBtn')) $('trackAllBtn').classList.toggle('active', track === 'all');
  if ($('extraDomainsWrapper')) $('extraDomainsWrapper').hidden = (track === 'core');
  if ($('progressTrackLabel')) $('progressTrackLabel').textContent = track === 'core' ? 'Verified SQL Progress (4 Core Domains)' : 'Verified SQL Progress (All Domains)';
  if ($('scenarioSearch')) {
    $('scenarioSearch').placeholder = track === 'core' 
      ? '🔍 Search 240 scenarios across 4 core domains...' 
      : '🔍 Search 420 scenarios by title, keyword, or query...';
  }
  updateProgress();
  renderScenarioCatalog();
}

function updateProgress() {
  const activeScenarios = (currentDomainTrack === 'core' && !scenarioSearchQuery)
    ? scenarios.filter(s => CORE_DOMAINS.includes(s.domain))
    : scenarios;
  const completed = activeScenarios.filter(s => isCompleted(s, state.entries[s.id])).length;
  const inProgress = activeScenarios.filter(s => isAttempted(s, state.entries[s.id]) && !isCompleted(s, state.entries[s.id])).length;
  if ($('progressCount')) $('progressCount').textContent = completed + ' / ' + activeScenarios.length;
  if ($('progressFill')) $('progressFill').style.width = (activeScenarios.length ? (completed / activeScenarios.length * 100) : 0) + '%';
  if ($('progressStages')) {
    const started = activeScenarios.filter(s => isAttempted(s, state.entries[s.id])).length;
    $('progressStages').textContent = `${completed} completed (score ≥ 7) · ${inProgress} in progress · ${activeScenarios.length - started} not started`;
  }
  if (current) {
    updatePracticeHeaderProgress(current.domain, current.level);
    const e = entry();
    const isCurCompleted = isCompleted(current, e);
    const isCurAttempted = isAttempted(current, e);
    if ($('learningStage')) {
      if (isCurCompleted) {
        $('learningStage').textContent = 'Completed (Score ≥ 7)';
      } else if (isCurAttempted) {
        $('learningStage').textContent = (typeof e.assessment?.score === 'number') 
          ? `Attempted • Thinking Score: ${e.assessment.score}/10` 
          : 'In progress';
      } else {
        $('learningStage').textContent = 'Not started';
      }
    }
    if ($('doneTag')) {
      $('doneTag').classList.toggle('show', isCurCompleted || isCurAttempted);
      if (isCurCompleted) {
        $('doneTag').textContent = 'Completed ✓';
        $('doneTag').style.background = '#dcfce7';
        $('doneTag').style.color = '#15803d';
      } else if (isCurAttempted) {
        $('doneTag').textContent = (typeof e.assessment?.score === 'number') ? 'Attempted' : 'In Progress';
        $('doneTag').style.background = '#fef3c7';
        $('doneTag').style.color = '#b45309';
      }
    }
  }
  renderProgressScreen();
  updateNotificationsUI();
}

let cachedAdminNotifications = [];

async function fetchAdminNotifications() {
  if (!client) return cachedAdminNotifications;
  try {
    const { data, error } = await client
      .from('app_notifications')
      .select('*')
      .eq('is_active', true)
      .order('created_at', { ascending: false });
    if (error) {
      console.warn('app_notifications fetch error:', error);
    } else if (Array.isArray(data)) {
      cachedAdminNotifications = data;
    }
  } catch (err) {
    console.warn('app_notifications fetch exception:', err);
  }
  return cachedAdminNotifications;
}

function updateNotificationsUI() {
  const contestState = typeof getContestState === 'function' ? getContestState() : null;
  renderNotificationsUI({
    scenarios,
    state,
    user,
    currentUsername,
    activeContest: contestState?.contest || null,
    adminNotifications: cachedAdminNotifications
  });
}
function formatTextWithCodeChips(text, scenario) {
  if (!text) return '';
  let str = String(text);

  if (str.includes('<code')) {
    return str.replace(/<code>/gi, '<code class="inline-code-chip">');
  }

  str = escapeHtml(str);

  // 1. Quoted values (e.g., 'ACTIVE', 'COMPLETED', 'Active')
  str = str.replace(/'([^']+)'/g, '<code class="inline-code-chip">&apos;$1&apos;</code>');

  // 2. Backticked values (e.g. `accounts`, `status`, `customer_id`)
  str = str.replace(/`([^`]+)`/g, '<code class="inline-code-chip">$1</code>');

  // 3. Snake_case identifiers (like patient_id, appointment_date, total_amount, customer_id, account_id)
  str = str.replace(/\b([a-z0-9]+_[a-z0-9_]+)\b/gi, '<code class="inline-code-chip">$1</code>');

  // 4. Known required/relevant tables for current scenario
  const scenarioTables = Array.isArray(scenario?.requiredTables) && scenario.requiredTables.length > 0
    ? scenario.requiredTables
    : (Array.isArray(scenario?.tables) ? scenario.tables : []);
  
  scenarioTables.forEach(t => {
    if (t && t.length > 1) {
      const re = new RegExp(`\\b${t}\\b`, 'gi');
      str = str.replace(re, `<code class="inline-code-chip">${t}</code>`);
    }
  });

  // 5. Relevant columns / concepts from current scenario
  if (scenario && Array.isArray(scenario.relevantColumns)) {
    scenario.relevantColumns.forEach(c => {
      if (c && c.length > 1 && !c.includes('_') && isNaN(c)) {
        const re = new RegExp(`\\b${c}\\b`, 'gi');
        str = str.replace(re, `<code class="inline-code-chip">${c}</code>`);
      }
    });
  }

  return str;
}

function getScenarioDataEngineerThinking(scenario) {
  if (!scenario) return { step1: '', step2: '', step3: '' };

  // 1. Prefer reviewed, scenario-specific explanation if stored against scenario ID:
  if (scenario.dataEngineerThinking) {
    const dt = scenario.dataEngineerThinking;
    return {
      step1: dt.step1 || dt.data || '',
      step2: dt.step2 || dt.rule || '',
      step3: dt.step3 || dt.result || ''
    };
  }

  // 2. Derive specific 3 steps using actual scenario properties:
  const reqTables = Array.isArray(scenario.requiredTables) && scenario.requiredTables.length > 0
    ? scenario.requiredTables
    : (Array.isArray(scenario.tables) && scenario.tables.length > 0 ? scenario.tables : ['accounts']);

  const sqlUpper = String(scenario.sql || '').toUpperCase();
  const pseudoText = String(scenario.pseudo || scenario.solution_approach || scenario.logic || '').trim();

  // --- Step 1: Find the right data ---
  let step1 = '';
  if (scenario.exampleThinking?.sources && !scenario.exampleThinking.sources.toLowerCase().includes('all tables')) {
    step1 = scenario.exampleThinking.sources;
  } else {
    if (reqTables.length === 1) {
      const t = reqTables[0];
      if (t === 'accounts') step1 = `Use the accounts table, where account details, balances, and statuses are stored.`;
      else if (t === 'customers' || t === 'patients' || t === 'clients' || t === 'investors' || t === 'students') step1 = `Use the ${t} table, where entity profiles, segments, and master records are stored.`;
      else if (t === 'transactions' || t === 'visits' || t === 'claims' || t === 'trades' || t === 'test_results' || t === 'assessments' || t === 'order_items') step1 = `Use the ${t} table, where event log activity, types, and amounts are recorded.`;
      else if (t === 'account_products' || t === 'doctors' || t === 'insurance_products' || t === 'securities' || t === 'chip_products' || t === 'courses' || t === 'products') step1 = `Use the ${t} catalog table, where product and item definitions are stored.`;
      else step1 = `Use the ${t} table to locate the specific records required for this query.`;
    } else if (reqTables.length === 2) {
      step1 = `Use the ${reqTables[0]} and ${reqTables[1]} tables to combine master profiles with matching record details.`;
    } else {
      step1 = `Use the ${reqTables.join(', ')} tables, joining them on primary and foreign keys to assemble the dataset.`;
    }
  }

  // --- Step 2: Apply the business rule ---
  let step2 = '';
  if (scenario.exampleThinking?.steps) {
    step2 = scenario.exampleThinking.steps;
  } else if (pseudoText) {
    let cleanPseudo = pseudoText;
    if (cleanPseudo.toLowerCase().startsWith('i will ')) {
      cleanPseudo = cleanPseudo.slice(7).trim();
      cleanPseudo = cleanPseudo.charAt(0).toUpperCase() + cleanPseudo.slice(1);
    }
    step2 = cleanPseudo;
    if (sqlUpper.includes("WHERE STATUS = 'ACTIVE'") || sqlUpper.includes("WHERE STATUS='ACTIVE'")) {
      if (!step2.toLowerCase().includes('leave out') && !step2.toLowerCase().includes('exclude')) {
        step2 += " Leave out Closed, Dormant, Pending, and Suspended records.";
      }
    }
  } else {
    if (sqlUpper.includes("WHERE STATUS = 'ACTIVE'") || sqlUpper.includes("WHERE STATUS='ACTIVE'")) {
      step2 = "Keep only records where status is Active. Leave out Closed, Dormant, Pending, and Suspended records.";
    } else if (sqlUpper.includes('WHERE BALANCE >') || sqlUpper.includes('WHERE AMOUNT >') || sqlUpper.includes('WHERE PREMIUM_AMOUNT >')) {
      step2 = "Filter for records exceeding the specified monetary threshold in the business question.";
    } else if (sqlUpper.includes('COUNT(')) {
      step2 = "Apply the required filter conditions and compute the aggregate total count of matching records.";
    } else if (sqlUpper.includes('SUM(') || sqlUpper.includes('AVG(')) {
      step2 = "Group and aggregate target records to calculate total or average values as requested.";
    } else if (sqlUpper.includes('JOIN ')) {
      step2 = "Join matching records across tables using key fields and apply required filter criteria.";
    } else {
      step2 = "Filter and transform records according to the specific criteria required by the question.";
    }
  }

  // --- Step 3: Shape the final result ---
  let step3 = '';
  if (scenario.exampleThinking?.check) {
    step3 = scenario.exampleThinking.check;
  } else {
    if (sqlUpper.includes('SELECT *')) {
      step3 = "Show all recorded columns for the matching target records.";
    } else if (sqlUpper.includes('COUNT(')) {
      step3 = "Return the total count of matching records as a single calculated result.";
    } else if (sqlUpper.includes('GROUP BY')) {
      step3 = "Output the summary categories alongside their calculated aggregate totals.";
    } else if (sqlUpper.includes('ORDER BY')) {
      step3 = "Present the final output sorted in the requested sequence.";
    } else {
      step3 = "Return the requested output columns and matching target records.";
    }
  }

  return { step1, step2, step3 };
}

const UI_SVG_PATHS = {
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  lightbulb: '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
  edit: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>'
};

function uiSvgIcon(name, size = 15, extraStyle = '') {
  const paths = UI_SVG_PATHS[name] || UI_SVG_PATHS.target;
  const styleAttr = extraStyle ? ` style="${extraStyle}"` : '';
  return `<svg class="ui-svg-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${styleAttr}>${paths}</svg>`;
}

const GOOGLE_G_ICON_SVG = `<svg class="google-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="flex-shrink:0;"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>`;

function getDomainBannerImageUrl(domain) {
  const slug = getDomainSlug(domain);
  return `public/images/domains/${slug}.webp`;
}

function renderDomainAppIconHtml(domain, extraClass = '') {
  const slug = getDomainSlug(domain);
  const cls = extraClass ? `domain-icon-wrap ${extraClass}` : 'domain-icon-wrap';
  return `<div class="${cls}"><img src="public/icons/${escapeHtml(slug)}.webp" alt="${escapeHtml(domain)}" loading="lazy" /></div>`;
}

function renderHowToThinkCard(scenario) {
  if (!scenario) return '';

  const { step1, step2, step3 } = getScenarioDataEngineerThinking(scenario);

  const formatted1 = formatTextWithCodeChips(step1, scenario);
  const formatted2 = formatTextWithCodeChips(step2, scenario);
  const formatted3 = formatTextWithCodeChips(step3, scenario);

  return `
    <div class="how-to-think-card-v2">
      <div class="how-to-think-header">
        <span class="how-to-think-lightbulb">${uiSvgIcon('lightbulb', 16)}</span>
        <span class="how-to-think-heading">How to Think Like a Data Engineer</span>
      </div>
      <div class="how-to-think-steps-list">
        <div class="how-to-think-step-item">
          <div class="how-to-think-step-title">1. Find the right data</div>
          <div class="how-to-think-step-body">${formatted1}</div>
        </div>
        <div class="how-to-think-step-item">
          <div class="how-to-think-step-title">2. Apply the business rule</div>
          <div class="how-to-think-step-body">${formatted2}</div>
        </div>
        <div class="how-to-think-step-item">
          <div class="how-to-think-step-title">3. Shape the final result</div>
          <div class="how-to-think-step-body">${formatted3}</div>
        </div>
      </div>
    </div>
  `;
}

let assessmentRevealRafId = null;

function renderAssessment(result) {
  const feedbackEl = $('feedback');
  const scoreEl = $('score');
  const msgEl = $('assessmentMessage');
  const ring = $('scoreRing');
  const num = $('scoreNum');
  const headline = $('scoreHeadline');
  const howToThinkBox = $('howToThinkBox');
  const hasResult = Boolean(result && typeof result === 'object' && typeof result.score === 'number');

  if (assessmentRevealRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(assessmentRevealRafId);
    assessmentRevealRafId = null;
  }

  if (!hasResult) {
    if (feedbackEl) {
      feedbackEl.classList.remove('active', 'result-enter');
      feedbackEl.setAttribute('data-has-result', 'false');
    }
    if (scoreEl) scoreEl.textContent = '';
    if (msgEl) msgEl.textContent = '';
    if (ring) ring.style.background = 'conic-gradient(var(--line) 0deg, var(--line) 360deg)';
    if (num) num.textContent = '0';
    if (headline) headline.textContent = 'Explain your plan to calculate score (Goal, Sources, Logic)';
    if (howToThinkBox) {
      howToThinkBox.hidden = true;
      howToThinkBox.innerHTML = '';
      howToThinkBox.classList.remove('result-enter');
    }
    ['Goal', 'Sources', 'Steps', 'Check'].forEach(k => {
      const chip = $('chip' + k);
      if (chip) { chip.className = 'score-chip'; chip.textContent = k; }
    });
    return;
  }

  const score = result.score;
  const deg = (score / 10) * 360;
  const ringColor = result.ready ? 'var(--good)' : score >= 5 ? 'var(--warn)' : 'var(--primary)';
  if (ring) ring.style.background = `conic-gradient(${ringColor} ${deg}deg, var(--line) 0deg)`;
  if (num) num.textContent = String(score);

  if (headline) {
    headline.textContent = result.ready
      ? `✓ Score ${score}/10 — Great intuition! (Ready to generate SQL)`
      : score >= 5
      ? `Thinking Score: ${score}/10 — Good intuition! Review the decoded plan below.`
      : `Thinking Score: ${score}/10 — Review how a data engineer thinks below.`;
  }

  if (scoreEl) scoreEl.textContent = `Thinking Score: ${score}/10`;
  const resolvedMessage =
    typeof result.message === 'string' && result.message
      ? result.message
      : Array.isArray(result.feedback) && result.feedback.length
      ? result.feedback.join(' ')
      : '';
  if (msgEl) msgEl.textContent = resolvedMessage;

  if ($('improve')) $('improve').innerHTML = '';

  // Decode and show: "How to Think Like a Data Engineer"
  if (howToThinkBox && current) {
    howToThinkBox.innerHTML = renderHowToThinkCard(current);
    howToThinkBox.hidden = false;
  }

  if (feedbackEl) {
    feedbackEl.classList.add('active');
    feedbackEl.setAttribute('data-has-result', 'true');
  }

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (!prefersReducedMotion && typeof requestAnimationFrame === 'function') {
    if (feedbackEl) feedbackEl.classList.add('result-enter');
    if (howToThinkBox && !howToThinkBox.hidden) howToThinkBox.classList.add('result-enter');
    if (feedbackEl) void feedbackEl.offsetHeight;
    assessmentRevealRafId = requestAnimationFrame(() => {
      assessmentRevealRafId = null;
      if (feedbackEl) feedbackEl.classList.remove('result-enter');
      if (howToThinkBox) howToThinkBox.classList.remove('result-enter');
    });
  } else {
    if (feedbackEl) feedbackEl.classList.remove('result-enter');
    if (howToThinkBox) howToThinkBox.classList.remove('result-enter');
  }
}
function updateGates() {
  const e = entry();
  if ($('practiceStatus')) $('practiceStatus').textContent = current ? labels[stage(current, e)] : '';
  const thinkingScore = typeof e.assessment?.score === 'number'
    ? e.assessment.score
    : (typeof e.thinkingScore === 'number' ? e.thinkingScore : 0);
  const isV7 = isEngine3Assessment(e.assessment);
  const unlocked = Boolean(
    e.completed || (isV7 ? e.assessment?.ready === true && thinkingScore >= 7 : thinkingScore >= 7)
  );
  if ($('nextButton')) $('nextButton').disabled = !unlocked;
  const genBtn = $('generateSqlBtn');
  if (genBtn) {
    genBtn.disabled = !unlocked;
    genBtn.setAttribute('aria-disabled', unlocked ? 'false' : 'true');
  }
  const unlockHint = $('sqlUnlockHint');
  if (unlockHint) {
    unlockHint.textContent = unlocked
      ? '✓ Thinking verified (Score ≥ 7/10). Copy the PostgreSQL package below to practice in DB Fiddle.'
      : 'Complete your thinking plan (Score ≥ 7/10) or copy the PostgreSQL package below to practice in DB Fiddle.';
    unlockHint.classList.toggle('unlocked', unlocked);
  }
  const genPanel = $('generatedSqlPanel');
  const genCode = $('generatedSqlCode');
  if (genPanel) {
    if (!unlocked || !e.sql) {
      genPanel.hidden = true;
      if (genCode) genCode.textContent = '';
    } else {
      genPanel.hidden = false;
      if (genCode) genCode.textContent = e.sql;
    }
  }
}

async function copySchemaAndOpenFiddle() {
  const confirmEl = $('fiddleCopyConfirmation');
  if (!current) {
    if (confirmEl) {
      confirmEl.style.color = '#dc2626';
      confirmEl.textContent = 'Please select a scenario first.';
    }
    return;
  }

  // Ensure full scenario data (including reference SQL and variants) is loaded
  if (!(current.sql || current.answer_sql)) {
    try {
      const full = await ensureFullScenario(current);
      if (full) current = full;
    } catch (e) {
      console.warn('ensureFullScenario notice:', e);
    }
  }

  // Retrieve effective scenario variant and specific reference SQL answer
  const baseEffective = (typeof getEffectiveScenario === 'function'
    ? getEffectiveScenario(current, user?.id || 'guest_user', state)
    : null) || current;

  const effective = {
    ...current,
    ...baseEffective,
    domain: baseEffective.domain || current.domain || '',
    level: baseEffective.level || current.level || '',
    question: baseEffective.question || baseEffective.business_scenario || current.question || current.business_scenario || '',
    sql: baseEffective.sql || baseEffective.answer_sql || current.sql || current.answer_sql || '',
    selectedVariant: baseEffective.selectedVariant || current.selectedVariant || null
  };

  // Fallback to scenario catalog if reference SQL or question is not yet loaded on current
  if ((!effective.sql || !effective.question) && Array.isArray(scenarios)) {
    const fromBank = scenarios.find(s => s.id === (effective.id || current.id));
    if (fromBank) {
      if (!effective.sql) {
        effective.sql = fromBank.sql || fromBank.answer_sql || '';
      }
      if (!effective.question) {
        effective.question = fromBank.question || fromBank.business_scenario || '';
      }
      if (!effective.domain) {
        effective.domain = fromBank.domain || '';
      }
      if (!effective.level) {
        effective.level = fromBank.level || '';
      }
    }
  }

  // Never fall back to Banking assets for another domain
  const domain = effective.domain;
  const asset = domain ? (data?.assets?.[domain] || DOMAIN_SCHEMA_ASSETS[domain]) : null;
  if (!domain || !asset || !asset.schema || !asset.sample || !effective.sql) {
    if (confirmEl) {
      confirmEl.style.color = '#dc2626';
      confirmEl.textContent = 'Scenario database setup (schema, sample data, or reference SQL) is unavailable. Please reload the exercise.';
    }
    return;
  }

  const completePackage = buildFiddlePracticePackage(effective, asset);
  if (!completePackage) {
    if (confirmEl) {
      confirmEl.style.color = '#dc2626';
      confirmEl.textContent = 'Could not prepare a valid PostgreSQL package for this scenario.';
    }
    return;
  }

  let copied = false;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(completePackage);
      copied = true;
    }
  } catch (err) {
    console.warn('Clipboard writeText failed, using fallback', err);
  }

  if (!copied) {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = completePackage;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      copied = document.execCommand('copy');
      document.body.removeChild(textarea);
    } catch (e) {
      console.warn('Fallback copy failed', e);
    }
  }

  if (confirmEl) {
    if (copied) {
      confirmEl.style.color = '#5eead4';
      confirmEl.textContent = '✓ PostgreSQL package copied to clipboard! In DB Fiddle, select PostgreSQL, paste Schema + Sample Data in Schema SQL (left) and Reference Query in Query SQL (right), then click Run.';
    } else {
      confirmEl.style.color = '#dc2626';
      confirmEl.textContent = 'Could not copy to clipboard. Please check browser clipboard permissions.';
    }
  }

  try {
    window.open('https://www.db-fiddle.com/', '_blank', 'noopener,noreferrer');
  } catch (err) {
    console.warn('window.open blocked or failed:', err);
  }
}

function updateSqlEditorStatus(label, type) {
  const textEl = $('sqlStatusText');
  const dotEl = $('sqlStatusDot');
  if (textEl) textEl.textContent = label;
  if (dotEl) {
    dotEl.className = 'sql-status-indicator ' + type;
  }
}

function highlightSql(code) {
  if (!code) return '';
  let html = code
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // SQL comments (-- ...)
  const comments = [];
  html = html.replace(/(--.*$)/gm, (match) => {
    comments.push(match);
    return `__SQL_COMMENT_${comments.length - 1}__`;
  });

  // SQL strings ('...')
  const strings = [];
  html = html.replace(/('([^'\\]|\\.)*')/g, (match) => {
    strings.push(match);
    return `__SQL_STRING_${strings.length - 1}__`;
  });

  // SQL keywords
  const keywords = [
    'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL',
    'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN', 'JOIN',
    'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'AS', 'ON',
    'DISTINCT', 'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
    'WITH', 'OVER', 'PARTITION BY', 'BY', 'BETWEEN', 'LIKE', 'ILIKE',
    'ASC', 'DESC', 'INTO', 'VALUES', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE'
  ];
  keywords.sort((a, b) => b.length - a.length);
  const kwRegex = new RegExp(`\\b(${keywords.join('|')})\\b`, 'gi');
  html = html.replace(kwRegex, '<span class="tok-kw">$1</span>');

  // SQL aggregate & scalar functions
  const funcs = [
    'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'ROUND', 'NOW',
    'DATE_TRUNC', 'EXTRACT', 'CONCAT', 'LOWER', 'UPPER', 'TRIM', 'CAST',
    'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE'
  ];
  funcs.sort((a, b) => b.length - a.length);
  const fnRegex = new RegExp(`\\b(${funcs.join('|')})\\b(?=\\s*\\()`, 'gi');
  html = html.replace(fnRegex, '<span class="tok-fn">$1</span>');

  // Numbers
  html = html.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tok-num">$1</span>');

  // Restore strings
  strings.forEach((str, i) => {
    html = html.replace(`__SQL_STRING_${i}__`, `<span class="tok-str">${str}</span>`);
  });

  // Restore comments
  comments.forEach((comm, i) => {
    html = html.replace(`__SQL_COMMENT_${i}__`, `<span class="tok-cmt">${comm}</span>`);
  });

  return html;
}

function updateSqlEditorView() {
  const textarea = $('learnerSql');
  if (!textarea) return;
  const sql = textarea.value;

  const highlightCode = $('sqlHighlightCode');
  if (highlightCode) {
    highlightCode.innerHTML = highlightSql(sql) + (sql.endsWith('\n') ? ' ' : '');
  }

  const gutter = $('sqlGutter');
  if (gutter) {
    const lines = sql.split('\n').length;
    let gutterHtml = '';
    for (let i = 1; i <= Math.max(lines, 1); i++) {
      gutterHtml += `<div class="sql-line-num">${i}</div>`;
    }
    gutter.innerHTML = gutterHtml;
  }

  const lineCountEl = $('sqlLineCount');
  if (lineCountEl) {
    lineCountEl.textContent = `Lines: ${sql.split('\n').length}`;
  }

  const charCountEl = $('sqlCharCount');
  if (charCountEl) {
    charCountEl.textContent = `Chars: ${sql.length}`;
  }

  syncEditorScroll();
}

function syncEditorScroll() {
  const textarea = $('learnerSql');
  const highlightPre = $('sqlHighlightPre');
  const gutter = $('sqlGutter');
  if (textarea && highlightPre) {
    highlightPre.scrollTop = textarea.scrollTop;
    highlightPre.scrollLeft = textarea.scrollLeft;
  }
  if (textarea && gutter) {
    gutter.scrollTop = textarea.scrollTop;
  }
}

function copyLearnerSql() {
  const sql = ($('learnerSql')?.value || '').trim();
  if (!sql) {
    updateSqlEditorStatus('PostgreSQL • Editor empty', 'ready');
    setTimeout(() => updateSqlEditorStatus('PostgreSQL • Ready', 'ready'), 1500);
    return;
  }
  try {
    navigator.clipboard.writeText(sql);
    const btn = $('copySqlBtn');
    if (btn) {
      const origHtml = btn.innerHTML;
      btn.innerHTML = '<span class="ide-btn-icon">✓</span><span>Copied!</span>';
      setTimeout(() => { if (btn) btn.innerHTML = origHtml; }, 2000);
    }
  } catch (err) {
    console.error('Clipboard error:', err);
  }
}

function clearLearnerSql() {
  const textarea = $('learnerSql');
  if (!textarea || !textarea.value.trim()) return;
  textarea.value = '';
  changeEntry({ sql: '', fiddleFingerprint: null, evaluationFingerprint: null, evaluationResult: null });
  renderSqlEvaluation(null);
  updateSqlEditorView();
  updateGates();
  updateSqlEditorStatus('PostgreSQL • Ready', 'ready');
  textarea.focus();
}

function renderResultTable(result) {
  if (!result || !Array.isArray(result.columns) || !result.columns.length || !Array.isArray(result.rows) || !result.rows.length) {
    return '';
  }
  const total = result.actualRows || result.rows.length;
  const displayRows = result.rows.slice(0, 25);
  const rowsNote = total === 1 ? '1 row' : `${total} rows`;
  const truncation = total > displayRows.length ? ` (showing first ${displayRows.length})` : '';

  return `
    <div class="sql-result-wrap">
      <div class="sql-result-meta">
        <span>Query Output: <strong>${escapeHtml(rowsNote)}</strong>${escapeHtml(truncation)}</span>
        <span class="muted small">${result.columns.length} column${result.columns.length === 1 ? '' : 's'}</span>
      </div>
      <div class="table-scroll" style="max-height: 220px; background: #ffffff;">
        <table class="sample-table">
          <thead>
            <tr>${result.columns.map(c => `<th>${escapeHtml(String(c))}</th>`).join('')}</tr>
          </thead>
          <tbody>
            ${displayRows.map(row => `
              <tr>${row.map(val => `<td>${escapeHtml(val === null ? 'NULL' : String(val))}</td>`).join('')}</tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderSqlEvaluation(result) {
  const box = $('sqlEvaluation');
  if (!box) return;
  if (!result) {
    box.hidden = true;
    box.className = 'evaluation';
    box.innerHTML = '<strong id="sqlEvaluationTitle"></strong><p id="sqlEvaluationMessage"></p><pre id="sqlPreview" hidden></pre>';
    updateSqlEditorStatus('PostgreSQL • Ready', 'ready');
    return;
  }
  box.hidden = false;
  const preview = Array.isArray(result.preview) && result.preview.length ? result.preview : null;
  const previewText = preview ? 'Result preview:\n' + preview.map(row => row.map(val => val === null ? 'NULL' : val).join(' | ')).join('\n') : '';
  const tableHtml = renderResultTable(result);

  if (result.passed) {
    updateSqlEditorStatus('PostgreSQL • Query verified ✓', 'verified');
    box.className = 'sql-verified-card';
    box.innerHTML = `
      <div class="sql-verified-title-row">
        <span class="sql-verified-icon">✓</span>
        <span class="sql-verified-label" id="sqlEvaluationTitle">SQL Result Verified</span>
        <span class="sql-verified-tag">Passed</span>
      </div>
      <div class="sql-verified-msg" id="sqlEvaluationMessage">${escapeHtml(result.message || 'Your query produced the expected result!')}</div>
      ${tableHtml || (preview ? `<pre id="sqlPreview" class="sql-preview-table">${escapeHtml(previewText)}</pre>` : '<pre id="sqlPreview" hidden></pre>')}
    `;
  } else {
    updateSqlEditorStatus('PostgreSQL • Query error', 'error');
    box.className = 'sql-error-card';
    let guidance = 'Check your query logic, filters, and column expressions.';
    if (/relation .* does not exist/i.test(result.message || '')) {
      guidance = 'Check the table name in FROM / JOIN and verify schema tabs.';
    } else if (/column .* does not exist/i.test(result.message || '')) {
      guidance = 'Check the column name in SELECT, WHERE, or GROUP BY and try again.';
    } else if (/syntax error/i.test(result.message || '')) {
      guidance = 'Check your PostgreSQL SQL syntax, commas, and keyword spelling.';
    } else if (/timed out|statement_timeout/i.test(result.message || '')) {
      guidance = 'Query exceeded the 4-second timeout limit. Check for missing JOIN conditions or cartesian products.';
    } else if (/engine|connection|could not start|failed to load/i.test(result.message || '')) {
      guidance = 'Click "Reset SQL" or reload to restart the local PostgreSQL engine.';
    } else if (/busy/i.test(result.message || '')) {
      guidance = 'The database engine is currently busy. Please wait a moment.';
    } else if (/columns but received|rows but received|values do not match/i.test(result.message || '')) {
      guidance = 'Compare your actual query output below with the expected scenario requirements.';
    }
    box.innerHTML = `
      <div class="sql-error-title-row">
        <span class="sql-error-icon">⚠</span>
        <span class="sql-error-label" id="sqlEvaluationTitle">${result.kind === 'result' ? 'Result Mismatch' : (result.kind === 'guard' ? 'Query Guard' : 'SQL Error')}</span>
      </div>
      <div class="sql-error-code-msg" id="sqlEvaluationMessage">${escapeHtml(result.message || 'Query execution error or mismatch.')}</div>
      <div class="sql-error-guidance">${escapeHtml(guidance)}</div>
      ${tableHtml || (preview ? `<pre id="sqlPreview" class="sql-preview-table">${escapeHtml(previewText)}</pre>` : '<pre id="sqlPreview" hidden></pre>')}
    `;
  }
}

async function resetCurrentSqlSession() {
  if (!current || !data?.assets?.[current.domain]) return;
  if (sqlEngineManager.isBusy()) return;

  try {
    renderSqlEvaluation(null);
    if ($('sqlGate')) {
      $('sqlGate').textContent = '🔄 Recreating clean scenario database...';
      $('sqlGate').style.color = 'var(--muted)';
    }
    const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
    await sqlEngineManager.resetScenario(effective, data.assets[effective.domain]);
    if ($('sqlGate')) {
      $('sqlGate').textContent = '✓ Scenario database session reset to clean state.';
      $('sqlGate').style.color = '#166534';
    }
    updateGates();
  } catch (err) {
    console.error('Reset scenario failed:', err);
    renderSqlEvaluation({
      passed: false,
      kind: 'engine',
      message: `Failed to reset scenario database: ${err.message}. Click "Reset SQL" to retry.`
    });
  }
}

// Presentation only: do not change the scenario used for evaluation or progress.
function getPracticeQuestionPresentation(scenario, selectedVariant = null) {
  const question = selectedVariant ? selectedVariant.question : scenario.question;
  const text = typeof question === 'string' ? question : '';
  // Split only a recognizable trailing instruction, retaining its original wording.
  // Unknown wording stays intact in the business card.
  const instruction = /(?:How would you (?:prepare|produce|obtain|organize|present) [^?\n]+\?\s*)?(?:Explain|Describe) your (?:approach|reasoning|method) in your own words\.\s*(?:You do not need to write SQL|No SQL is required)\.[ \t\r\n]*$/i.exec(text);
  if (instruction && instruction.index > 0 && /[.!?\s]/.test(text[instruction.index - 1])) {
    const business = text.slice(0, instruction.index);
    if (business.trim()) return { business, instruction: instruction[0] };
  }
  return { business: text, instruction: '' };
}

function buildManagerPortraitSvg(accent, shirt, hair, badgeChar) {
  return `<svg viewBox="0 0 64 64" width="64" height="64" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-hidden="true">
    <rect width="64" height="64" rx="16" fill="#0B132B"/>
    <circle cx="32" cy="32" r="28" fill="${accent}" fill-opacity="0.14"/>
    <path d="M14 58C15.5 46.5 22.5 41 32 41C41.5 41 48.5 46.5 50 58" fill="${shirt}"/>
    <path d="M26 41L32 49L38 41" fill="#E2E8F0"/>
    <path d="M30.5 43.5H33.5L34.5 55H29.5L30.5 43.5Z" fill="${accent}"/>
    <circle cx="32" cy="26" r="11" fill="#F1C27D"/>
    <path d="M21 25C21 17.5 25.8 13 32 13C38.2 13 43 17.5 43 25C41.2 21.5 37.5 19.5 32 19.5C26.5 19.5 22.8 21.5 21 25Z" fill="${hair}"/>
    <circle cx="28" cy="26.5" r="1.4" fill="#0F172A"/>
    <circle cx="36" cy="26.5" r="1.4" fill="#0F172A"/>
    <path d="M28.5 31.2C30.2 32.6 33.8 32.6 35.5 31.2" stroke="#0F172A" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="50" cy="14" r="8" fill="#0F172A" stroke="${accent}" stroke-width="1.5"/>
    <text x="50" y="17.5" text-anchor="middle" font-size="9.5" font-family="sans-serif" font-weight="800" fill="${accent}">${badgeChar}</text>
  </svg>`;
}

function buildDomainSceneSvg(domainKey, accent, gold) {
  const motifByDomain = {
    Banking: `
      <rect x="18" y="18" width="84" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <path d="M26 30H58M26 40H48" stroke="#FAF6EE" stroke-opacity="0.85" stroke-width="2" stroke-linecap="round"/>
      <path d="M28 58L42 48L54 53L72 36L88 41" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="72" cy="36" r="3" fill="${gold}"/>
      <circle cx="88" cy="41" r="3" fill="${accent}"/>
      <rect x="114" y="22" width="48" height="44" rx="8" fill="#162952" stroke="${gold}" stroke-opacity="0.5" stroke-width="1.4"/>
      <circle cx="138" cy="44" r="12" stroke="${gold}" stroke-width="2"/>
      <text x="138" y="48" text-anchor="middle" font-size="11" font-family="sans-serif" font-weight="800" fill="${gold}">₹</text>
    `,
    Healthcare: `
      <rect x="18" y="18" width="88" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <path d="M26 46H42L48 32L56 56L64 38L70 46H94" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="118" y="22" width="44" height="44" rx="10" fill="#162952" stroke="${gold}" stroke-opacity="0.45" stroke-width="1.4"/>
      <path d="M140 32V56M128 44H152" stroke="${gold}" stroke-width="3.2" stroke-linecap="round"/>
    `,
    Insurance: `
      <rect x="18" y="18" width="84" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <path d="M28 32H74M28 42H62M28 52H82" stroke="#FAF6EE" stroke-opacity="0.8" stroke-width="2" stroke-linecap="round"/>
      <path d="M138 20L156 27V42C156 54 148 62 138 66C128 62 120 54 120 42V27L138 20Z" fill="#162952" stroke="${gold}" stroke-width="1.8"/>
      <path d="M131 43L136 48L146 37" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    `,
    Retail: `
      <rect x="18" y="18" width="84" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <rect x="28" y="44" width="10" height="16" rx="2" fill="${accent}"/>
      <rect x="44" y="36" width="10" height="24" rx="2" fill="${gold}"/>
      <rect x="60" y="28" width="10" height="32" rx="2" fill="${accent}"/>
      <rect x="76" y="33" width="10" height="27" rx="2" fill="#FAF6EE" fill-opacity="0.85"/>
      <rect x="114" y="22" width="48" height="44" rx="8" fill="#162952" stroke="${gold}" stroke-opacity="0.5" stroke-width="1.4"/>
      <path d="M126 34H150L147 50H129L126 34Z" stroke="${gold}" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="132" cy="56" r="2.5" fill="${accent}"/>
      <circle cx="144" cy="56" r="2.5" fill="${accent}"/>
    `,
    'Capital Markets': `
      <rect x="18" y="18" width="90" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <path d="M28 56L44 44L58 49L76 31L96 26" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="76" cy="31" r="3" fill="${gold}"/>
      <circle cx="96" cy="26" r="3" fill="${gold}"/>
      <rect x="118" y="22" width="44" height="44" rx="8" fill="#162952" stroke="${gold}" stroke-opacity="0.45" stroke-width="1.4"/>
      <path d="M130 50V38M140 50V30M150 50V34" stroke="${gold}" stroke-width="3" stroke-linecap="round"/>
    `,
    Semiconductor: `
      <rect x="18" y="18" width="84" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <circle cx="60" cy="44" r="16" stroke="${accent}" stroke-width="1.8"/>
      <path d="M48 44H72M60 32V56" stroke="${gold}" stroke-width="1.4"/>
      <rect x="118" y="24" width="40" height="40" rx="6" fill="#162952" stroke="${gold}" stroke-width="1.6"/>
      <rect x="128" y="34" width="20" height="20" rx="3" fill="${accent}" fill-opacity="0.25" stroke="${accent}" stroke-width="1.4"/>
    `,
    Education: `
      <rect x="18" y="18" width="84" height="52" rx="8" fill="#132247" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.5"/>
      <path d="M28 32H78M28 42H68M28 52H56" stroke="#FAF6EE" stroke-opacity="0.85" stroke-width="2" stroke-linecap="round"/>
      <rect x="114" y="22" width="48" height="44" rx="8" fill="#162952" stroke="${gold}" stroke-opacity="0.45" stroke-width="1.4"/>
      <path d="M138 30L154 37L138 44L122 37L138 30Z" fill="${gold}" fill-opacity="0.25" stroke="${gold}" stroke-width="1.6"/>
      <path d="M128 41V50C128 53 133 55 138 55C143 55 148 53 148 50V41" stroke="${accent}" stroke-width="1.6" stroke-linecap="round"/>
    `
  };
  const motif = motifByDomain[domainKey] || motifByDomain.Banking;
  return `<svg viewBox="0 0 180 88" width="180" height="88" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-hidden="true">
    <rect width="180" height="88" rx="14" fill="#0B132B"/>
    <circle cx="152" cy="18" r="36" fill="${accent}" fill-opacity="0.1"/>
    <circle cx="32" cy="72" r="28" fill="${gold}" fill-opacity="0.08"/>
    ${motif}
  </svg>`;
}

const DOMAIN_MANAGER_PERSONAS = {
  'Banking': {
    name: 'Arun',
    role: 'Bank Manager',
    badge: '🏦',
    sceneTitle: 'Retail & Commercial Banking Operations',
    svg: buildManagerPortraitSvg('#2DD4BF', '#1E3A8A', '#0F172A', '₹'),
    sceneSvg: buildDomainSceneSvg('Banking', '#2DD4BF', '#D4AF37')
  },
  'Healthcare': {
    name: 'Dr. Meera',
    role: 'Hospital Coordinator',
    badge: '🏥',
    sceneTitle: 'Clinical Operations & Patient Records Desk',
    svg: buildManagerPortraitSvg('#34D399', '#065F46', '#1E293B', '+'),
    sceneSvg: buildDomainSceneSvg('Healthcare', '#34D399', '#D4AF37')
  },
  'Insurance': {
    name: 'Vikram',
    role: 'Insurance Service Manager',
    badge: '🛡️',
    sceneTitle: 'Policy Underwriting & Claims Intelligence',
    svg: buildManagerPortraitSvg('#2DD4BF', '#1E3A8A', '#0F172A', '✓'),
    sceneSvg: buildDomainSceneSvg('Insurance', '#2DD4BF', '#D4AF37')
  },
  'Retail': {
    name: 'Divya',
    role: 'Store Manager',
    badge: '🛒',
    sceneTitle: 'Store Merchandising & Order Fulfillment',
    svg: buildManagerPortraitSvg('#FBBF24', '#78350F', '#1E293B', '★'),
    sceneSvg: buildDomainSceneSvg('Retail', '#2DD4BF', '#F59E0B')
  },
  'Capital Markets': {
    name: 'Rohan',
    role: 'Investment Service Manager',
    badge: '📈',
    sceneTitle: 'Institutional Portfolio & Trade Desk',
    svg: buildManagerPortraitSvg('#2DD4BF', '#134E4A', '#0F172A', '↗'),
    sceneSvg: buildDomainSceneSvg('Capital Markets', '#2DD4BF', '#D4AF37')
  },
  'Semiconductor': {
    name: 'Karthik',
    role: 'Production Manager',
    badge: '🔬',
    sceneTitle: 'Wafer Fabrication & Yield Quality Lab',
    svg: buildManagerPortraitSvg('#22D3EE', '#164E63', '#0F172A', '⚙'),
    sceneSvg: buildDomainSceneSvg('Semiconductor', '#22D3EE', '#D4AF37')
  },
  'Education': {
    name: 'Priya',
    role: 'College Administrator',
    badge: '🎓',
    sceneTitle: 'Academic Registry & Enrollment Office',
    svg: buildManagerPortraitSvg('#2DD4BF', '#1E3A8A', '#1E293B', 'A'),
    sceneSvg: buildDomainSceneSvg('Education', '#2DD4BF', '#D4AF37')
  }
};

function getDomainManagerPersona(domain) {
  return DOMAIN_MANAGER_PERSONAS[domain] || DOMAIN_MANAGER_PERSONAS['Banking'];
}

function isUsableConversationName(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Never display a full email address as the learner's conversation name
  if (trimmed.includes('@')) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'you' ||
    lower === 'user' ||
    lower === 'u' ||
    lower === 'guest' ||
    lower === 'guest learner' ||
    lower === 'learner'
  ) {
    return false;
  }
  return true;
}

function getConversationLearnerName() {
  const activeUser = typeof user !== 'undefined' ? user : null;
  if (activeUser) {
    if (typeof currentUsername === 'string' && isUsableConversationName(currentUsername)) {
      return currentUsername.trim();
    }
    if (typeof getUserInfo === 'function') {
      const info = getUserInfo();
      if (info && isUsableConversationName(info.name)) {
        return info.name.trim();
      }
    }
    const meta = activeUser.user_metadata || {};
    const metaName = meta.full_name || meta.name;
    if (isUsableConversationName(metaName)) {
      return String(metaName).trim();
    }
    if (typeof activeUser.email === 'string' && activeUser.email.includes('@')) {
      const prefix = activeUser.email.split('@')[0].trim();
      if (isUsableConversationName(prefix)) {
        return prefix;
      }
    }
  }
  return 'Learner';
}

function refreshConversationLearnerIdentity() {
  const el = $('conversationLearnerName');
  if (el) {
    el.textContent = getConversationLearnerName();
  }
}

function getScenarioConversationDialogue(scenario, effectiveScenario = null, selectedVariant = null) {
  if (!scenario && !effectiveScenario) {
    return { hasDialogue: false, learnerQuestion: '', managerReply: '' };
  }
  const domain = String(scenario?.domain || effectiveScenario?.domain || 'Banking').trim();

  const rawLq = scenario?.learner_question ?? effectiveScenario?.learner_question;
  const rawMr = scenario?.manager_reply ?? effectiveScenario?.manager_reply;

  if (typeof rawLq === 'string' && typeof rawMr === 'string' && (rawLq.trim() === '' || rawMr.trim() === '') && rawLq.trim() !== rawMr.trim()) {
    return { hasDialogue: false, learnerQuestion: '', managerReply: '' };
  }

  let learnerQuestion = typeof rawLq === 'string' ? rawLq.trim() : '';
  let managerReply = typeof rawMr === 'string' ? rawMr.trim() : '';

  if (selectedVariant && typeof selectedVariant === 'object') {
    const vLq = typeof selectedVariant.learner_question === 'string' ? selectedVariant.learner_question.trim() : '';
    const vMr = typeof selectedVariant.manager_reply === 'string' ? selectedVariant.manager_reply.trim() : '';
    if (vLq && vMr) {
      learnerQuestion = vLq;
      managerReply = vMr;
    } else if (selectedVariant.question && selectedVariant.question !== (scenario?.question || effectiveScenario?.question)) {
      return { hasDialogue: false, learnerQuestion: '', managerReply: '' };
    }
  }

  if (!learnerQuestion || !managerReply) {
    if (domain === 'Banking') {
      learnerQuestion = "Do you need each Active account's full details, or just the number of Active accounts?";
      managerReply = "The full recorded details of each Active account, please.";
    } else if (domain === 'Healthcare') {
      learnerQuestion = "Do you need individual appointment records, or an aggregated summary by patient?";
      managerReply = "Please display the individual appointment records with all specified fields.";
    } else if (domain === 'Insurance') {
      learnerQuestion = "Should I include all claim statuses, or filter strictly for completed claims?";
      managerReply = "Filter strictly for the status values specified in the review request.";
    } else {
      learnerQuestion = "Do you require individual transaction rows, or an overall total count?";
      managerReply = "Please return the detailed recorded rows matching the business criteria.";
    }
  }

  return { hasDialogue: true, learnerQuestion, managerReply };
}

function renderScenario() {
  if (!current) return;
  const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
  let entryNeedsSave = false;

  if (!state.entries[current.id]) {
    state.entries[current.id] = {
      thinking: { response: '' },
      sql: '',
      status: 'in_progress',
      attempts: 0,
      completed: false,
      skill: effective.skill,
      updatedAt: nextTimestamp(state)
    };
    entryNeedsSave = true;
  } else if (!state.entries[current.id].status || state.entries[current.id].status === 'not_started') {
    state.entries[current.id].status = 'in_progress';
    state.entries[current.id].updatedAt = nextTimestamp(state);
    entryNeedsSave = true;
  }

  const e = entry();
  // No variants, so we just use the scenario directly
  if (!e.skill && effective.skill) {
    e.skill = effective.skill;
  }

  if (entryNeedsSave) {
    persist(true, true);
  }

  $('home').classList.remove('active');$('progressScreen').classList.remove('active');$('practice').classList.add('active');
  if ($('navHome')) { $('navHome').classList.remove('active'); $('navProgress').classList.remove('active'); $('navPractice').classList.add('active'); }
  $('meta').textContent=effective.domain+' - '+effective.level;
  $('title').textContent = `${effective.domain} ${effective.level} Question ${effective.questionNo}`;
  $('scenarioId').textContent = `(${current.id})`;

  const persona = getDomainManagerPersona(effective.domain || current.domain);
  const domainBadgeEl = $('missionDomainBadge');
  if (domainBadgeEl) domainBadgeEl.textContent = effective.domain || current.domain || 'Banking';
  const levelBadgeEl = $('missionLevelBadge');
  if (levelBadgeEl) levelBadgeEl.textContent = effective.level || current.level || 'Beginner';
  const sceneLabelEl = $('missionSceneLabel');
  if (sceneLabelEl) sceneLabelEl.textContent = persona.sceneTitle || `${effective.domain} Mission`;
  const sceneArtworkEl = $('missionSceneArtwork');
  if (sceneArtworkEl) sceneArtworkEl.innerHTML = persona.sceneSvg || '';

  const managerNameEl = $('conversationManagerName');
  if (managerNameEl) managerNameEl.textContent = persona.name;
  const managerRoleEl = $('conversationManagerRole');
  if (managerRoleEl) managerRoleEl.textContent = persona.role;
  const reqSpeakerEl = $('conversationRequestSpeaker');
  if (reqSpeakerEl) reqSpeakerEl.textContent = persona.name;
  const replySpeakerEl = $('conversationReplySpeaker');
  if (replySpeakerEl) replySpeakerEl.textContent = persona.name;
  const avatarEl = $('conversationManagerAvatar');
  if (avatarEl) {
    avatarEl.innerHTML = persona.svg || persona.badge;
  }

  refreshConversationLearnerIdentity();

  const presentation = getPracticeQuestionPresentation(
    { question: current.question ?? effective.question }, current.selectedVariant ?? null
  );
  const qText = presentation.business;
  $('thinkingInstruction').textContent = presentation.instruction;
  $('thinkingInstructionCard').hidden = !presentation.instruction;
  const qEl = $('question');
  if (qEl) {
    if (!qText || typeof qText !== 'string' || !qText.trim()) {
      qEl.innerHTML = '<span style="color:#dc2626; font-weight:700;">Content Error: Business scenario question is missing.</span>';
    } else {
      qEl.textContent = qText;
    }
  }

  const dialogue = getScenarioConversationDialogue(current, effective, current.selectedVariant ?? null);
  const learnerTurnEl = $('learnerClarificationTurn');
  const managerReplyTurnEl = $('managerReplyTurn');
  const learnerQuestionEl = $('learnerQuestion');
  const managerReplyEl = $('managerReply');

  if (dialogue.hasDialogue) {
    if (learnerQuestionEl) learnerQuestionEl.textContent = dialogue.learnerQuestion;
    if (managerReplyEl) managerReplyEl.textContent = dialogue.managerReply;
    if (learnerTurnEl) learnerTurnEl.hidden = false;
    if (managerReplyTurnEl) managerReplyTurnEl.hidden = false;
  } else {
    if (learnerQuestionEl) learnerQuestionEl.textContent = '';
    if (managerReplyEl) managerReplyEl.textContent = '';
    if (learnerTurnEl) learnerTurnEl.hidden = true;
    if (managerReplyTurnEl) managerReplyTurnEl.hidden = true;
  }

  const pool=scenarios.filter(s=>s.domain===effective.domain&&s.level===effective.level);
  $('qno').textContent='Exercise '+effective.questionNo+' / '+pool.length;
  const doneInPool = typeof isCompleted === 'function'
    ? pool.filter(s => isCompleted(s, state.entries[s.id])).length
    : 0;
  const totalInPool = pool.length || 20;
  const completedLabelEl = $('practiceCompletedLabel');
  if (completedLabelEl) completedLabelEl.textContent = `${doneInPool} of ${totalInPool} completed`;
  const completedFillEl = $('practiceCompletedFill');
  if (completedFillEl && completedFillEl.style) {
    completedFillEl.style.width = `${Math.min(100, Math.round((doneInPool / totalInPool) * 100))}%`;
  }
  $('tags').textContent = (effective.skill ? `${effective.skill} • ` : '') + 'Think → Write → Validate';
  const domainAsset = (typeof data !== 'undefined' && data && data.assets && data.assets[effective.domain])
    ? data.assets[effective.domain]
    : undefined;
  renderSchemaCards(effective.schemaText, { domain: effective.domain, asset: domainAsset });
  currentSampleTable = null;
  setSchemaTab('schema');
  if (typeof activeEvaluateRequestToken === 'number') {
    activeEvaluateRequestToken += 1;
  }
  const evalBtn = $('evaluate');
  if (evalBtn) {
    evalBtn.disabled = false;
    if (typeof evalBtn.removeAttribute === 'function') {
      evalBtn.removeAttribute('aria-busy');
    }
  }
  $('thinking').value=thinkingText(e.thinking);
  if (typeof closeEmptyThinkingModal === 'function') closeEmptyThinkingModal({ restoreFocus: false });
  if ($('fiddleCopyConfirmation')) $('fiddleCopyConfirmation').textContent = '';
  const hasSavedAssessment = Boolean(
    e &&
    ((e.assessment && typeof e.assessment.score === 'number') ||
      typeof e.score === 'number' ||
      typeof e.thinkingScore === 'number')
  );
  let restoredAssessment = null;
  if (hasSavedAssessment) {
    const savedText = thinkingText(e.thinking);
    const isSavedV7 = Boolean(
      e.assessment && (e.assessment.version === 7 || e.assessment.engine === 'thinking_3.0')
    );
    if (isSavedV7) {
      restoredAssessment = {
        ...e.assessment,
        message:
          e.feedback ||
          e.assessment.message ||
          (Array.isArray(e.assessment.feedback) ? e.assessment.feedback.join(' ') : '')
      };
    } else if (savedText && savedText.trim().length > 0) {
      restoredAssessment = evaluateThinking(effective, e.thinking || {});
    } else if (e.assessment && typeof e.assessment.score === 'number') {
      restoredAssessment = {
        ...e.assessment,
        message: e.feedback || e.assessment.message || ''
      };
    } else {
      const savedScore = typeof e.score === 'number' ? e.score : e.thinkingScore;
      restoredAssessment = {
        score: savedScore,
        ready: Boolean(e.completed || savedScore >= 7),
        message: e.feedback || ''
      };
    }
  }
  syncScenarioVideoState(current.id);
  renderAssessment(restoredAssessment);
  updateProgress();updateGates();
}

const SUPABASE_PROJECT_URL = 'https://qklnaqfspvmnlequqagf.supabase.co';
const VIDEO_STORAGE_BUCKET = 'crack-sql-videos';

const scenarioVideos = {
  BAN_BEG_001: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_001.mp4`,
  BAN_BEG_002: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_002.mp4`,
  BAN_BEG_003: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_003.mp4`,
  BAN_BEG_004: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_004.mp4`,
  BAN_BEG_005: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_005.mp4`,
  BAN_BEG_006: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_006.mp4`,
  BAN_BEG_007: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_007.mp4`,
  BAN_BEG_008: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_008.mp4`,
  BAN_BEG_009: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_009.mp4`,
  BAN_BEG_010: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_010.mp4`,
  BAN_BEG_011: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_011.mp4`,
  BAN_BEG_012: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_012.mp4`,
  BAN_BEG_013: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_013.mp4`,
  BAN_BEG_014: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_014.mp4`,
  BAN_BEG_015: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_015.mp4`,
  BAN_BEG_016: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_016.mp4`,
  BAN_BEG_017: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_017.mp4`,
  BAN_BEG_018: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_018.mp4`,
  BAN_BEG_019: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_019.mp4`,
  BAN_BEG_020: `${SUPABASE_PROJECT_URL}/storage/v1/object/public/${VIDEO_STORAGE_BUCKET}/BAN_BEG_020.mp4`
};

let activeScenarioVideoId = null;
let videoListenersAttached = false;
let activeVideoSessionToken = 0;

function getScenarioVideoUrl(scenarioId) {
  if (!scenarioId || typeof scenarioId !== 'string') return null;
  const trimmed = scenarioId.replace(/[()]/g, '').trim();
  const customMap = (typeof window !== 'undefined' && window.scenarioVideos && typeof window.scenarioVideos === 'object')
    ? window.scenarioVideos
    : scenarioVideos;
  const url = customMap[trimmed] ?? scenarioVideos[trimmed];
  return (typeof url === 'string' && url.trim().length > 0) ? url.trim() : null;
}

function updateVideoPlayPauseIcon(isPlaying) {
  const iconEl = $('videoPlayPauseIcon');
  if (!iconEl) return;
  iconEl.innerHTML = isPlaying
    ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'
    : '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
}

function updateVideoScrubUi(currentTime, duration) {
  const sliderEl = $('videoScrubSlider');
  if (!sliderEl) return;
  const pct = Number.isFinite(duration) && duration > 0
    ? Math.max(0, Math.min(100, (currentTime / duration) * 100))
    : 0;
  sliderEl.value = pct.toFixed(1);
  if (sliderEl.style && typeof sliderEl.style.setProperty === 'function') {
    sliderEl.style.setProperty('--scrub-pct', `${pct.toFixed(1)}%`);
  }
}

function syncVideoSpeedButtonUi(rate) {
  const speedBtn = $('videoSpeedBtn');
  if (!speedBtn || typeof speedBtn.querySelectorAll !== 'function') return;
  const normalized = Number(rate) === 1.5 ? 1.5 : 1;
  speedBtn.querySelectorAll('.speed-opt').forEach(opt => {
    const optRate = Number(opt.getAttribute('data-rate'));
    if (opt.classList && typeof opt.classList.toggle === 'function') {
      opt.classList.toggle('active', optRate === normalized);
    }
  });
}

function toggleScenarioVideoPlayPause() {
  const videoEl = $('scenarioChallengeVideo');
  if (!videoEl) return false;
  const src = (typeof videoEl.getAttribute === 'function' ? videoEl.getAttribute('src') : videoEl.src) || '';
  if (!src) {
    return playScenarioVideo();
  }
  if (videoEl.paused || videoEl.ended) {
    if (typeof videoEl.play === 'function') {
      const p = videoEl.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } else if (typeof videoEl.pause === 'function') {
    videoEl.pause();
  }
  return true;
}

function toggleScenarioVideoSpeed() {
  const videoEl = $('scenarioChallengeVideo');
  if (!videoEl) return 1;
  const nextRate = Number(videoEl.playbackRate) === 1.5 ? 1 : 1.5;
  videoEl.playbackRate = nextRate;
  syncVideoSpeedButtonUi(nextRate);
  return nextRate;
}

function cleanupScenarioVideo() {
  activeVideoSessionToken++;
  const videoEl = $('scenarioChallengeVideo');
  const placeholderEl = $('visualChallengePlaceholder');
  const errorEl = $('visualChallengeError');
  const controlsBarEl = $('visualChallengeControlsBar');
  const customControlsEl = $('videoCustomControls');
  if (videoEl) {
    try {
      if (typeof videoEl.pause === 'function') videoEl.pause();
    } catch (_) {}
    try {
      videoEl.currentTime = 0;
      videoEl.playbackRate = 1;
    } catch (_) {}
    if (typeof videoEl.removeAttribute === 'function') {
      videoEl.removeAttribute('src');
    } else {
      videoEl.src = '';
    }
    try {
      if (typeof videoEl.load === 'function') videoEl.load();
    } catch (_) {}
    videoEl.hidden = true;
  }
  if (placeholderEl) placeholderEl.hidden = false;
  if (errorEl) errorEl.hidden = true;
  if (controlsBarEl) controlsBarEl.hidden = true;
  if (customControlsEl) customControlsEl.hidden = true;
  updateVideoScrubUi(0, 0);
  updateVideoPlayPauseIcon(false);
  syncVideoSpeedButtonUi(1);
}

function attachScenarioVideoListeners(videoEl) {
  if (!videoEl || videoListenersAttached || typeof videoEl.addEventListener !== 'function') return;
  videoListenersAttached = true;

  const sliderEl = $('videoScrubSlider');
  if (sliderEl && typeof sliderEl.addEventListener === 'function') {
    sliderEl.addEventListener('input', () => {
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        try {
          videoEl.currentTime = (Number(sliderEl.value) / 100) * videoEl.duration;
        } catch (_) {}
      }
      if (sliderEl.style && typeof sliderEl.style.setProperty === 'function') {
        sliderEl.style.setProperty('--scrub-pct', `${Number(sliderEl.value).toFixed(1)}%`);
      }
    });
  }

  videoEl.addEventListener('click', () => {
    toggleScenarioVideoPlayPause();
  });

  videoEl.addEventListener('timeupdate', () => {
    updateVideoScrubUi(videoEl.currentTime || 0, videoEl.duration || 0);
  });

  videoEl.addEventListener('loadedmetadata', () => {
    updateVideoScrubUi(videoEl.currentTime || 0, videoEl.duration || 0);
  });

  videoEl.addEventListener('error', () => {
    const src = (typeof videoEl.getAttribute === 'function' ? videoEl.getAttribute('src') : videoEl.src) || '';
    if (!src) return;
    const errorEl = $('visualChallengeError');
    const placeholderEl = $('visualChallengePlaceholder');
    const statusTextEl = $('visualChallengeStatusText');
    const controlsBarEl = $('visualChallengeControlsBar');
    const customControlsEl = $('videoCustomControls');
    videoEl.hidden = true;
    if (placeholderEl) placeholderEl.hidden = true;
    if (errorEl) errorEl.hidden = false;
    if (controlsBarEl) controlsBarEl.hidden = false;
    if (customControlsEl) customControlsEl.hidden = true;
    if (statusTextEl) statusTextEl.textContent = 'Visual challenge preview ready • Use Replay to retry';
  });

  videoEl.addEventListener('ended', () => {
    const src = (typeof videoEl.getAttribute === 'function' ? videoEl.getAttribute('src') : videoEl.src) || '';
    if (!src) return;
    const statusTextEl = $('visualChallengeStatusText');
    const controlsBarEl = $('visualChallengeControlsBar');
    updateVideoPlayPauseIcon(false);
    updateVideoScrubUi(videoEl.duration || 100, videoEl.duration || 100);
    if (controlsBarEl) controlsBarEl.hidden = false;
    if (statusTextEl) statusTextEl.textContent = 'Video finished • Click Replay to watch again';
  });

  videoEl.addEventListener('pause', () => {
    const src = (typeof videoEl.getAttribute === 'function' ? videoEl.getAttribute('src') : videoEl.src) || '';
    if (!src) return;
    updateVideoPlayPauseIcon(false);
    if (!videoEl.ended) {
      const statusTextEl = $('visualChallengeStatusText');
      if (statusTextEl) statusTextEl.textContent = 'Paused • Click Play to resume';
    }
  });

  videoEl.addEventListener('play', () => {
    const src = (typeof videoEl.getAttribute === 'function' ? videoEl.getAttribute('src') : videoEl.src) || '';
    if (!src) return;
    const errorEl = $('visualChallengeError');
    const placeholderEl = $('visualChallengePlaceholder');
    const statusTextEl = $('visualChallengeStatusText');
    const controlsBarEl = $('visualChallengeControlsBar');
    const customControlsEl = $('videoCustomControls');
    if (errorEl) errorEl.hidden = true;
    if (placeholderEl) placeholderEl.hidden = true;
    videoEl.hidden = false;
    if (controlsBarEl) controlsBarEl.hidden = false;
    if (customControlsEl) customControlsEl.hidden = false;
    updateVideoPlayPauseIcon(true);
    if (statusTextEl) statusTextEl.textContent = 'Playing animated business challenge';
  });
}

function syncScenarioVideoState(scenarioId) {
  cleanupScenarioVideo();
  const normalizedId = scenarioId ? String(scenarioId).replace(/[()]/g, '').trim() : '';
  activeScenarioVideoId = normalizedId || null;

  const videoUrl = getScenarioVideoUrl(normalizedId);
  const hasVideo = Boolean(videoUrl);

  const splitGridEl = $('businessScenarioSplitGrid');
  const visualColEl = $('visualChallengeColumn');
  const badgeEl = $('visualChallengeScenarioBadge');
  const videoEl = $('scenarioChallengeVideo');

  if (badgeEl && normalizedId) {
    badgeEl.textContent = normalizedId;
  }
  if (splitGridEl) {
    if (typeof splitGridEl.setAttribute === 'function') {
      splitGridEl.setAttribute('data-has-video', hasVideo ? 'true' : 'false');
    }
    if (splitGridEl.classList && typeof splitGridEl.classList.toggle === 'function') {
      splitGridEl.classList.toggle('has-video', hasVideo);
    }
  }
  if (visualColEl) {
    visualColEl.hidden = !hasVideo;
  }
  if (videoEl) {
    attachScenarioVideoListeners(videoEl);
  }
}

function playScenarioVideo() {
  const scenarioId = activeScenarioVideoId || (current && current.id) || '';
  const videoUrl = getScenarioVideoUrl(scenarioId);
  if (!videoUrl) return false;

  const videoEl = $('scenarioChallengeVideo');
  const placeholderEl = $('visualChallengePlaceholder');
  const errorEl = $('visualChallengeError');
  const controlsBarEl = $('visualChallengeControlsBar');
  const customControlsEl = $('videoCustomControls');
  const statusTextEl = $('visualChallengeStatusText');

  if (!videoEl) return false;
  attachScenarioVideoListeners(videoEl);

  const sessionToken = ++activeVideoSessionToken;

  if (placeholderEl) placeholderEl.hidden = true;
  if (errorEl) errorEl.hidden = true;
  videoEl.hidden = false;
  if (controlsBarEl) controlsBarEl.hidden = false;
  if (customControlsEl) customControlsEl.hidden = false;
  updateVideoPlayPauseIcon(true);
  if (statusTextEl) statusTextEl.textContent = 'Playing animated business challenge';

  const currentSrc = (typeof videoEl.getAttribute === 'function' ? videoEl.getAttribute('src') : videoEl.src) || '';
  if (currentSrc !== videoUrl) {
    if (typeof videoEl.setAttribute === 'function') {
      videoEl.setAttribute('src', videoUrl);
    }
    videoEl.src = videoUrl;
    try {
      videoEl.currentTime = 0;
    } catch (_) {}
  }

  try {
    if (typeof videoEl.play === 'function') {
      const playPromise = videoEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err) => {
          if (sessionToken !== activeVideoSessionToken) return;
          if (err && err.name === 'AbortError') return;
          videoEl.hidden = true;
          if (placeholderEl) placeholderEl.hidden = true;
          if (errorEl) errorEl.hidden = false;
          if (statusTextEl) statusTextEl.textContent = 'Visual challenge preview ready • Use Replay to retry';
        });
      }
    }
  } catch (_) {
    if (sessionToken === activeVideoSessionToken) {
      videoEl.hidden = true;
      if (placeholderEl) placeholderEl.hidden = true;
      if (errorEl) errorEl.hidden = false;
    }
  }
  return true;
}

function replayScenarioVideo() {
  const videoEl = $('scenarioChallengeVideo');
  if (videoEl) {
    try {
      videoEl.currentTime = 0;
    } catch (_) {}
  }
  return playScenarioVideo();
}

let authoritativeCompletedCount = 0;

function updatePracticeHeaderProgress(domain, level) {
  const labelEl = $('practiceCompletedLabel');
  const fillEl = $('practiceCompletedFill');
  if (!labelEl && !fillEl) return;
  const targetDomain = domain || (current && current.domain) || '';
  const targetLevel = level || (current && current.level) || '';
  const pool = Array.isArray(scenarios) && targetDomain && targetLevel
    ? scenarios.filter(s => s && s.domain === targetDomain && s.level === targetLevel)
    : [];
  const total = pool.length || 20;
  const doneCount = pool.filter(s => isCompleted(s, state.entries[s.id])).length;
  const pct = Math.min(100, Math.round((doneCount / total) * 100));
  if (labelEl) labelEl.textContent = `${doneCount} of ${total} completed`;
  if (fillEl && fillEl.style) fillEl.style.width = `${pct}%`;
}

function getGuestLifetimeCompletedCount() {
  try {
    const raw = storage.getItem('cracksql_guest_lifetime_completions');
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.length : 0;
  } catch {
    return 0;
  }
}

function recordGuestCompletedScenario(scenarioId) {
  if (isSandboxSessionActive()) return;
  try {
    const raw = storage.getItem('cracksql_guest_lifetime_completions');
    const set = new Set(raw ? JSON.parse(raw) : []);
    set.add(scenarioId);
    storage.setItem('cracksql_guest_lifetime_completions', JSON.stringify(Array.from(set)));
  } catch {}
}

function getCompletedCount() {
  const localCount = (scenarios && scenarios.length && state && state.entries)
    ? scenarios.filter(s => isCompleted(s, state.entries[s.id])).length
    : 0;
  if (isSandboxSessionActive()) {
    return localCount;
  }
  if (!user) {
    return Math.max(localCount, getGuestLifetimeCompletedCount());
  }
  return Math.max(authoritativeCompletedCount, localCount);
}

function showAccessCheckError(msg) {
  let errBanner = $('accessErrorBanner');
  if (!errBanner) {
    errBanner = document.createElement('div');
    errBanner.id = 'accessErrorBanner';
    errBanner.className = 'access-error-banner';
    errBanner.style.cssText = 'background:#fef2f2; border:1px solid #fecaca; color:#991b1b; padding:10px 14px; border-radius:8px; margin:10px auto; max-width:960px; display:flex; align-items:center; justify-content:space-between; font-size:13.5px; z-index:100;';
    const main = $('appMain');
    if (main) main.insertBefore(errBanner, main.firstChild);
  }
  errBanner.style.display = 'flex';
  errBanner.innerHTML = `
    <span>⚠️ ${escapeHtml(msg || 'Unable to verify account access status. Access features may be limited.')}</span>
    <button class="action secondary sm" onclick="window.retryUserAccessCheck ? window.retryUserAccessCheck() : window.location.reload()" style="margin-left:12px; padding:4px 10px; font-size:12px; white-space:nowrap; cursor:pointer;">
      🔄 Retry
    </button>
  `;
}

function hideAccessError() {
  const errBanner = $('accessErrorBanner');
  if (errBanner) errBanner.style.display = 'none';
}

async function retryUserAccessCheck() {
  hideAccessError();
  if (user && client) {
    await checkAdminStatus();
    await checkUserAccessStatus(user.id);
    renderScenarioCatalog();
    if (current) renderScenario();
    void initContest(client, user, getCompletedCount(), isCurrentUserAdmin);
  }
}

async function checkUserAccessStatus(userId) {
  const uid = userId || user?.id;
  if (!uid || !client) return { profile: null, error: null };

  try {
    const activeUser = (user && user.id === uid) ? user : (await client.auth.getUser())?.data?.user;
    const userEmail = activeUser?.email || '';

    async function fetchProfile() {
      try {
        const { data, error } = await client
          .from('profiles')
          .select('id, email, username, mobile_number, whatsapp_consent, whatsapp_consent_at, is_admin, paid_unlocked')
          .eq('id', uid)
          .maybeSingle();

        if (!error && data) return { profile: data, error: null };
        if (!error && !data) return { profile: null, error: null };
        console.warn('[Access] Profiles select notice:', error?.message || error);
        return { profile: null, error };
      } catch (ex) {
        console.warn('[Access] Profiles select exception:', ex);
        return { profile: null, error: ex };
      }
    }

    let { profile, error: profErr } = await fetchProfile();

    if (!profile && !profErr) {
      console.log('[Access] No profile row found for user; creating profile row for', uid);
      try {
        const { data: newProf, error: insErr } = await client
          .from('profiles')
          .upsert({
            id: uid,
            email: userEmail,
            last_active: new Date().toISOString()
          }, { onConflict: 'id', ignoreDuplicates: true })
          .select('*')
          .maybeSingle();

        if (insErr) {
          console.warn('[Access] Insert profile error:', insErr.message || insErr);
          profErr = insErr;
        } else if (newProf) {
          profile = newProf;
        }
      } catch (insEx) {
        console.warn('[Access] Insert profile exception:', insEx);
        profErr = insEx;
      }

      if (!profile && !profErr) {
        const recheck = await fetchProfile();
        profile = recheck.profile;
        profErr = recheck.error;
      }
    }

    if (user && user.id !== uid) {
      return { profile: null, error: null };
    }

    if (profile) {
      hideAccessError();
      const dbUsername = (profile.username || '').trim();
      if (dbUsername) {
        currentUsername = dbUsername;
        try { localStorage.setItem(`cracksql_username_${uid}`, dbUsername); } catch (e) {}
        renderProfileAvatar();
        renderAuth();
        refreshConversationLearnerIdentity();
      } else if (!currentUsername) {
        const cached = localStorage.getItem(`cracksql_username_${uid}`);
        if (cached) {
          currentUsername = cached.trim();
          renderProfileAvatar();
          renderAuth();
          refreshConversationLearnerIdentity();
        }
      }

      if (profile.mobile_number) {
        currentMobileNumber = (profile.mobile_number || '').trim();
      }
      currentWhatsappConsent = profile.whatsapp_consent === true;

      if (profile.is_admin === true) {
        isCurrentUserAdmin = true;
        updateAdminPortalVisibility();
      }
    } else if (isCurrentUserAdmin) {
      hideAccessError();
    } else if (profErr) {
      console.warn('[Access] Could not verify account profile:', profErr.message || profErr);
      showAccessCheckError('Could not verify account profile. Click Retry to check again.');
      return { profile: null, error: profErr };
    }

    if (profile && profile.paid_unlocked === true) {
      isPaidUnlocked = true;
      userPendingPayment = null;
    } else {
      isPaidUnlocked = false;
    }

    return { profile, error: profErr };
  } catch (err) {
    console.warn('[Access] checkUserAccessStatus exception:', err);
    showAccessCheckError('Could not verify account profile. Click Retry to check again.');
    return { profile: null, error: err };
  }
}


let paymentPollingTimer = null;

function startPaymentPolling() {
  if (paymentPollingTimer) clearInterval(paymentPollingTimer);
  paymentPollingTimer = setInterval(async () => {
    if (!user || isPaidUnlocked || isCurrentUserAdmin) {
      stopPaymentPolling();
      return;
    }
    if (userPendingPayment && userPendingPayment.status === 'pending') {
      await checkPaymentStatusSilently(false);
    }
  }, 10000);
}

function stopPaymentPolling() {
  if (paymentPollingTimer) {
    clearInterval(paymentPollingTimer);
    paymentPollingTimer = null;
  }
}

async function checkPaymentStatusSilently(isUserAction = false) {
  if (!client || !user) return;
  const btn = $('submitPaymentBtn');
  if (isUserAction && btn) {
    btn.disabled = true;
    btn.textContent = 'Checking status…';
  }

  try {
    // 1. Authoritative check on public.profiles.paid_unlocked
    const { data: prof, error: profErr } = await client
      .from('profiles')
      .select('paid_unlocked')
      .eq('id', user.id)
      .maybeSingle();

    if (!profErr && prof && prof.paid_unlocked === true) {
      isPaidUnlocked = true;
      userPendingPayment = null;
      stopPaymentPolling();
      closePaywallModal();
      updateGates();
      updateProgress();
      if (current) renderScenario();
      renderScenarioCatalog();
      updateAdminPortalVisibility();
      renderAuth();
      return;
    }

    // 2. Check latest payment in payments table for pending status notice only
    const { data: payments } = await client
      .from('payments')
      .select('*')
      .eq('user_id', user.id)
      .order('submitted_at', { ascending: false })
      .limit(1);

    if (payments && payments.length > 0) {
      const latest = payments[0];
      const s = String(latest.status || '').toUpperCase();
      if (s === 'PENDING') {
        userPendingPayment = latest;
      }
    }

    if (isUserAction) {
      openPaywallModal();
    }
  } catch (err) {
    console.warn('checkPaymentStatusSilently notice:', err);
    if (isUserAction) {
      const notice = $('paywallNotice');
      if (notice) {
        notice.style.display = 'block';
        notice.style.background = '#fee2e2';
        notice.style.border = '1px solid #fca5a5';
        notice.style.color = '#991b1b';
        notice.innerHTML = `<strong>Connection Error:</strong> Could not refresh payment status. Please retry.`;
      }
    }
  } finally {
    if (isUserAction && btn && (!userPendingPayment || userPendingPayment.status !== 'verified')) {
      btn.disabled = false;
      if (userPendingPayment?.status === 'pending') {
        btn.textContent = 'Refresh Payment Status 🔄';
      }
    }
  }
}

async function handleScenarioCompleted(scenarioId, thinkingResponse = '', score = 0, assessment = null) {
  if (!scenarioId || !ids.has(scenarioId)) {
    console.warn('Unrecognized or invalid scenario ID:', scenarioId);
    return;
  }

  // Authoritatively update state.entries[scenarioId] directly to avoid racing with current.id switching
  const targetEntry = state.entries[scenarioId] || {};
  const effectiveScore = typeof score === 'number' && score > 0
    ? score
    : (typeof targetEntry.score === 'number'
      ? targetEntry.score
      : (typeof targetEntry.thinkingScore === 'number'
        ? targetEntry.thinkingScore
        : (targetEntry.assessment?.score || 10)));
  const effectiveFeedback =
    assessment?.message ||
    (Array.isArray(assessment?.feedback) && assessment.feedback.length ? assessment.feedback.join(' ') : '') ||
    targetEntry.feedback ||
    targetEntry.assessment?.message ||
    '';
  const effectiveAssessment =
    assessment ||
    targetEntry.assessment ||
    targetEntry.evaluation || {
      version: 7,
      engine: 'thinking_3.0',
      score: effectiveScore,
      ready: effectiveScore >= 7,
      message: effectiveFeedback
    };

  state.entries[scenarioId] = {
    ...targetEntry,
    completed: true,
    status: 'completed',
    score: effectiveScore,
    thinkingScore: effectiveScore,
    feedback: effectiveFeedback,
    evaluation: effectiveAssessment,
    assessment: effectiveAssessment,
    assessmentVersion: effectiveAssessment?.version ? `thinking_v${effectiveAssessment.version}` : 'thinking_v7',
    thinking: {
      ...(targetEntry.thinking || {}),
      response: thinkingResponse || targetEntry.thinking?.response || ''
    },
    updatedAt: nextTimestamp(state)
  };
  persist(true, true);

  if (isSandboxSessionActive()) {
    const completedCount = getCompletedCount();
    if (completedCount >= 5) {
      openSandboxAuthModal();
    }
    updateProgress();
    renderScenarioCatalog();
    return;
  }

  if (user && client) {
    try {
      // 1. Authoritative recording via record_scenario_completion RPC
      const { data: recRes, error: rpcErr } = await client.rpc('record_scenario_completion', {
        p_scenario_id: scenarioId,
        p_thinking_response: thinkingResponse || 'Reasoning validated',
        p_score: effectiveScore >= 7 ? effectiveScore : 7
      });

      if (!rpcErr && recRes) {
        if (typeof recRes.completed_count === 'number') {
          authoritativeCompletedCount = recRes.completed_count;
        }
        if (typeof recRes.paid_unlocked === 'boolean') {
          isPaidUnlocked = recRes.paid_unlocked;
        }
        if (state.entries[scenarioId]) {
          Object.assign(state.entries[scenarioId], {
            syncPending: false,
            syncStatus: 'synced'
          });
        }
        persist(true, false);
        if ($('syncStatus')) $('syncStatus').textContent = 'Progress synced';

        const completedCount = getCompletedCount();
        void initContest(client, user, completedCount, isCurrentUserAdmin);

        if (completedCount >= 5 && !isPaidUnlocked && !isCurrentUserAdmin) {
          openPaywallModal();
        }
        updateProgress();
        renderScenarioCatalog();
        return;
      }

      if (rpcErr) {
        console.warn('record_scenario_completion RPC notice:', rpcErr.message || rpcErr);
        if (String(rpcErr.message || '').includes('Free limit reached')) {
          if (state.entries[scenarioId]) {
            Object.assign(state.entries[scenarioId], {
              completed: false,
              status: 'attempted',
              syncPending: false,
              syncStatus: 'limit_reached'
            });
          }
          openPaywallModal();
          updateProgress();
          renderScenarioCatalog();
          return;
        }

        // Direct table fallback: insert into progress table
        try {
          const { error: insErr } = await client
            .from('progress')
            .insert({
              user_id: user.id,
              scenario_id: scenarioId,
              completed_at: new Date().toISOString()
            });
          if (insErr && String(insErr.message || '').includes('Free limit reached')) {
            if (state.entries[scenarioId]) {
              Object.assign(state.entries[scenarioId], {
                completed: false,
                status: 'attempted',
                syncPending: false,
                syncStatus: 'limit_reached'
              });
            }
            openPaywallModal();
            updateProgress();
            renderScenarioCatalog();
            return;
          }
        } catch (insEx) {
          console.warn('Direct progress insert fallback notice:', insEx);
        }

        if (state.entries[scenarioId]) {
          Object.assign(state.entries[scenarioId], {
            syncPending: false,
            syncStatus: 'synced'
          });
        }
        persist(true, true);
        if ($('syncStatus')) $('syncStatus').textContent = 'Progress synced';

        const completedCount = getCompletedCount();
        void initContest(client, user, completedCount, isCurrentUserAdmin);

        if (completedCount >= 5 && !isPaidUnlocked && !isCurrentUserAdmin) {
          openPaywallModal();
        }
        updateProgress();
        renderScenarioCatalog();
        return;
      }
    } catch (err) {
      console.warn('handleScenarioCompleted persistence notice:', err);
      try {
        await client
          .from('progress')
          .insert({
            user_id: user.id,
            scenario_id: scenarioId,
            completed_at: new Date().toISOString()
          });
      } catch (_) {}
      if (state.entries[scenarioId]) {
        Object.assign(state.entries[scenarioId], {
          syncPending: false,
          syncStatus: 'synced'
        });
      }
      persist(true, true);
      if ($('syncStatus')) {
        $('syncStatus').textContent = 'Progress synced';
      }
      updateProgress();
      renderScenarioCatalog();
    }
  } else {
    // Guest user: track lifetime completed scenarios so resets never grant extra free questions
    recordGuestCompletedScenario(scenarioId);
    const completedCount = getCompletedCount();
    if (completedCount >= 5 && !isPaidUnlocked && !isCurrentUserAdmin) {
      openPaywallModal();
    }
  }
}

function openPaywallModal() {
  if (isSandboxSessionActive()) {
    openSandboxAuthModal();
    return;
  }
  if (!user) {
    requestGoogleLogin({
      destination: 'paywall',
      domain: selectedDomain,
      level: selectedLevel
    });
    return;
  }
  if (isPaidUnlocked || isCurrentUserAdmin) {
    closePaywallModal();
    return;
  }

  const modal = $('paywallModal');
  if (!modal) return;
  modal.hidden = false;

  const notice = $('paywallNotice');
  const payBtn = $('paywallPayBtn');

  // State: Admin Exemption
  if (isCurrentUserAdmin) {
    if (notice) {
      notice.style.display = 'block';
      notice.style.background = '#e0f2fe';
      notice.style.color = '#0369a1';
      notice.innerHTML = '<strong>Admin access — payment exempt</strong><br><span style="font-size:0.85rem;">As an administrator, you have full access to all practice questions without payment.</span>';
    }
    if (payBtn) payBtn.style.display = 'none';
    return;
  }

  // State: Verified / Access Unlocked
  if (isPaidUnlocked) {
    if (notice) {
      notice.style.display = 'block';
      notice.style.background = '#dcfce7';
      notice.style.border = '1px solid #86efac';
      notice.style.color = '#15803d';
      notice.innerHTML = '<strong>✓ Access Unlocked!</strong> You have full lifetime access to all 420 challenges.';
    }
    if (payBtn) {
      payBtn.style.display = 'block';
      payBtn.disabled = false;
      payBtn.textContent = 'Continue Practice (Question 6+) →';
      payBtn.onclick = () => {
        closePaywallModal();
        if (current) renderScenario();
        renderScenarioCatalog();
      };
    }
    return;
  }

  // State: Initial Payment Required
  if (notice) notice.style.display = 'none';
  if (payBtn) {
    payBtn.style.display = 'inline-flex';
    payBtn.disabled = false;
    payBtn.innerHTML = '<span>Pay ₹49</span>';
    payBtn.onclick = payCourseUnlockWithRazorpay;
  }
}

function closePaywallModal() {
  const modal = $('paywallModal');
  if (modal) modal.hidden = true;
}

function loadRazorpaySdk() {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[src*="checkout.razorpay.com"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(window.Razorpay));
      existing.addEventListener('error', () => reject(new Error('Failed to load Razorpay SDK')));
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve(window.Razorpay);
    script.onerror = () => reject(new Error('Failed to load Razorpay SDK'));
    document.head.appendChild(script);
  });
}

async function payCourseUnlockWithRazorpay() {
  const notice = $('paywallNotice');
  const payBtn = $('paywallPayBtn');

  if (!user) {
    closePaywallModal();
    requestGoogleLogin({
      destination: 'paywall',
      domain: selectedDomain,
      level: selectedLevel
    });
    return;
  }

  if (payBtn) {
    payBtn.disabled = true;
    payBtn.textContent = 'Creating order…';
  }

  try {
    // 1. Call create-razorpay-order
    const { data, error } = await client.functions.invoke('create-razorpay-order', {
      body: { contest_id: 'course_unlock' }
    });

    if (error) {
      let safeMsg = error.message || 'Failed to create payment order.';
      let corrId = '';
      if (error.context) {
        try {
          const bodyJson = typeof error.context.json === 'function' ? await error.context.json() : JSON.parse(await error.context.text());
          if (bodyJson?.error) safeMsg = bodyJson.error;
          if (bodyJson?.correlation_id) corrId = bodyJson.correlation_id;
        } catch (_) {}
      }
      if (safeMsg && safeMsg.includes('non-2xx')) {
        safeMsg = 'Payment service unavailable. Please try again.';
      }
      throw new Error(safeMsg + (corrId ? ` (Ref: ${corrId})` : ''));
    }

    if (!data || !data.order_id || !data.key_id) {
      throw new Error(data?.error || data?.message || 'Invalid order response received.');
    }

    // 2. Load Razorpay Checkout SDK
    const RazorpaySDK = await loadRazorpaySdk();
    if (!RazorpaySDK) {
      throw new Error('Could not load Razorpay Checkout SDK.');
    }

    // 3. Open Razorpay Checkout
    const rzp = new RazorpaySDK({
      key: data.key_id,
      amount: data.amount || 4900,
      currency: data.currency || 'INR',
      name: 'Think and Crack SQL',
      description: 'Premium Unlock - Lifetime Access',
      order_id: data.order_id,
      prefill: {
        email: user.email || '',
        name: user.user_metadata?.name || user.user_metadata?.full_name || ''
      },
      theme: {
        color: '#2563eb'
      },
      handler: async function (response) {
        if (!response || !response.razorpay_payment_id || !response.razorpay_signature) {
          if (notice) {
            notice.style.display = 'block';
            notice.style.background = '#fee2e2';
            notice.style.border = '1px solid #fca5a5';
            notice.style.color = '#991b1b';
            notice.textContent = 'Payment response incomplete from Razorpay.';
          }
          return;
        }

        if (payBtn) {
          payBtn.disabled = true;
          payBtn.textContent = 'Verifying payment…';
        }

        try {
          // 4. Call verify-razorpay-payment
          const { data: verifyData, error: verifyErr } = await client.functions.invoke('verify-razorpay-payment', {
            body: {
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              contest_id: 'course_unlock'
            }
          });

          if (verifyErr) {
            let safeMsg = verifyErr.message || 'Payment verification failed on server.';
            let corrId = '';
            if (verifyErr.context) {
              try {
                const bodyJson = typeof verifyErr.context.json === 'function' ? await verifyErr.context.json() : JSON.parse(await verifyErr.context.text());
                if (bodyJson?.error) safeMsg = bodyJson.error;
                if (bodyJson?.correlation_id) corrId = bodyJson.correlation_id;
              } catch (_) {}
            }
            if (safeMsg && safeMsg.includes('non-2xx')) {
              safeMsg = 'Payment verification could not be completed by the server.';
            }
            throw new Error(safeMsg + (corrId ? ` (Ref: ${corrId})` : ''));
          }

          if (!verifyData || !verifyData.success) {
            throw new Error(verifyData?.error || verifyData?.message || 'Payment verification failed.');
          }

          // 5. Authoritatively reload user access status from database
          await checkUserAccessStatus(user.id);
          isPaidUnlocked = true;

          if (notice) {
            notice.style.display = 'block';
            notice.style.background = '#dcfce7';
            notice.style.border = '1px solid #86efac';
            notice.style.color = '#15803d';
            notice.innerHTML = '<strong>✓ Payment Successful!</strong> Premium lifetime access unlocked.';
          }

          if (payBtn) {
            payBtn.disabled = false;
            payBtn.textContent = 'Continue Practice (Question 6+) →';
            payBtn.onclick = () => {
              closePaywallModal();
              if (current) renderScenario();
              renderScenarioCatalog();
            };
          }

          if (typeof renderScenarioCatalog === 'function') {
            renderScenarioCatalog();
          }
          if (typeof updatePaywallUI === 'function') {
            updatePaywallUI();
          }
        } catch (vErr) {
          console.error('[Course Payment] Verification error:', vErr);
          const errStr = String(vErr.message || '').toLowerCase();
          const isPending = errStr.includes('pending') ||
                            errStr.includes('provider_lookup_failed') ||
                            errStr.includes('gateway_network_error');

          if (notice) {
            notice.style.display = 'block';
            if (isPending) {
              notice.style.background = '#fef3c7';
              notice.style.border = '1px solid #fcd34d';
              notice.style.color = '#92400e';
              notice.innerHTML = `<strong>Payment received; verification pending.</strong><br><span style="font-size:0.85rem;">Your payment was recorded, but server confirmation is still finalizing. Click below to recheck your status without making a duplicate payment.</span>`;
            } else {
              notice.style.background = '#fee2e2';
              notice.style.border = '1px solid #fca5a5';
              notice.style.color = '#991b1b';
              notice.innerHTML = `<strong>Verification Error:</strong> ${escapeHtml(vErr.message || 'Verification could not be confirmed.')}`;
            }
          }

          if (payBtn) {
            if (isPending) {
              payBtn.disabled = false;
              payBtn.textContent = 'Check Payment Status 🔄';
              payBtn.onclick = () => checkPaymentStatusSilently(true);
            }
          }
        } finally {
          if (payBtn && !isPaidUnlocked && !payBtn.textContent.includes('Check Payment Status')) {
            payBtn.disabled = false;
            payBtn.innerHTML = '<span>Pay ₹49</span>';
          }
        }
      }
    });

    rzp.open();
  } catch (err) {
    console.error('[Course Payment] Order error:', err);
    if (notice) {
      notice.style.display = 'block';
      notice.style.background = '#fee2e2';
      notice.style.border = '1px solid #fca5a5';
      notice.style.color = '#991b1b';
      notice.innerHTML = `<strong>Order Error:</strong> ${escapeHtml(err.message || 'Failed to start payment.')}`;
    }
  } finally {
    if (payBtn && !isPaidUnlocked && !payBtn.textContent.includes('Check Payment Status')) {
      payBtn.disabled = false;
      payBtn.innerHTML = '<span>Pay ₹49</span>';
    }
  }
}

window.payCourseUnlockWithRazorpay = payCourseUnlockWithRazorpay;

const EXTRA_DOMAINS = ['Capital Markets', 'Semiconductor', 'Education'];

const DOMAIN_METAS = {
  'Banking': {
    icon: '🏦',
    note: 'Accounts & transactions (60)',
    glow: 'rgba(34, 211, 238, 0.36)',
    border: 'rgba(34, 211, 238, 0.62)',
    accent: '#22d3ee',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21h18"/><path d="M3 10h18"/><path d="M5 6l7-3 7 3"/><path d="M4 10v11"/><path d="M20 10v11"/><path d="M8 14v3"/><path d="M12 14v3"/><path d="M16 14v3"/></svg>'
  },
  'Healthcare': {
    icon: '🏥',
    note: 'Patients & visits (60)',
    glow: 'rgba(52, 211, 153, 0.36)',
    border: 'rgba(52, 211, 153, 0.62)',
    accent: '#34d399',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>'
  },
  'Insurance': {
    icon: '🛡️',
    note: 'Policies & claims (60)',
    glow: 'rgba(192, 132, 252, 0.36)',
    border: 'rgba(192, 132, 252, 0.62)',
    accent: '#c084fc',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>'
  },
  'Retail': {
    icon: '🛒',
    note: 'Orders & products (60)',
    glow: 'rgba(251, 191, 36, 0.34)',
    border: 'rgba(251, 191, 36, 0.62)',
    accent: '#fbbf24',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>'
  },
  'Education': {
    icon: '🎓',
    note: 'Students & assessments (60)',
    glow: 'rgba(129, 140, 248, 0.36)',
    border: 'rgba(129, 140, 248, 0.62)',
    accent: '#818cf8',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>'
  },
  'Semiconductor': {
    icon: '🔬',
    note: 'Batches & chip tests (60)',
    glow: 'rgba(45, 212, 191, 0.36)',
    border: 'rgba(45, 212, 191, 0.62)',
    accent: '#2dd4bf',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>'
  },
  'Capital Markets': {
    icon: '📈',
    note: 'Investors & trades (60)',
    glow: 'rgba(251, 113, 133, 0.36)',
    border: 'rgba(251, 113, 133, 0.62)',
    accent: '#fb7185',
    svg: '<svg class="mission-domain-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>'
  }
};

let currentProgressionNoticeAction = null;

function showProgressionNoticeModal({ title, message, actionLabel, onAction }) {
  const modal = $('progressionNoticeModal');
  if (!modal) return;
  if ($('progressionNoticeTitle')) $('progressionNoticeTitle').textContent = title || 'Level Locked';
  if ($('progressionNoticeMessage')) $('progressionNoticeMessage').textContent = message || '';
  const btn = $('progressionNoticeActionBtn');
  if (btn) {
    btn.textContent = actionLabel || 'Continue Practice →';
    currentProgressionNoticeAction = onAction || null;
  }
  modal.hidden = false;
}

function closeProgressionNoticeModal() {
  const modal = $('progressionNoticeModal');
  if (modal) modal.hidden = true;
  currentProgressionNoticeAction = null;
}

function handleProgressionNoticeAction() {
  const action = currentProgressionNoticeAction;
  closeProgressionNoticeModal();
  if (typeof action === 'function') {
    action();
  }
}

function onLockedDomainClick(domain) {
  selectDomain(domain);
}

function onLockedLevelClick(domain, level) {
  selectedDomain = domain;
  selectedLevel = null;
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  const prevLevel = level === 'Expert' ? 'Intermediate' : 'Beginner';
  const msg = `Complete all 20 scenarios and submit feedback in ${domain} (${prevLevel}) to unlock ${level} Level.`;
  showChooseLevelNotice(msg, true);
  showProgressionNoticeModal({
    title: `${domain} • ${level} Locked`,
    message: msg,
    actionLabel: `Practice ${prevLevel} →`,
    onAction: () => {
      selectedDomain = domain;
      selectedLevel = getFirstUnlockedLevel(domain, scenarios, state);
      renderDomainAndLevelPickers();
      void startPracticeSession();
    }
  });
}

function getAvailableDomains() {
  if (Array.isArray(scenarios) && scenarios.length > 0) {
    const list = [];
    const seen = new Set();
    for (const s of scenarios) {
      if (s && s.domain && !seen.has(s.domain)) {
        seen.add(s.domain);
        list.push(s.domain);
      }
    }
    if (list.length > 0) return list;
  }
  return Object.keys(DOMAIN_METAS);
}

function openChooseLevelModal(domain) {
  const modal = $('chooseLevelModal');
  if (!modal) return;
  const bannerImgEl = $('chooseLevelBannerImg');
  if (bannerImgEl) {
    bannerImgEl.src = getDomainBannerImageUrl(domain);
    bannerImgEl.alt = `${domain} domain mission`;
  }
  const domainIconEl = $('chooseLevelDomainIcon');
  if (domainIconEl) domainIconEl.innerHTML = renderDomainAppIconHtml(domain, 'choose-level-banner-icon');
  if ($('chooseLevelDomainName')) $('chooseLevelDomainName').textContent = domain;
  if ($('chooseLevelDomainDescName')) $('chooseLevelDomainDescName').textContent = domain;

  showChooseLevelNotice('');
  if (current && current.domain === domain && current.level) {
    selectedLevel = current.level;
  } else if (!selectedLevel) {
    selectedLevel = null;
  }
  renderDomainAndLevelPickers();
  renderChooseLevelScenarios();
  modal.hidden = false;
  modal.style.display = 'flex';
}

function closeChooseLevelModal() {
  const modal = $('chooseLevelModal');
  if (modal) {
    modal.hidden = true;
    modal.style.display = 'none';
  }
  showChooseLevelNotice('');
  selectedLevel = null;
  if (current && current.domain && current.level) {
    selectedDomain = current.domain;
    selectedLevel = current.level;
  }
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
}

function renderChooseLevelScenarios() {
  const section = $('chooseLevelScenarioSection');
  const listEl = $('chooseLevelScenarioList');
  const countEl = $('chooseLevelScenarioCount');
  if (!section || !listEl) return;
  if (!selectedDomain || !selectedLevel) {
    section.hidden = true;
    section.style.display = 'none';
    listEl.innerHTML = '';
    return;
  }
  const pool = scenarios.filter(s => s.domain === selectedDomain && s.level === selectedLevel);
  if (pool.length === 0) {
    if (!fullScenariosLoaded && fullScenariosPromise) {
      section.hidden = false;
      section.style.display = 'block';
      if (countEl) countEl.textContent = 'Loading scenarios…';
      listEl.innerHTML = '<div class="hint">Loading scenarios…</div>';
      return;
    }
    if (scenarioCatalogError) {
      section.hidden = false;
      section.style.display = 'block';
      if (countEl) countEl.textContent = 'Could not load scenarios';
      listEl.innerHTML = '<div class="hint">Could not load scenarios. <button type="button" class="action secondary sm" onclick="retryLoadScenarioCatalog()">Retry</button></div>';
      return;
    }
    section.hidden = true;
    section.style.display = 'none';
    return;
  }
  section.hidden = false;
  section.style.display = 'block';
  if (countEl) {
    const solvedCount = pool.filter(s => isCompleted(s, state.entries[s.id])).length;
    countEl.textContent = `${solvedCount}/${pool.length} solved • Click any scenario to open`;
  }
  const totalCompleted = getCompletedCount();
  listEl.innerHTML = pool.map((s, idx) => {
    const e = state.entries[s.id] || {};
    const effective = getEffectiveScenario(s, user?.id || 'guest_user', state);
    const completed = isCompleted(s, e);
    const attempted = isAttempted(s, e);
    const isCurrent = Boolean(current && current.id === s.id);
    const isLocked = !completed && totalCompleted >= 5 && !isPaidUnlocked && !isCurrentUserAdmin;
    let statusBadge = `<span style="font-size:10.5px;font-weight:700;color:#94a3b8;background:rgba(148,163,184,0.12);padding:2px 7px;border-radius:999px;">Q${idx + 1}</span>`;
    if (isLocked) {
      statusBadge = `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;color:#fbbf24;background:rgba(245,158,11,0.15);padding:2px 7px;border-radius:999px;">${uiSvgIcon('lock', 11)} Premium</span>`;
    } else if (completed) {
      statusBadge = `<span style="font-size:10.5px;font-weight:800;color:#34d399;background:rgba(16,185,129,0.16);padding:2px 7px;border-radius:999px;">✓ Solved</span>`;
    } else if (attempted) {
      statusBadge = `<span style="font-size:10.5px;font-weight:800;color:#38bdf8;background:rgba(56,189,248,0.15);padding:2px 7px;border-radius:999px;">In Progress</span>`;
    }
    return `
      <button type="button"
              onclick="openScenarioFromModal('${s.id}')"
              style="width:100%;text-align:left;background:${isCurrent ? 'rgba(34,211,238,0.14)' : 'rgba(15,23,42,0.75)'};border:1px solid ${isCurrent ? '#22d3ee' : 'rgba(56,189,248,0.2)'};border-radius:10px;padding:9px 11px;cursor:pointer;display:flex;flex-direction:column;gap:4px;color:#f8fafc;transition:border-color 0.15s ease;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;">
          <span style="font-size:11.5px;font-weight:800;color:#38bdf8;font-family:monospace;">${escapeHtml(s.id)}</span>
          ${statusBadge}
        </div>
        <div style="font-size:12.5px;font-weight:600;color:#e2e8f0;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${escapeHtml(effective.question)}</div>
      </button>
    `;
  }).join('');
}

async function openScenarioFromModal(id) {
  const modal = $('chooseLevelModal');
  if (modal) {
    modal.hidden = true;
    modal.style.display = 'none';
  }
  showChooseLevelNotice('');
  await openScenario(id);
}

let showAllDomainsHome = true;

function toggleAdditionalDomains() {
  showAllDomainsHome = !showAllDomainsHome;
  const wrapper = $('extraDomainsWrapper');
  const btn = $('toggleMoreDomainsBtn');
  if (wrapper) {
    wrapper.style.display = 'none';
  }
  if (btn) {
    btn.style.display = 'none';
    btn.setAttribute('aria-expanded', 'true');
  }
}
window.toggleAdditionalDomains = toggleAdditionalDomains;

const HOME_DOMAIN_ORDER = [
  'Banking',
  'Healthcare',
  'Insurance',
  'Retail',
  'Education',
  'Semiconductor',
  'Capital Markets'
];

function renderDomainAndLevelPickers() {
  const domains = getAvailableDomains();
  const coreDomainsList = domains.filter(d => CORE_DOMAINS.includes(d));

  function renderMissionDomainCard(domain) {
    const meta = DOMAIN_METAS[domain] || { icon: '📁', note: `${domain} (60)`, glow: 'rgba(14, 165, 233, 0.25)', border: '#1f2937', accent: '#0ea5e9', svg: '' };
    const domainScenarios = Array.isArray(scenarios) ? scenarios.filter(s => s && s.domain === domain) : [];
    const totalInDomain = domainScenarios.length || 60;
    const solvedInDomain = domainScenarios.filter(s => isCompleted(s, state.entries[s.id])).length;
    const pct = Math.min(100, Math.round((solvedInDomain / totalInDomain) * 100));
    const completed = isDomainCompleted(domain, scenarios, state);
    const isActive = Boolean(selectedDomain && selectedDomain === domain);

    return `
      <div class="selection-card domain-mission-card pick domain ${completed ? 'completed-domain' : ''} ${isActive ? 'active selected' : ''}" 
           data-domain="${escapeHtml(domain)}"
           onclick="selectDomain('${domain}', this)" 
           role="radio" 
           aria-checked="${isActive ? 'true' : 'false'}"
           tabindex="0" 
           aria-label="${escapeHtml(domain)} domain mission">
        <span class="domain-selected-dot" aria-hidden="true"></span>
        ${renderDomainAppIconHtml(domain)}
        <div class="mission-info">
          <div class="mission-title-row">
            <span class="mission-name">${escapeHtml(domain)}</span>
            ${completed ? '<span class="mission-badge-completed">✓ Completed</span>' : ''}
          </div>
          <div class="mission-note mission-solved-count">${solvedInDomain} / ${totalInDomain} solved</div>
          <div class="mission-progress-track" aria-hidden="true"><div class="mission-progress-fill" style="width:${pct}%"></div></div>
        </div>
      </div>
    `;
  }

  const allGrid = $('allDomainsGrid');
  const extraGrid = $('extraDomainsGrid');
  const extraWrapper = $('extraDomainsWrapper');
  const toggleBtn = $('toggleMoreDomainsBtn');

  const orderedHomeDomains = HOME_DOMAIN_ORDER.filter(d => domains.includes(d));
  for (const d of domains) {
    if (!orderedHomeDomains.includes(d)) orderedHomeDomains.push(d);
  }
  if (allGrid) {
    allGrid.setAttribute('role', 'radiogroup');
    allGrid.setAttribute('aria-label', 'Select Domain');
    allGrid.innerHTML = orderedHomeDomains.map(renderMissionDomainCard).join('');
  }
  if (extraGrid) {
    extraGrid.innerHTML = '';
  }
  if (extraWrapper) {
    extraWrapper.style.display = 'none';
  }
  if (toggleBtn) {
    toggleBtn.style.display = 'none';
  }
  const coreGrid = $('coreDomainsGrid');
  if (coreGrid) {
    coreGrid.setAttribute('role', 'radiogroup');
    coreGrid.setAttribute('aria-label', 'Select Core Domain');
    coreGrid.innerHTML = coreDomainsList.map(renderMissionDomainCard).join('');
  }

  // Render Levels inside Choose Level dialog stacked vertically
  const levelsContainer = $('levelsPicker') || document.querySelector('.levels');
  if (levelsContainer) {
    levelsContainer.setAttribute('role', 'radiogroup');
    levelsContainer.setAttribute('aria-label', 'Select Level');
    levelsContainer.innerHTML = ORDERED_LEVELS.map(lvl => {
      const isCurrent = Boolean(selectedLevel && selectedLevel === lvl);
      const isLocked = Boolean(selectedDomain && !isLevelUnlocked(selectedDomain, lvl, scenarios, state));
      const status = selectedDomain ? checkLevelCompletion(selectedDomain, lvl, scenarios, state) : { isCompleted: false, completedCount: 0 };

      let subtitle = '20 Scenarios';
      if (lvl === 'Beginner') subtitle = '20 Scenarios • Fundamentals & Filtering';
      else if (lvl === 'Intermediate') subtitle = '20 Scenarios • Multi-Table Joins & Aggregates';
      else if (lvl === 'Expert') subtitle = '20 Scenarios • Advanced CTEs & Windows';

      if (status.isCompleted) {
        subtitle += ' • ✓ Completed';
      } else if (status.completedCount > 0) {
        subtitle += ` • ${status.completedCount}/20 Solved`;
      }

      return `
        <div role="radio" 
             tabindex="0" 
             class="selection-card level level-option-btn ${isCurrent ? 'active selected' : ''} ${isLocked ? 'locked' : ''}" 
             onclick="selectLevel('${lvl}', this)"
             onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();selectLevel('${lvl}', this, event);}"
             aria-checked="${isCurrent ? 'true' : 'false'}"
             aria-disabled="${isLocked ? 'true' : 'false'}">
          <div class="level-option-left">
            <div class="level-option-name">${lvl} ${isLocked ? uiSvgIcon('lock', 14) : ''} ${isCurrent ? '<span class="selection-indicator-badge">✓ Selected</span>' : ''}</div>
            <div class="level-option-subtitle">${subtitle}</div>
          </div>
          <div class="level-option-right">
            <div class="level-radio-indicator ${isCurrent ? 'checked' : ''}"><div class="level-radio-inner"></div></div>
          </div>
        </div>
      `;
    }).join('');
  }
  updateStartPracticeUI();
}

const DOMAIN_SLUG_MAP = {
  'Banking': 'banking',
  'Healthcare': 'healthcare',
  'Insurance': 'insurance',
  'Capital Markets': 'capital-markets',
  'Semiconductor': 'semiconductor',
  'Education': 'education',
  'Retail': 'retail'
};

const DOMAIN_ID_PREFIXES = {
  'Banking': 'BAN',
  'Healthcare': 'HEA',
  'Insurance': 'INS',
  'Capital Markets': 'CAP',
  'Semiconductor': 'SEM',
  'Education': 'EDU',
  'Retail': 'RET'
};

const LEVEL_ID_CODES = {
  'Beginner': 'BEG',
  'Intermediate': 'INT',
  'Expert': 'EXP'
};

function getDomainSlug(domain) {
  return DOMAIN_SLUG_MAP[domain] || String(domain || '').toLowerCase().trim().replace(/\s+/g, '-');
}

function buildInitialScenarioStubs() {
  const stubs = [];
  for (const [domain, dPrefix] of Object.entries(DOMAIN_ID_PREFIXES)) {
    for (const [level, lCode] of Object.entries(LEVEL_ID_CODES)) {
      for (let i = 1; i <= 20; i++) {
        const numStr = String(i).padStart(3, '0');
        stubs.push({
          id: `${dPrefix}_${lCode}_${numStr}`,
          domain,
          level,
          questionNo: i
        });
      }
    }
  }
  return stubs;
}

let fullScenariosLoaded = false;
let fullScenariosPromise = null;
let scenarioCatalogError = null;
const loadedDomains = new Set();
const loadedDomainSql = new Set();
const domainLoadPromises = new Map();
const domainSqlPromises = new Map();

function normalizeScenarioRecord(s) {
  if (!s) return null;
  const question = String(s.business_scenario || s.question || '').trim();
  const schemaText = String(s.schema || s.schemaText || '').trim();
  const pseudo = String(s.solution_approach || s.pseudo || '').trim();
  const sql = String(s.answer_sql || s.sql || '').trim();
  let tables = Array.isArray(s.tables) && s.tables.length > 0 ? s.tables : [];
  if (tables.length === 0 && schemaText) {
    tables = schemaText.split(';').map(t => t.trim().split('(')[0].trim()).filter(Boolean);
  }
  return {
    ...s,
    id: s.id,
    domain: s.domain,
    level: s.level,
    questionNo: typeof s.questionNo === 'number' ? s.questionNo : (parseInt(String(s.id).slice(-3) || '1', 10)),
    question,
    schemaText,
    pseudo,
    sql,
    tables,
    requiredTables: s.requiredTables || tables,
    relevantColumns: s.relevantColumns || []
  };
}

function mergeScenariosIntoCatalog(mappedList) {
  if (!Array.isArray(mappedList) || mappedList.length === 0) return;
  const byId = new Map(mappedList.map(s => [s.id, s]));
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    scenarios = buildInitialScenarioStubs();
  }
  scenarios = scenarios.map(existing => {
    const incoming = byId.get(existing.id);
    if (!incoming) return existing;
    byId.delete(existing.id);
    const preservedSql = incoming.sql || existing.sql || '';
    const preservedAnswerSql = incoming.answer_sql || existing.answer_sql || preservedSql;
    return {
      ...existing,
      ...incoming,
      sql: preservedSql,
      answer_sql: preservedAnswerSql
    };
  });
  for (const extra of byId.values()) {
    scenarios.push(extra);
  }
  ids = new Set(scenarios.map(s => s.id));
  if (data) {
    data.scenarios = scenarios;
  }
}

async function loadDomainAnswerSql(domain, forceRetry = false) {
  if (!domain) return;
  if (loadedDomainSql.has(domain) && !forceRetry) return;
  if (domainSqlPromises.has(domain) && !forceRetry) return domainSqlPromises.get(domain);

  const slug = getDomainSlug(domain);
  const promise = (async () => {
    try {
      const resp = await fetch(`./data/domains/${slug}.sql.json`);
      if (!resp.ok) throw new Error(`Domain SQL request failed for ${domain} (${resp.status})`);
      const sqlMap = await resp.json();
      if (sqlMap && typeof sqlMap === 'object') {
        scenarios = scenarios.map(s => {
          if (s.domain === domain && Object.prototype.hasOwnProperty.call(sqlMap, s.id)) {
            const sqlText = String(sqlMap[s.id] || '').trim();
            return { ...s, answer_sql: sqlText, sql: sqlText };
          }
          return s;
        });
        if (data) data.scenarios = scenarios;
        if (current && current.domain === domain && Object.prototype.hasOwnProperty.call(sqlMap, current.id)) {
          const sqlText = String(sqlMap[current.id] || '').trim();
          current.answer_sql = sqlText;
          current.sql = sqlText;
        }
        loadedDomainSql.add(domain);
      }
    } catch (err) {
      domainSqlPromises.delete(domain);
      console.warn(`Domain SQL load notice (${domain}):`, err);
    }
  })();

  domainSqlPromises.set(domain, promise);
  return promise;
}

async function loadDomainScenarios(domain, { includeSql = false, forceRetry = false } = {}) {
  if (!domain) return scenarios;
  const slug = getDomainSlug(domain);

  if (!loadedDomains.has(domain) || forceRetry) {
    if (!domainLoadPromises.has(domain) || forceRetry) {
      const p = (async () => {
        try {
          const resp = await fetch(`./data/domains/${slug}.json`);
          if (!resp.ok) {
            throw new Error(`Domain scenario request failed for ${domain} (${resp.status})`);
          }
          const domainList = await resp.json();
          const rawList = Array.isArray(domainList) ? domainList : (domainList.scenarios || []);
          const mapped = rawList.map(normalizeScenarioRecord).filter(Boolean);
          mergeScenariosIntoCatalog(mapped);
          loadedDomains.add(domain);
          scenarioCatalogError = null;

          if (current && current.domain === domain) {
            const enriched = scenarios.find(s => s.id === current.id);
            if (enriched) current = Object.assign(current, enriched);
          }

          renderChooseLevelScenarios();
          if (currentActiveScreen === 'missionMap' && selectedDomain === domain && selectedLevel) {
            renderMissionMap(selectedDomain, selectedLevel);
          }
        } catch (err) {
          domainLoadPromises.delete(domain);
          await loadFullScenariosInBackground(forceRetry);
        }
      })();
      domainLoadPromises.set(domain, p);
    }
    await domainLoadPromises.get(domain);
  }

  if (includeSql) {
    await loadDomainAnswerSql(domain, forceRetry);
  }

  return scenarios;
}

async function loadFullScenariosInBackground(forceRetry = false) {
  if (fullScenariosLoaded && scenarios.length > 0 && !forceRetry) return scenarios;
  if (fullScenariosPromise && !forceRetry) return fullScenariosPromise;
  scenarioCatalogError = null;
  fullScenariosPromise = (async () => {
    try {
      let resp = await fetch('./data/Crack_SQL_420_Simple.json');
      if (!resp.ok) {
        resp = await fetch('./data/scenarios.json');
      }
      if (!resp.ok) {
        throw new Error(`Scenario catalog request failed (${resp.status})`);
      }
      const fullData = await resp.json();
      const rawList = Array.isArray(fullData) ? fullData : (fullData.scenarios || []);
      const mappedScenarios = rawList.map(normalizeScenarioRecord).filter(Boolean);

      scenarios = mappedScenarios;
      ids = new Set(scenarios.map(s => s.id));
      for (const d of Object.keys(DOMAIN_SLUG_MAP)) {
        loadedDomains.add(d);
        loadedDomainSql.add(d);
      }
      data = {
        ...(Array.isArray(fullData) ? {} : fullData),
        scenarios: mappedScenarios,
        assets: {
          ...DOMAIN_SCHEMA_ASSETS,
          ...((!Array.isArray(fullData) && fullData?.assets) ? fullData.assets : {}),
          ...((!Array.isArray(data) && data?.assets) ? data.assets : {})
        }
      };
      fullScenariosLoaded = true;
      scenarioCatalogError = null;

      if (user && user.id) {
        state = mergeProgress(state, readProgress(storage, user.id, ids), ids);
      }

      if (current) {
        const enriched = scenarios.find(s => s.id === current.id);
        if (enriched) current = Object.assign(current, enriched);
      }

      updateProgress();
      renderDomainAndLevelPickers();
      renderScenarioCatalog();
      renderChooseLevelScenarios();
      updateStartPracticeUI();
      if (currentActiveScreen === 'missionMap' && selectedDomain && selectedLevel) {
        renderMissionMap(selectedDomain, selectedLevel);
      } else if (currentActiveScreen === 'progress' || currentActiveScreen === 'progressScreen') {
        renderProgressScreen();
      }
    } catch (e) {
      scenarioCatalogError = e;
      fullScenariosLoaded = false;
      fullScenariosPromise = null;
      console.warn('Scenario catalog load notice:', e);
      renderScenarioCatalog();
      renderChooseLevelScenarios();
      if (currentActiveScreen === 'missionMap' && selectedDomain && selectedLevel) {
        renderMissionMap(selectedDomain, selectedLevel);
      }
    }
    return scenarios;
  })();
  return fullScenariosPromise;
}

async function ensureFullScenario(targetScenario) {
  if (!targetScenario) return null;
  if (targetScenario.tables && targetScenario.tables.length > 0 && (targetScenario.sql || targetScenario.answer_sql)) {
    return targetScenario;
  }
  if (targetScenario.domain) {
    await loadDomainScenarios(targetScenario.domain, { includeSql: true });
  } else {
    await loadFullScenariosInBackground();
  }
  return scenarios.find(s => s.id === targetScenario.id) || targetScenario;
}

async function loadScenario() {
  if (activeSessionInitPromise) {
    await activeSessionInitPromise;
  }
  if (!selectedDomain || !selectedLevel) {
    return;
  }
  await loadDomainScenarios(selectedDomain, { includeSql: true });
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    await loadFullScenariosInBackground();
  }
  if (!isDomainUnlocked(selectedDomain, scenarios, state)) {
    return;
  }
  if (!isLevelUnlocked(selectedDomain, selectedLevel, scenarios, state)) {
    selectedLevel = getFirstUnlockedLevel(selectedDomain, scenarios, state);
  }

  const pool = scenarios.filter(s => s.domain === selectedDomain && s.level === selectedLevel);
  if (pool.length === 0) {
    showAccessCheckError(`Could not load scenarios for ${selectedDomain} (${selectedLevel}). Please check your connection and retry.`);
    return;
  }
  const next = chooseNext(pool, state, null);
  if (next) {
    const isTargetCompleted = isCompleted(next, state.entries[next.id]);
    const completedCount = getCompletedCount();
    if (!isTargetCompleted && completedCount >= 5) {
      if (isSandboxSessionActive()) {
        openSandboxAuthModal();
        return;
      }
      if (!isPaidUnlocked && !isCurrentUserAdmin) {
        const completedCandidate = pool.find(s => isCompleted(s, state.entries[s.id])) || scenarios.find(s => isCompleted(s, state.entries[s.id]));
        if (completedCandidate) {
          current = await ensureFullScenario(completedCandidate);
          renderScenario();
        }
        openPaywallModal();
        return;
      }
    }
    current = await ensureFullScenario(next);
    renderScenario();
  } else {
    // Case D: 20/20 completed. Do not reset to Question 1! Load last scenario in pool.
    if (pool.length > 0) {
      current = await ensureFullScenario(pool[pool.length - 1]);
      renderScenario();
    }
  }
}

function selectDomain(domain, el) {
  clearDomainSelectionWarning(false);
  if (!isDomainUnlocked(domain, scenarios, state)) {
    onLockedDomainClick(domain);
    return;
  }
  selectedDomain = domain;
  selectedLevel = null; // Clear previous temporary level selection when a domain is selected
  void loadDomainScenarios(domain, { includeSql: false });
  openChooseLevelModal(domain);
}

function selectLevel(level, el, event) {
  const evt = event || (typeof window !== 'undefined' ? window.event : null);
  if (evt && typeof evt.stopPropagation === 'function') {
    evt.stopPropagation();
  }
  if (selectedDomain && !isLevelUnlocked(selectedDomain, level, scenarios, state)) {
    onLockedLevelClick(selectedDomain, level);
    return;
  }
  showChooseLevelNotice('');
  selectedLevel = level;
  const modal = $('chooseLevelModal');
  if (modal) {
    modal.hidden = false;
    modal.style.display = 'flex';
  }
  renderDomainAndLevelPickers();
  updateStartPracticeUI();
}

function selectCatalogLevel(level) {
  if (!selectedDomain && current?.domain) {
    selectedDomain = current.domain;
  }
  if (!selectedDomain) return;
  if (!isLevelUnlocked(selectedDomain, level, scenarios, state)) {
    onLockedLevelClick(selectedDomain, level);
    return;
  }
  selectedLevel = level;
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  updateStartPracticeUI();
}
const EMPTY_THINKING_WARNING_MESSAGE = 'Please enter your thinking before checking your score.';
let emptyThinkingModalRafId = null;

function isEmptyThinkingModalOpen() {
  const modal = $('emptyThinkingModal');
  return Boolean(modal && !modal.hidden);
}

function openEmptyThinkingModal() {
  const modal = $('emptyThinkingModal');
  const msgEl = $('emptyThinkingModalMessage');
  const okBtn = $('emptyThinkingOkBtn');
  const dialogEl = $('emptyThinkingDialog');
  if (msgEl) msgEl.textContent = EMPTY_THINKING_WARNING_MESSAGE;
  if (!modal) return;

  if (!modal.hidden) {
    if (okBtn && typeof okBtn.focus === 'function') okBtn.focus();
    else if (dialogEl && typeof dialogEl.focus === 'function') dialogEl.focus();
    return;
  }

  if (emptyThinkingModalRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(emptyThinkingModalRafId);
    emptyThinkingModalRafId = null;
  }

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (!prefersReducedMotion && modal.classList) {
    modal.classList.add('is-entering');
  } else if (modal.classList) {
    modal.classList.remove('is-entering');
  }

  modal.hidden = false;
  if (typeof document !== 'undefined' && document.body && document.body.classList) {
    document.body.classList.add('empty-thinking-modal-open');
  }

  if (!prefersReducedMotion && typeof requestAnimationFrame === 'function' && modal.classList) {
    void modal.offsetHeight;
    emptyThinkingModalRafId = requestAnimationFrame(() => {
      emptyThinkingModalRafId = null;
      modal.classList.remove('is-entering');
    });
  }

  if (okBtn && typeof okBtn.focus === 'function') {
    okBtn.focus();
  } else if (dialogEl && typeof dialogEl.focus === 'function') {
    dialogEl.focus();
  }
}

function closeEmptyThinkingModal(options = {}) {
  const restoreFocus = options && typeof options === 'object' && 'restoreFocus' in options
    ? Boolean(options.restoreFocus)
    : true;
  const modal = $('emptyThinkingModal');
  if (emptyThinkingModalRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(emptyThinkingModalRafId);
    emptyThinkingModalRafId = null;
  }
  const wasOpen = Boolean(modal && !modal.hidden);
  if (modal) {
    modal.hidden = true;
    if (modal.classList) modal.classList.remove('is-entering');
  }
  if (typeof document !== 'undefined' && document.body && document.body.classList) {
    document.body.classList.remove('empty-thinking-modal-open');
  }
  if (wasOpen && restoreFocus) {
    const thinkingInput = $('thinking');
    if (thinkingInput && typeof thinkingInput.focus === 'function') {
      thinkingInput.focus();
    }
  }
}

let activeEvaluateRequestToken = 0;

function renderEvaluationError(errorMessage) {
  const feedbackEl = $('feedback');
  const headline = $('scoreHeadline');
  const msgEl = $('assessmentMessage');
  if (headline) {
    headline.textContent = 'Thinking evaluation is temporarily unavailable';
  }
  if (msgEl) {
    msgEl.textContent = errorMessage || 'Unable to verify your thinking response right now. Please try again.';
  }
  if (feedbackEl) {
    feedbackEl.classList.add('active');
    feedbackEl.setAttribute('data-has-result', 'true');
  }
}

async function evaluatePlan() {
  const rawThinking = String($('thinking')?.value ?? '');
  if (!rawThinking.trim()) {
    openEmptyThinkingModal();
    return;
  }
  if (!user || !user.id) {
    if (typeof isSandboxSessionActive !== 'function' || !isSandboxSessionActive()) {
      requestGoogleLogin({
        destination: 'practice',
        domain: current?.domain || selectedDomain,
        level: current?.level || selectedLevel,
        scenarioId: current?.id || null
      });
      return;
    }
  }
  if (!current) return;

  // Support synchronous unit-test harness when window is a minimal stub without location/fetch
  const isStubWindowHarness =
    typeof window !== 'undefined' && !window.location && !window.fetch && typeof evaluateThinking === 'function';
  if (isStubWindowHarness) {
    const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
    const thinking = readThinking();
    const assessment = evaluateThinking(effective, thinking);
    const score = typeof assessment?.score === 'number' ? assessment.score : 0;
    const completed = score >= 7;
    const curAttempts = ((typeof entry === 'function' && entry()?.attempts) || 0) + 1;
    const status = completed ? 'completed' : 'attempted';
    const feedback = assessment?.message || '';
    changeEntry(
      {
        thinking,
        score,
        thinkingScore: score,
        feedback,
        evaluation: assessment,
        assessment,
        completed,
        status,
        attempts: curAttempts,
        variantIndex: effective.variantIndex,
        skill: effective.skill
      },
      true
    );
    renderAssessment(assessment);
    updateGates();
    if (completed) {
      void handleScenarioCompleted(current.id, thinking.response, score, assessment);
    }
    openMotivationPopup(score);
    return;
  }

  const evalBtn = $('evaluate');
  if (evalBtn && evalBtn.disabled) return;

  const reqToken = ++activeEvaluateRequestToken;
  const reqScenarioId = current.id;
  const reqUserId = user?.id || 'guest_user';
  const effective = getEffectiveScenario(current, reqUserId, state);
  const thinking = readThinking();
  const reqTextNorm = String(thinking.response || '').trim();

  if (evalBtn) {
    evalBtn.disabled = true;
    if (typeof evalBtn.setAttribute === 'function') {
      evalBtn.setAttribute('aria-busy', 'true');
    }
  }

  try {
    let assessment = null;

    if (typeof fetch === 'function') {
      const response = await fetch('/api/evaluate-thinking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenarioId: reqScenarioId,
          thinking,
          userId: reqUserId
        })
      });

      let payload = null;
      try {
        payload = await response.json();
      } catch (_) {
        payload = null;
      }

      if (!response.ok || !payload || !payload.assessment) {
        if (reqToken === activeEvaluateRequestToken) {
          renderEvaluationError(
            payload?.error || 'Thinking evaluation service is unavailable. Your previous progress was preserved.'
          );
        }
        return;
      }

      assessment = payload.assessment;
    } else {
      assessment = evaluateThinking(effective, thinking);
    }

    // Stale-response guard: discard if scenario, user, or textarea changed while in flight
    const currentTextNorm = String(readThinking().response || '').trim();
    if (
      reqToken !== activeEvaluateRequestToken ||
      !current ||
      current.id !== reqScenarioId ||
      (user?.id || 'guest_user') !== reqUserId ||
      currentTextNorm !== reqTextNorm
    ) {
      return;
    }

    const score = typeof assessment?.score === 'number' ? assessment.score : 0;
    const isV7 = isEngine3Assessment(assessment);
    const passedNow = isV7 ? Boolean(assessment.ready === true && score >= 7) : score >= 7;

    // If passing, also verify completion on backend `/api/progress/complete`
    if (passedNow && typeof fetch === 'function') {
      try {
        const completeRes = await fetch('/api/progress/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scenarioId: reqScenarioId,
            thinking
          })
        });
        if (!completeRes.ok && completeRes.status >= 500) {
          const errPayload = await completeRes.json().catch(() => ({}));
          if (reqToken === activeEvaluateRequestToken) {
            renderEvaluationError(
              errPayload?.error || 'Completion verification failed. Your previous progress was preserved.'
            );
          }
          return;
        }
      } catch (_) {
        // Offline / local fallback handled by handleScenarioCompleted
      }
    }

    if (
      reqToken !== activeEvaluateRequestToken ||
      !current ||
      current.id !== reqScenarioId ||
      (user?.id || 'guest_user') !== reqUserId
    ) {
      return;
    }

    const prevEntry = entry();
    const wasAlreadyCompleted = isCompleted(current, prevEntry);
    const curAttempts = (prevEntry.attempts || 0) + 1;
    const feedback =
      typeof assessment?.message === 'string' && assessment.message
        ? assessment.message
        : Array.isArray(assessment?.feedback) && assessment.feedback.length
        ? assessment.feedback.join(' ')
        : '';
    const assessmentVersion = assessment?.version ? `thinking_v${assessment.version}` : 'thinking_v7';

    if (wasAlreadyCompleted && !passedNow) {
      // Historical completion protection: never downgrade a previously completed scenario
      const preservedScore =
        typeof prevEntry.score === 'number' && prevEntry.score >= 7
          ? prevEntry.score
          : typeof prevEntry.thinkingScore === 'number' && prevEntry.thinkingScore >= 7
          ? prevEntry.thinkingScore
          : Math.max(7, score);
      changeEntry(
        {
          thinking,
          score: preservedScore,
          thinkingScore: preservedScore,
          completed: true,
          status: 'completed',
          attempts: curAttempts,
          variantIndex: effective.variantIndex,
          skill: effective.skill
        },
        true
      );
    } else {
      const completed = Boolean(passedNow || wasAlreadyCompleted);
      const status = completed ? 'completed' : 'attempted';
      const effectiveSavedScore =
        wasAlreadyCompleted && typeof prevEntry.score === 'number'
          ? Math.max(score, prevEntry.score)
          : score;
      changeEntry(
        {
          thinking,
          score: effectiveSavedScore,
          thinkingScore: effectiveSavedScore,
          feedback,
          evaluation: assessment,
          assessment,
          assessmentVersion,
          completed,
          status,
          attempts: curAttempts,
          variantIndex: effective.variantIndex,
          skill: effective.skill
        },
        true
      );
    }

    renderAssessment(assessment);
    updateGates();

    if (passedNow) {
      void handleScenarioCompleted(reqScenarioId, thinking.response, score, assessment);
    }

    openMotivationPopup(score);
  } catch (err) {
    if (reqToken === activeEvaluateRequestToken) {
      renderEvaluationError('Network or evaluation error. Your previous progress was preserved.');
    }
  } finally {
    if (evalBtn && reqToken === activeEvaluateRequestToken) {
      evalBtn.disabled = false;
      evalBtn.removeAttribute('aria-busy');
    }
  }
}

const MOTIVATION_STATES = {
  5: {
    scoreDisplay: '5 / 10',
    title: 'Keep Going!',
    subtitle: "You're on the right track!",
    tip: 'A little more thinking will make it even better!',
    theme: {
      scoreColor: '#fb923c',
      titleColor: '#fdba74',
      tipBg: 'rgba(249, 115, 22, 0.14)',
      tipBorder: 'rgba(251, 146, 60, 0.38)',
      tipText: '#fed7aa',
      cardBorder: '#fb923c',
      cardGlow: '0 0 38px rgba(249, 115, 22, 0.32), 0 25px 55px rgba(2, 6, 23, 0.85)',
      starColor: '#fb923c'
    },
    showNext: false
  },
  6: {
    scoreDisplay: '6 / 10',
    title: 'Getting Better!',
    subtitle: "You're making progress!",
    tip: 'Try to explain a bit more for an even stronger answer!',
    theme: {
      scoreColor: '#fbbf24',
      titleColor: '#fde047',
      tipBg: 'rgba(245, 158, 11, 0.14)',
      tipBorder: 'rgba(251, 191, 36, 0.38)',
      tipText: '#fef08a',
      cardBorder: '#fbbf24',
      cardGlow: '0 0 38px rgba(245, 158, 11, 0.32), 0 25px 55px rgba(2, 6, 23, 0.85)',
      starColor: '#fbbf24'
    },
    showNext: false
  },
  7: {
    scoreDisplay: '7 / 10',
    title: 'Good Job!',
    subtitle: 'Well thought out!',
    tip: 'Nice thinking! Keep this level and aim higher!',
    theme: {
      scoreColor: '#34d399',
      titleColor: '#6ee7b7',
      tipBg: 'rgba(16, 185, 129, 0.14)',
      tipBorder: 'rgba(52, 211, 153, 0.38)',
      tipText: '#a7f3d0',
      cardBorder: '#34d399',
      cardGlow: '0 0 38px rgba(16, 185, 129, 0.35), 0 25px 55px rgba(2, 6, 23, 0.85)',
      starColor: '#34d399'
    },
    showNext: true
  },
  8: {
    scoreDisplay: '8 / 10',
    title: 'Great Thinking!',
    subtitle: "You're doing really well!",
    tip: 'Clear and logical thinking! Keep it up!',
    theme: {
      scoreColor: '#38bdf8',
      titleColor: '#7dd3fc',
      tipBg: 'rgba(6, 182, 212, 0.15)',
      tipBorder: 'rgba(56, 189, 248, 0.42)',
      tipText: '#bae6fd',
      cardBorder: '#22d3ee',
      cardGlow: '0 0 40px rgba(34, 211, 238, 0.38), 0 25px 55px rgba(2, 6, 23, 0.85)',
      starColor: '#38bdf8'
    },
    showNext: true
  },
  9: {
    scoreDisplay: '9 / 10',
    title: 'Excellent Work!',
    subtitle: "You're almost there!",
    tip: 'Very strong thinking! Just a bit more to reach perfection!',
    theme: {
      scoreColor: '#fbbf24',
      titleColor: '#ffffff',
      tipBg: 'rgba(139, 92, 246, 0.16)',
      tipBorder: 'rgba(168, 85, 247, 0.45)',
      tipText: '#e9d5ff',
      cardBorder: '#a855f7',
      cardGlow: '0 0 42px rgba(168, 85, 247, 0.42), 0 0 22px rgba(34, 211, 238, 0.25), 0 25px 55px rgba(2, 6, 23, 0.88)',
      starColor: '#fbbf24'
    },
    showNext: true
  },
  10: {
    scoreDisplay: '10 / 10',
    title: 'Perfect!',
    subtitle: 'Outstanding Thinking!',
    tip: "Amazing! You've got a clear and complete understanding!",
    theme: {
      scoreColor: '#fbbf24',
      titleColor: '#fde047',
      tipBg: 'rgba(245, 158, 11, 0.16)',
      tipBorder: 'rgba(251, 191, 36, 0.5)',
      tipText: '#fef08a',
      cardBorder: '#fbbf24',
      cardGlow: '0 0 48px rgba(251, 191, 36, 0.48), 0 0 24px rgba(34, 211, 238, 0.28), 0 25px 55px rgba(2, 6, 23, 0.88)',
      starColor: '#fbbf24'
    },
    showNext: true
  }
};

function getMotivationMascotSvg(score) {
  if (score >= 10) {
    return `<svg viewBox="0 0 120 120" width="115" height="115" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="18" y="32" width="5" height="5" rx="1" fill="#EF4444" transform="rotate(25 18 32)"/>
      <rect x="98" y="24" width="5" height="5" rx="1" fill="#3B82F6" transform="rotate(40 98 24)"/>
      <circle cx="26" cy="54" r="2.5" fill="#22C55E"/>
      <circle cx="102" cy="48" r="3" fill="#F59E0B"/>
      <path d="M12 42L14 38L16 42L20 43.5L16 45L14 49L12 45L8 43.5L12 42Z" fill="#FBBF24"/>
      <path d="M96 68L97.5 64L99 68L103 69.5L99 71L97.5 75L96 71L92 69.5L96 68Z" fill="#FBBF24"/>
      <path d="M38 38L34 25L43 30L52 20L61 30L70 25L66 38H38Z" fill="#FBBF24" stroke="#0F172A" stroke-width="2.5" stroke-linejoin="round"/>
      <circle cx="52" cy="20" r="2" fill="#EF4444"/>
      <circle cx="34" cy="25" r="1.5" fill="#3B82F6"/>
      <circle cx="70" cy="25" r="1.5" fill="#3B82F6"/>
      <path d="M30 84C22 66 30 46 54 46C74 46 84 64 78 84C76 94 66 98 54 98C42 98 34 94 30 84Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="42" cy="99" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="66" cy="99" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="38" cy="69" rx="4.5" ry="3" fill="#FCA5A5"/>
      <ellipse cx="68" cy="69" rx="4.5" ry="3" fill="#FCA5A5"/>
      <path d="M38 59C40 56 44 56 46 59" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <circle cx="62" cy="58" r="3.2" fill="#0F172A"/>
      <path d="M46 67C46 74 60 74 60 67Z" fill="#EF4444" stroke="#0F172A" stroke-width="2"/>
      <g transform="translate(68, 44)">
        <path d="M10 2C18 2 24 6 24 16C24 24 18 28 10 28C2 28 -4 24 -4 16C-4 6 2 2 10 2Z" fill="#FBBF24" stroke="#0F172A" stroke-width="2"/>
        <path d="M-4 6C-9 6 -11 12 -8 16C-6 19 -4 18 -4 18" stroke="#0F172A" stroke-width="2" stroke-linecap="round"/>
        <path d="M24 6C29 6 31 12 28 16C26 19 24 18 24 18" stroke="#0F172A" stroke-width="2" stroke-linecap="round"/>
        <rect x="8" y="28" width="4" height="6" fill="#F59E0B" stroke="#0F172A" stroke-width="1.5"/>
        <rect x="4" y="34" width="12" height="5" rx="1.5" fill="#D97706" stroke="#0F172A" stroke-width="2"/>
        <line x1="0" y1="8" x2="20" y2="8" stroke="#FEF08A" stroke-width="1.5" stroke-linecap="round"/>
      </g>
      <path d="M30 68C24 70 24 76 30 78" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <ellipse cx="68" cy="68" rx="4.5" ry="3.5" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
    </svg>`;
  } else if (score === 9) {
    return `<svg viewBox="0 0 120 120" width="115" height="115" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M60 12L62 18L68 20L62 22L60 28L58 22L52 20L58 18L60 12Z" fill="#A855F7"/>
      <path d="M26 28L28 34L34 36L28 38L26 44L24 38L18 36L24 34L26 28Z" fill="#F59E0B"/>
      <path d="M94 28L96 34L102 36L96 38L94 44L92 38L86 36L92 34L94 28Z" fill="#F59E0B"/>
      <circle cx="16" cy="62" r="3" fill="#C084FC"/>
      <circle cx="104" cy="62" r="3" fill="#C084FC"/>
      <path d="M34 82C26 62 34 42 60 42C86 42 94 62 86 82C82 92 72 96 60 96C48 96 38 92 34 82Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="48" cy="97" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="72" cy="97" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="42" cy="68" rx="5" ry="3" fill="#FCA5A5"/>
      <ellipse cx="78" cy="68" rx="5" ry="3" fill="#FCA5A5"/>
      <path d="M48 52L50 58L56 60L50 62L48 68L46 62L40 60L46 58L48 52Z" fill="#F59E0B" stroke="#0F172A" stroke-width="1.2"/>
      <path d="M72 52L74 58L80 60L74 62L72 68L70 62L64 60L70 58L72 52Z" fill="#F59E0B" stroke="#0F172A" stroke-width="1.2"/>
      <ellipse cx="60" cy="68" rx="4.5" ry="5.5" fill="#EF4444" stroke="#0F172A" stroke-width="2"/>
      <ellipse cx="53" cy="80" rx="5.5" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="67" cy="80" rx="5.5" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
    </svg>`;
  } else if (score === 8) {
    return `<svg viewBox="0 0 120 120" width="115" height="115" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M60 10L62 16L68 18L62 20L60 26L58 20L52 18L58 16L60 10Z" fill="#38BDF8"/>
      <path d="M34 22L35.5 26L40 27.5L35.5 29L34 33L32.5 29L28 27.5L32.5 26L34 22Z" fill="#F59E0B"/>
      <path d="M86 22L87.5 26L92 27.5L87.5 29L86 33L84.5 29L80 27.5L84.5 26L86 22Z" fill="#F59E0B"/>
      <circle cx="22" cy="50" r="3" fill="#7DD3FC"/>
      <circle cx="98" cy="50" r="3" fill="#7DD3FC"/>
      <path d="M36 86C28 66 36 46 60 46C84 46 92 66 84 86C80 96 70 100 60 100C48 100 40 96 36 86Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="48" cy="101" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="72" cy="101" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <path d="M36 56C28 50 22 42 20 36C20 34 24 34 26 38L34 50" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5" stroke-linejoin="round"/>
      <path d="M84 56C92 50 98 42 100 36C100 34 96 34 94 38L86 50" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5" stroke-linejoin="round"/>
      <ellipse cx="44" cy="71" rx="4.5" ry="3" fill="#FCA5A5"/>
      <ellipse cx="76" cy="71" rx="4.5" ry="3" fill="#FCA5A5"/>
      <path d="M46 62C48 59 52 59 54 62" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M66 62C68 59 72 59 74 62" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M52 69C52 76 68 76 68 69Z" fill="#EF4444" stroke="#0F172A" stroke-width="2"/>
    </svg>`;
  } else if (score === 7) {
    return `<svg viewBox="0 0 120 120" width="115" height="115" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M18 42L20 36L22 42L28 44L22 46L20 52L18 46L12 44L18 42Z" fill="#4ADE80"/>
      <path d="M96 28L98 22L100 28L106 30L100 32L98 38L96 32L90 30L96 28Z" fill="#22C55E"/>
      <circle cx="28" cy="74" r="3" fill="#86EFAC"/>
      <circle cx="94" cy="68" r="2.5" fill="#FDE047"/>
      <path d="M40 84C32 64 40 42 64 42C86 42 94 64 88 84C86 94 76 98 64 98C50 98 42 94 40 84Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="52" cy="99" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="76" cy="99" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="48" cy="69" rx="4.5" ry="3" fill="#FCA5A5"/>
      <ellipse cx="78" cy="69" rx="4.5" ry="3" fill="#FCA5A5"/>
      <circle cx="53" cy="59" r="3.2" fill="#0F172A"/>
      <circle cx="73" cy="59" r="3.2" fill="#0F172A"/>
      <path d="M57 68C57 73 69 73 69 68" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <g transform="translate(24, 58)">
        <path d="M16 14C12 14 8 12 6 8" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
        <ellipse cx="8" cy="10" rx="5" ry="4.5" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
        <path d="M8 8V2C8 0.5 6.5 0 5 0C3.5 0 3 1.5 3 3V8" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5" stroke-linejoin="round"/>
      </g>
      <path d="M88 72C92 74 94 78 91 82" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
    </svg>`;
  } else if (score === 6) {
    return `<svg viewBox="0 0 120 120" width="115" height="115" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M22 36L24 30L26 36L32 38L26 40L24 46L22 40L16 38L22 36Z" fill="#FBBF24"/>
      <path d="M30 75L31.5 71L33 75L37 76.5L33 78L31.5 82L30 78L26 76.5L30 75Z" fill="#F59E0B"/>
      <circle cx="88" cy="24" r="3" fill="#FDE047"/>
      <path d="M32 82C26 62 34 40 56 40C76 40 84 60 80 82C78 92 68 96 56 96C44 96 34 92 32 82Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="44" cy="97" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="68" cy="97" rx="7" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
      <ellipse cx="40" cy="66" rx="4.5" ry="3" fill="#FCA5A5"/>
      <ellipse cx="66" cy="66" rx="4.5" ry="3" fill="#FCA5A5"/>
      <path d="M41 57C43 54 47 54 49 57" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <circle cx="63" cy="56" r="3" fill="#0F172A"/>
      <path d="M49 66C49 71 57 71 57 66Z" fill="#EF4444" stroke="#0F172A" stroke-width="2"/>
      <path d="M32 70C28 72 28 77 34 78" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <g transform="rotate(-15 80 65)">
        <rect x="76" y="24" width="16" height="8" rx="3" fill="#F472B6" stroke="#0F172A" stroke-width="2"/>
        <rect x="76" y="32" width="16" height="6" fill="#94A3B8" stroke="#0F172A" stroke-width="2"/>
        <rect x="76" y="38" width="16" height="38" fill="#F59E0B" stroke="#0F172A" stroke-width="2"/>
        <line x1="81" y1="38" x2="81" y2="76" stroke="#D97706" stroke-width="1.5"/>
        <line x1="87" y1="38" x2="87" y2="76" stroke="#D97706" stroke-width="1.5"/>
        <polygon points="76,76 92,76 84,94" fill="#FDE68A" stroke="#0F172A" stroke-width="2"/>
        <polygon points="81,87 87,87 84,94" fill="#0F172A"/>
      </g>
      <ellipse cx="74" cy="70" rx="5" ry="4" fill="#FFFFFF" stroke="#0F172A" stroke-width="2.5"/>
    </svg>`;
  } else {
    // 5 / 10 and below
    return `<svg viewBox="0 0 120 120" width="115" height="115" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M60 6C54.5 6 50 10.5 50 16C50 19.5 52 22.5 55 24.5V28H65V24.5C68 22.5 70 19.5 70 16C70 10.5 65.5 6 60 6Z" fill="#FBBF24"/>
      <path d="M57 28H63V30C63 30.5 62.5 31 62 31H58C57.5 31 57 30.5 57 30V28Z" fill="#94A3B8"/>
      <circle cx="60" cy="16" r="4.5" fill="#FEF08A"/>
      <line x1="60" y1="2" x2="60" y2="0" stroke="#F59E0B" stroke-width="2" stroke-linecap="round"/>
      <line x1="48" y1="8" x2="45" y2="5" stroke="#F59E0B" stroke-width="2" stroke-linecap="round"/>
      <line x1="72" y1="8" x2="75" y2="5" stroke="#F59E0B" stroke-width="2" stroke-linecap="round"/>
      <line x1="43" y1="18" x2="40" y2="18" stroke="#F59E0B" stroke-width="2" stroke-linecap="round"/>
      <line x1="77" y1="18" x2="80" y2="18" stroke="#F59E0B" stroke-width="2" stroke-linecap="round"/>
      <path d="M36 78C32 64 38 46 60 46C82 46 88 64 84 78C82 85 76 88 60 88C44 88 38 85 36 78Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <ellipse cx="46" cy="67" rx="4" ry="2.5" fill="#FCA5A5" opacity="0.8"/>
      <ellipse cx="74" cy="67" rx="4" ry="2.5" fill="#FCA5A5" opacity="0.8"/>
      <path d="M47 59C49 61 51 61 53 59" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M67 59C69 61 71 61 73 59" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M59 67H62" stroke="#0F172A" stroke-width="2" stroke-linecap="round"/>
      <path d="M37 54C37 54 35 57 35 58C35 59.1 35.9 60 37 60C38.1 60 39 59.1 39 58C39 57 37 54 37 54Z" fill="#38BDF8"/>
      <rect x="18" y="94" width="22" height="7" rx="2" fill="#0284C7" stroke="#0F172A" stroke-width="2"/>
      <rect x="19" y="87" width="20" height="7" rx="2" fill="#16A34A" stroke="#0F172A" stroke-width="2"/>
      <path d="M36 86L58 84V102L36 104Z" fill="#F97316" stroke="#0F172A" stroke-width="2.5" stroke-linejoin="round"/>
      <path d="M84 86L62 84V102L84 104Z" fill="#F97316" stroke="#0F172A" stroke-width="2.5" stroke-linejoin="round"/>
      <path d="M38 88L58 86V99L38 101Z" fill="#FFF7ED"/>
      <path d="M82 88L62 86V99L82 101Z" fill="#FFF7ED"/>
      <line x1="42" y1="91" x2="54" y2="90" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
      <line x1="42" y1="94" x2="52" y2="93" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
      <line x1="66" y1="90" x2="78" y2="91" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
      <line x1="68" y1="93" x2="78" y2="94" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
      <path d="M42 80L38 72L42 70" stroke="#0F172A" stroke-width="2.5" stroke-linecap="round"/>
      <rect x="36" y="66" width="4" height="12" rx="1.5" transform="rotate(-30 36 66)" fill="#EAB308" stroke="#0F172A" stroke-width="1.5"/>
    </svg>`;
  }
}

function getPopupStarsHtml(color, isPerfect) {
  const star = (top, left, size, fill, opacity = 1) => `
    <svg style="position:absolute;top:${top};left:${left};pointer-events:none;opacity:${opacity};" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" xmlns="http://www.w3.org/2000/svg">
      <path d="M12 0L14.9 8.5L24 12L14.9 15.5L12 24L9.1 15.5L0 12L9.1 8.5L12 0Z"/>
    </svg>
  `;
  let html = `
    ${star('-12px', '40px', '22', color, '0.9')}
    ${star('-8px', 'calc(50% - 11px)', '26', color, '1')}
    ${star('-14px', 'calc(100% - 55px)', '18', color, '0.85')}
    ${star('28px', '-10px', '16', color, '0.75')}
    ${star('34px', 'calc(100% - 6px)', '18', color, '0.8')}
    ${star('calc(100% - 35px)', '-8px', '14', color, '0.7')}
    ${star('calc(100% - 40px)', 'calc(100% - 4px)', '16', color, '0.75')}
  `;
  if (isPerfect) {
    html += `
      <span style="position:absolute;top:-10px;left:25%;width:6px;height:6px;background:#ef4444;border-radius:1px;transform:rotate(18deg);"></span>
      <span style="position:absolute;top:-6px;right:25%;width:6px;height:6px;background:#3b82f6;border-radius:1px;transform:rotate(45deg);"></span>
      <span style="position:absolute;top:50%;left:-12px;width:7px;height:5px;background:#22c55e;border-radius:1px;transform:rotate(30deg);"></span>
      <span style="position:absolute;top:60%;right:-10px;width:6px;height:6px;background:#ec4899;border-radius:1px;transform:rotate(12deg);"></span>
    `;
  }
  return html;
}

function openMotivationPopup(score) {
  const modal = $('motivationModal');
  if (!modal) return;

  const rawScore = typeof score === 'number' ? score : 0;
  const clampedScore = Math.max(0, Math.min(10, Math.round(rawScore)));
  const stateKey = clampedScore < 5 ? 5 : clampedScore;
  const config = MOTIVATION_STATES[stateKey] || MOTIVATION_STATES[5];

  const card = $('motivationCard');
  const mascot = $('motivationMascot');
  const scoreNum = $('motivationScoreNum');
  const title = $('motivationTitle');
  const subtitle = $('motivationSubtitle');
  const tipBox = $('motivationTipBox');
  const tipText = $('motivationTipText');
  const starsLayer = $('motivationStarsLayer');
  const retryBtn = $('motivationRetryBtn');
  const nextBtn = $('nextButton');

  // Compatibility elements
  if ($('motivationScoreBadge')) {
    $('motivationScoreBadge').textContent = `Thinking Score: ${clampedScore}/10`;
  }
  if ($('motivationMessage')) {
    $('motivationMessage').textContent = config.title;
  }

  // Mascot SVG illustration
  if (mascot) {
    mascot.innerHTML = getMotivationMascotSvg(clampedScore);
  }

  // Score display
  if (scoreNum) {
    scoreNum.textContent = clampedScore < 5 ? `${clampedScore} / 10` : config.scoreDisplay;
    scoreNum.style.color = config.theme.scoreColor;
  }

  // Title
  if (title) {
    title.textContent = config.title;
    title.style.color = config.theme.titleColor;
  }

  // Subtitle
  if (subtitle) {
    subtitle.textContent = config.subtitle;
  }

  // Tip box
  if (tipBox && tipText) {
    tipText.textContent = config.tip;
    tipBox.style.background = config.theme.tipBg;
    tipBox.style.border = `1px solid ${config.theme.tipBorder}`;
    tipBox.style.color = config.theme.tipText;
  }

  // Render Prominent Learning Takeaway: "How to Think Like a Data Engineer"
  const motivationHowToThinkBox = $('motivationHowToThinkBox');
  if (motivationHowToThinkBox && current) {
    motivationHowToThinkBox.hidden = false;
    motivationHowToThinkBox.innerHTML = renderHowToThinkCard(current);
  }

  // Card border & colored outer glow matching reference image
  if (card) {
    card.style.border = `2px solid ${config.theme.cardBorder}`;
    card.style.boxShadow = config.theme.cardGlow;
    card.classList.remove('score-pop-bounce');
    void card.offsetWidth;
    card.classList.add('score-pop-bounce');
  }

  // Play notification chime sound when Thinking Score is displayed
  playThinkingScoreSound();

  // Stars & decorative layer
  if (starsLayer) {
    starsLayer.innerHTML = getPopupStarsHtml(config.theme.starColor, clampedScore === 10);
  }

  // Retry is shown for every score (full-width if alone, half-width if next is shown)
  if (retryBtn) {
    retryBtn.hidden = false;
    retryBtn.style.display = 'inline-flex';
  }

  // Next Scenario is shown only for scores 7, 8, 9, 10
  const pool = scenarios.filter(s => s.domain === selectedDomain && s.level === selectedLevel);
  const isLevelComplete = pool.length > 0 && pool.every(s => isCompleted(s, state.entries[s.id]));
  const feedbackSubmitted = isLevelFeedbackSubmitted(selectedDomain, selectedLevel, state);

  if (nextBtn) {
    if (config.showNext && clampedScore >= 7) {
      nextBtn.hidden = false;
      nextBtn.style.display = 'inline-flex';
      nextBtn.disabled = false;

      // Check if this completion marks all 20 scenarios complete in this domain and level
      if (isLevelComplete) {
        if (!feedbackSubmitted) {
          const nextTarget = getNextProgressionTarget(selectedDomain, selectedLevel);
          const nextLabel = (selectedLevel === 'Expert')
            ? (nextTarget.type === 'domain' ? nextTarget.nextDomain : 'Final Domain')
            : nextTarget.nextLevel;
          nextBtn.innerHTML = `<span>Submit Feedback to Unlock ${nextLabel}</span> <span class="btn-icon">${uiSvgIcon('edit', 14)}</span>`;
        } else {
          nextBtn.innerHTML = `<span>Complete Level & View Certificate</span> <span class="btn-icon">${uiSvgIcon('trophy', 14)}</span>`;
        }
      } else {
        nextBtn.innerHTML = `<span>Next Scenario</span> <span class="btn-icon">→</span>`;
      }
    } else {
      nextBtn.hidden = true;
      nextBtn.style.display = 'none';
      nextBtn.disabled = true;
    }
  }

  // Feedback Checkpoint:
  // Every 5 completed questions in the level (5, 10, 15) triggers quick feedback
  // But Question 20 is different: Question 20 requires MANDATORY feedback form to unlock the next level!
  const feedbackSection = $('motivationFeedbackSection');
  const levelSolvedCount = pool.filter(s => isCompleted(s, state.entries[s.id])).length;

  window.currentSelectedFeedbackEmoji = null;

  function openFeedbackTab() {
    // When feedback section/page opens: Fetch latest feedback from Supabase
    if (user?.id) {
      void fetchUserFeedbackFromSupabase(user.id);
    }
    if (feedbackSection) {
      feedbackSection.hidden = false;
      feedbackSection.style.display = 'block';
      document.querySelectorAll('.feedback-emoji-btn').forEach(btn => {
        btn.style.borderColor = 'rgba(148, 163, 184, 0.26)';
        btn.style.background = 'rgba(22, 33, 64, 0.9)';
        btn.style.boxShadow = 'none';
      });
      if ($('feedbackTextInput')) $('feedbackTextInput').value = '';

      if (nextBtn && clampedScore >= 7) {
        nextBtn.disabled = true;
      }
    }
  }

  if (levelSolvedCount === 20 && !feedbackSubmitted) {
    // End of level 20-question checkpoint: Hide inline quick feedback so mandatory feedback modal handles it
    if (feedbackSection) {
      feedbackSection.hidden = true;
      feedbackSection.style.display = 'none';
    }
  } else if (levelSolvedCount > 0 && levelSolvedCount % 5 === 0 && levelSolvedCount < 20) {
    openFeedbackTab();
  } else if (feedbackSection) {
    feedbackSection.hidden = true;
    feedbackSection.style.display = 'none';
  }

  modal.hidden = false;
}

function selectFeedbackEmoji(emoji, btnEl) {
  window.currentSelectedFeedbackEmoji = emoji;
  document.querySelectorAll('.feedback-emoji-btn').forEach(btn => {
    btn.style.borderColor = 'rgba(148, 163, 184, 0.26)';
    btn.style.background = 'rgba(22, 33, 64, 0.9)';
    btn.style.boxShadow = 'none';
  });
  if (btnEl) {
    btnEl.style.borderColor = '#2dd4bf';
    btnEl.style.background = 'rgba(20, 184, 166, 0.22)';
    btnEl.style.boxShadow = '0 0 0 2px rgba(45, 212, 191, 0.28)';
  }
  const nextBtn = $('nextButton');
  if (nextBtn) {
    nextBtn.disabled = false;
  }
}

let currentMandatoryFeedbackTarget = null;
let currentMandatoryFeedbackEmoji = 'Good Challenge';

function openMandatoryLevelFeedbackModal(domain, level) {
  closeMotivationModal();
  domain = domain || selectedDomain || 'Banking';
  level = level || selectedLevel || 'Beginner';
  currentMandatoryFeedbackTarget = { domain, level };
  currentMandatoryFeedbackEmoji = 'Good Challenge';

  const modal = $('mandatoryFeedbackModal');
  if (!modal) return;

  const nextTarget = getNextProgressionTarget(domain, level);

  if ($('mandatoryFeedbackBadge')) {
    $('mandatoryFeedbackBadge').textContent = `${domain} • ${level} (20/20 Completed)`;
  }
  if ($('mandatoryFeedbackTitle')) {
    $('mandatoryFeedbackTitle').textContent = `🎉 ${domain} — ${level} Completed!`;
  }
  if ($('mandatoryFeedbackSubtitle')) {
    if (level === 'Expert') {
      $('mandatoryFeedbackSubtitle').textContent = nextTarget.type === 'domain'
        ? `Submit your mandatory feedback to complete ${domain} and unlock ${nextTarget.nextDomain}! 🔓`
        : `Submit your mandatory feedback to complete all domains! 🎓`;
    } else {
      $('mandatoryFeedbackSubtitle').textContent = `Submit your mandatory feedback on ${level} Level to unlock ${nextTarget.nextLevel}! 🔓`;
    }
  }
  if ($('submitMandatoryFeedbackBtnText')) {
    if (level === 'Expert') {
      $('submitMandatoryFeedbackBtnText').textContent = nextTarget.type === 'domain'
        ? `Submit Feedback & Unlock ${nextTarget.nextDomain}`
        : `Submit Feedback & Complete All Domains`;
    } else {
      $('submitMandatoryFeedbackBtnText').textContent = `Submit Feedback & Unlock ${nextTarget.nextLevel}`;
    }
  }

  const textarea = $('mandatoryFeedbackText');
  if (textarea) textarea.value = '';
  const errEl = $('mandatoryFeedbackError');
  if (errEl) errEl.style.display = 'none';

  document.querySelectorAll('.mandatory-emoji-btn').forEach(btn => {
    const isDefault = btn.getAttribute('data-emoji') === 'Good Challenge';
    btn.style.borderColor = isDefault ? '#2dd4bf' : 'rgba(148, 163, 184, 0.26)';
    btn.style.background = isDefault ? 'rgba(20, 184, 166, 0.22)' : 'rgba(22, 33, 64, 0.9)';
    btn.style.boxShadow = isDefault ? '0 0 0 2px rgba(45, 212, 191, 0.28)' : 'none';
  });

  modal.hidden = false;
  setTimeout(() => textarea?.focus(), 100);
}

function selectMandatoryFeedbackEmoji(emoji, btnEl) {
  currentMandatoryFeedbackEmoji = emoji;
  document.querySelectorAll('.mandatory-emoji-btn').forEach(btn => {
    btn.style.borderColor = 'rgba(148, 163, 184, 0.26)';
    btn.style.background = 'rgba(22, 33, 64, 0.9)';
    btn.style.boxShadow = 'none';
  });
  if (btnEl) {
    btnEl.style.borderColor = '#2dd4bf';
    btnEl.style.background = 'rgba(20, 184, 166, 0.22)';
    btnEl.style.boxShadow = '0 0 0 2px rgba(45, 212, 191, 0.28)';
  }
}

function onMandatoryFeedbackInput() {
  const errEl = $('mandatoryFeedbackError');
  if (errEl) errEl.style.display = 'none';
}

async function submitMandatoryLevelFeedback() {
  if (!currentMandatoryFeedbackTarget) return;
  const { domain, level } = currentMandatoryFeedbackTarget;
  const textarea = $('mandatoryFeedbackText');
  const feedbackText = (textarea?.value || '').trim();
  const errEl = $('mandatoryFeedbackError');

  if (!feedbackText || feedbackText.length < 2) {
    if (errEl) {
      errEl.textContent = 'Please type your feedback before submitting.';
      errEl.style.display = 'block';
    }
    textarea?.focus();
    return;
  }

  const btn = $('submitMandatoryFeedbackBtn');
  if (btn) btn.disabled = true;

  const learnerName = getLearnerDisplayName(user, currentUsername);
  const emoji = currentMandatoryFeedbackEmoji || 'Good Challenge';
  const now = Date.now();
  const timestamp = new Date(now).toISOString();

  // 1. Save in state.levelFeedback
  state.levelFeedback = state.levelFeedback || {};
  const levelKey = `${domain}_${level}`;
  state.levelFeedback[levelKey] = {
    submittedAt: now,
    text: feedbackText,
    emoji: emoji
  };

  // 2. Save locally
  saveProgress(storage, user?.id, state);

  // 3. Save to Supabase (question_feedback)
  if (client) {
    try {
      await client.from('question_feedback').insert({
        user_id: user?.id || null,
        username: learnerName,
        question_id: `${domain}_${level}_completion`,
        question_title: `${domain} - ${level} Level Completion`,
        domain: domain,
        level: level,
        emoji: emoji,
        feedback_text: feedbackText,
        created_at: timestamp
      });
    } catch (dbErr) {
      console.warn('[D2D Progress] Mandatory feedback Supabase insert notice:', dbErr);
    }
  }

  // 4. Update local userFeedbackList
  if (!Array.isArray(window.userFeedbackList)) {
    window.userFeedbackList = [];
  }
  window.userFeedbackList.unshift({
    user_id: user?.id || null,
    username: learnerName,
    question_id: `${domain}_${level}_completion`,
    question_title: `${domain} - ${level} Level Completion`,
    domain: domain,
    level: level,
    emoji: emoji,
    feedback_text: feedbackText,
    created_at: timestamp
  });
  try {
    localStorage.setItem('cracksql_feedback_history', JSON.stringify(window.userFeedbackList.slice(0, 100)));
  } catch (_) {}
  updateFeedbackUI();

  // 5. Cloud sync
  cloud.request();

  if (btn) btn.disabled = false;

  // 6. Close mandatory feedback modal
  const modal = $('mandatoryFeedbackModal');
  if (modal) modal.hidden = true;

  // 7. Update UI: lock states become active/unlocked
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  updateProgress();

  // 8. Open Level Completion Celebration Modal with unlocked next level / domain!
  openLevelCompletionModal(domain, level);
}

// Supabase = Single Source of Truth for feedback
async function fetchUserFeedbackFromSupabase(userId, force = false) {
  if (!client) return window.userFeedbackList || [];
  const targetUid = userId || user?.id;
  if (!force && Array.isArray(window.userFeedbackList) && window.userFeedbackList.length > 0) {
    if (!targetUid || window.userFeedbackList.every(f => !targetUid || f.user_id === targetUid)) {
      return window.userFeedbackList;
    }
  }
  try {
    let query = client.from('question_feedback').select('*').order('created_at', { ascending: false }).limit(200);
    if (targetUid) {
      query = query.eq('user_id', targetUid);
    }
    const { data, error } = await query;
    if (!error && Array.isArray(data)) {
      window.userFeedbackList = data;
      try {
        localStorage.setItem('cracksql_feedback_history', JSON.stringify(data.slice(0, 100)));
      } catch (_) {}
      updateFeedbackUI();
      return data;
    }
  } catch (err) {
    console.warn('fetchUserFeedbackFromSupabase notice:', err);
  }
  return window.userFeedbackList || [];
}

function updateFeedbackUI() {
  window.dispatchEvent(new CustomEvent('cracksql:feedback-updated', {
    detail: { feedback: window.userFeedbackList || [] }
  }));
}

async function saveSubmittedFeedback() {
  const emoji = window.currentSelectedFeedbackEmoji;
  if (!emoji || !current) return;

  const learnerName = getLearnerDisplayName(user, currentUsername);
  const feedbackText = ($('feedbackTextInput')?.value || '').trim();
  const timestamp = new Date().toISOString();

  const record = {
    user_id: user?.id || null,
    username: learnerName,
    question_id: current.id,
    question_title: current.title,
    domain: current.domain || selectedDomain || 'General SQL',
    level: current.level || selectedLevel || 'Beginner',
    emoji: emoji,
    feedback_text: feedbackText,
    created_at: timestamp
  };

  // 1. Supabase = Single Source of Truth: Save feedback to Supabase
  if (client) {
    try {
      const { data, error } = await client.from('question_feedback').insert(record).select();
      if (!error && data && data[0]) {
        record.id = data[0].id;
      }
    } catch (err) {
      console.warn('Feedback Supabase insert notice:', err);
    }
  }

  // 2. Update local state immediately
  if (!Array.isArray(window.userFeedbackList)) {
    window.userFeedbackList = [];
  }
  window.userFeedbackList.unshift(record);

  // 3. Cache in localStorage
  try {
    localStorage.setItem('cracksql_feedback_history', JSON.stringify(window.userFeedbackList.slice(0, 100)));
  } catch (_) {}

  // 4. Update local UI immediately
  updateFeedbackUI();

  window.currentSelectedFeedbackEmoji = null;
}

function closeMotivationModal() {
  const modal = $('motivationModal');
  if (modal) modal.hidden = true;
}

function handleMotivationRetry() {
  closeMotivationModal();
  const input = $('thinking');
  if (input) {
    input.focus();
  }
}

async function handleMotivationNext() {
  const pool = scenarios.filter(s => s.domain === selectedDomain && s.level === selectedLevel);
  const questionsDone = pool.length > 0 && pool.every(s => isCompleted(s, state.entries[s.id]));
  const feedbackDone = isLevelFeedbackSubmitted(selectedDomain, selectedLevel, state);

  if (questionsDone && !feedbackDone) {
    closeMotivationModal();
    openMandatoryLevelFeedbackModal(selectedDomain, selectedLevel);
    return;
  }

  const feedbackSection = $('motivationFeedbackSection');
  if (feedbackSection && !feedbackSection.hidden && window.currentSelectedFeedbackEmoji) {
    await saveSubmittedFeedback();
  }
  closeMotivationModal();
  nextScenario();
}

function nextScenario() {
  closeMotivationModal();
  const e = entry();
  const effectiveScore = typeof e.score === 'number'
    ? e.score
    : (typeof e.thinkingScore === 'number'
      ? e.thinkingScore
      : (typeof e.assessment?.score === 'number'
        ? e.assessment.score
        : (typeof e.evaluation?.score === 'number' ? e.evaluation.score : 0)));
  const isDone = isCompleted(current, e) || effectiveScore >= 7;
  if (!current || !isDone) {
    return;
  }

  // Paywall check: After Question 5 completed, do not unlock Question 6 for unpaid learner (Admins exempt)
  const completedCount = getCompletedCount();
  if (isSandboxSessionActive() && completedCount >= 5) {
    openSandboxAuthModal();
    return;
  }
  if (completedCount >= 5 && !isPaidUnlocked && !isCurrentUserAdmin) {
    openPaywallModal();
    return;
  }

  const pool = scenarios.filter(s => s.domain === selectedDomain && s.level === selectedLevel);
  if (!pool.length) return;
  const currentIndex = pool.findIndex(s => s.id === current.id);
  let next = null;
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[(currentIndex + i) % pool.length];
    const candidateEntry = state.entries[candidate.id];
    const candidateCompleted = isCompleted(candidate, candidateEntry);
    if (!candidateCompleted) {
      next = candidate;
      break;
    }
  }

  // LEVEL COMPLETION: If all 20 scenarios are completed, DO NOT reset to Question 1!
  // Permanently mark domain/level completed and display the achievement screen.
  if (!next) {
    const allCompleted = pool.every(s => isCompleted(s, state.entries[s.id]));
    if (allCompleted) {
      if (!isLevelFeedbackSubmitted(selectedDomain, selectedLevel, state)) {
        openMandatoryLevelFeedbackModal(selectedDomain, selectedLevel);
        return;
      }
      openLevelCompletionModal(selectedDomain, selectedLevel);
      return;
    }
    next = pool.find(s => !isCompleted(s, state.entries[s.id]));
    if (!next) {
      if (!isLevelFeedbackSubmitted(selectedDomain, selectedLevel, state)) {
        openMandatoryLevelFeedbackModal(selectedDomain, selectedLevel);
        return;
      }
      openLevelCompletionModal(selectedDomain, selectedLevel);
      return;
    }
  }

  current = next;
  renderScenario();
}

function playThinkingScoreSound() {
  try {
    const audio = new Audio('./thinking-chime.mp3');
    audio.volume = 0.65;
    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise.catch(() => {
        playWebAudioChime();
      });
    }
  } catch (_) {
    playWebAudioChime();
  }
}

function playWebAudioChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      ctx.resume();
    }
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(1046.5, ctx.currentTime);
    gain1.gain.setValueAtTime(0.15, ctx.currentTime);
    gain1.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(ctx.currentTime);
    osc1.stop(ctx.currentTime + 0.2);

    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1567.98, ctx.currentTime + 0.12);
    gain2.gain.setValueAtTime(0.2, ctx.currentTime + 0.12);
    gain2.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.55);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(ctx.currentTime + 0.12);
    osc2.stop(ctx.currentTime + 0.6);
  } catch (_) {}
}

function triggerLevelCompletionCelebration() {
  const container = $('levelCompletionSparks');
  if (!container) return;
  const colors = ['#f59e0b', '#2563eb', '#10b981', '#ec4899', '#8b5cf6', '#38bdf8', '#fbbf24'];
  let html = '';
  for (let i = 0; i < 18; i++) {
    const angle = (i / 18) * Math.PI * 2 + (Math.random() * 0.3 - 0.15);
    const dist = 60 + Math.random() * 90;
    const dx = Math.round(Math.cos(angle) * dist);
    const dy = Math.round(Math.sin(angle) * dist - 30);
    const color = colors[i % colors.length];
    const size = 6 + Math.floor(Math.random() * 6);
    html += `<span class="spark-particle" style="--dx:${dx}px; --dy:${dy}px; background:${color}; width:${size}px; height:${size}px;"></span>`;
  }
  container.innerHTML = html;
}

let currentCertificateTarget = null;

function openLevelCompletionModal(domain, level) {
  closeMotivationModal();
  domain = domain || selectedDomain || 'Banking';
  level = level || selectedLevel || 'Beginner';

  // Feedback is mandatory to unlock subsequent levels and complete the level!
  if (!isLevelFeedbackSubmitted(domain, level, state)) {
    openMandatoryLevelFeedbackModal(domain, level);
    return;
  }
  
  const status = checkLevelCompletion(domain, level, scenarios, state);
  const learnerName = getLearnerDisplayName(user, currentUsername);
  
  currentCertificateTarget = {
    domain,
    level,
    userName: learnerName,
    completionDate: status.completionDate || formatCompletionDate(Date.now())
  };

  const modal = $('levelCompletionModal');
  if (!modal) return;

  if ($('levelCompletionBadge')) {
    $('levelCompletionBadge').textContent = `${domain} — ${level}`;
  }
  if ($('levelCompletionTitle')) {
    $('levelCompletionTitle').textContent = `🎉 ${domain} — ${level} Level Completed!`;
  }
  if ($('levelCompletionSubtitle')) {
    $('levelCompletionSubtitle').textContent = `Congratulations! You have successfully completed all 20 scenarios in ${domain} (${level} Level).`;
  }
  if ($('levelCompletionDomainVal')) {
    $('levelCompletionDomainVal').textContent = domain;
  }
  if ($('levelCompletionDateVal')) {
    $('levelCompletionDateVal').textContent = currentCertificateTarget.completionDate;
  }

  triggerLevelCompletionCelebration();

  // Setup Next Level / Next Domain progression buttons
  const navRow = $('levelCompletionNavRow');
  if (navRow) {
    if (level === 'Beginner') {
      navRow.innerHTML = `
        <button class="action primary" style="width:100%;padding:11px;font-size:14px;font-weight:700;" onclick="startNextLevel('${domain}','Intermediate')">
          Start Intermediate Level →
        </button>
      `;
    } else if (level === 'Intermediate') {
      navRow.innerHTML = `
        <button class="action primary" style="width:100%;padding:11px;font-size:14px;font-weight:700;" onclick="startNextLevel('${domain}','Expert')">
          Start Expert Level →
        </button>
      `;
    } else if (level === 'Expert') {
      const allThreeDone = isDomainCompleted(domain, scenarios, state);
      const nextTarget = getNextProgressionTarget(domain, level);

      if (allThreeDone) {
        if (nextTarget.type === 'domain' && nextTarget.nextDomain) {
          navRow.innerHTML = `
            <div style="background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:10px 14px;border-radius:12px;font-size:13.5px;font-weight:700;margin-bottom:8px;">
              🌟 All three levels completed in ${domain}! ${nextTarget.nextDomain} is now unlocked! 🔓
            </div>
            <button class="action primary" style="width:100%;padding:11px;font-size:14px;font-weight:700;" onclick="startNextDomain('${nextTarget.nextDomain}')">
              Start ${nextTarget.nextDomain} (Beginner) →
            </button>
          `;
        } else {
          navRow.innerHTML = `
            <div style="background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:10px 14px;border-radius:12px;font-size:13.5px;font-weight:700;">
              🎓 Fantastic! You have completed all domains and levels!
            </div>
          `;
        }
      } else {
        const remaining = [];
        const begComp = checkLevelCompletion(domain, 'Beginner', scenarios, state).isCompleted;
        const intComp = checkLevelCompletion(domain, 'Intermediate', scenarios, state).isCompleted;
        if (!begComp) remaining.push(`<button class="action secondary" style="flex:1;padding:9px;font-size:13px;" onclick="startNextLevel('${domain}','Beginner')">Start Beginner</button>`);
        if (!intComp) remaining.push(`<button class="action secondary" style="flex:1;padding:9px;font-size:13px;" onclick="startNextLevel('${domain}','Intermediate')">Start Intermediate</button>`);
        navRow.innerHTML = `
          <div style="font-size:12px;color:var(--muted);margin-bottom:6px;">Remaining levels in ${domain}:</div>
          <div style="display:flex;gap:8px;">${remaining.join('')}</div>
        `;
      }
    }
  }

  modal.hidden = false;
}

function closeLevelCompletionModal() {
  const modal = $('levelCompletionModal');
  if (modal) modal.hidden = true;
}

function handleViewCertificateFromAchievement() {
  closeLevelCompletionModal();
  if (currentCertificateTarget) {
    openCertificateModal(currentCertificateTarget);
  }
}

function handleDownloadCertificateFromAchievement() {
  if (currentCertificateTarget) {
    void handleDownloadCertificatePng();
  }
}

async function startNextLevel(domain, level) {
  closeLevelCompletionModal();
  if (!isLevelUnlocked(domain, level, scenarios, state)) {
    onLockedLevelClick(domain, level);
    return;
  }
  selectedDomain = domain;
  selectedLevel = level;
  renderDomainAndLevelPickers();
  await loadScenario();
  await showScreen('practice');
}

async function startNextDomain(domain) {
  closeLevelCompletionModal();
  if (!isDomainUnlocked(domain, scenarios, state)) {
    onLockedDomainClick(domain);
    return;
  }
  selectedDomain = domain;
  selectedLevel = 'Beginner';
  renderDomainAndLevelPickers();
  await loadScenario();
  await showScreen('practice');
}

function handlePracticeAgain() {
  closeLevelCompletionModal();
  // Keep the learner on practice screen preserving earned progress
  showScreen('practice');
}

function openCertificateModal(certData) {
  if (isSandboxSessionActive()) {
    openSandboxAuthModal();
    return;
  }
  if (!user) {
    requestGoogleLogin({
      destination: 'certificate',
      domain: certData?.domain || selectedDomain,
      level: certData?.level || selectedLevel,
      certData: certData || null
    });
    return;
  }
  const targetDomain = certData?.domain || selectedDomain || 'Banking';
  const targetLevel = certData?.level || selectedLevel || 'Beginner';

  const status = checkLevelCompletion(targetDomain, targetLevel, scenarios, state);

  if (!status.isCompleted) {
    console.warn(`Certificate is not eligible for ${targetDomain} (${targetLevel}): ${status.completedCount}/20 completed.`);
    return;
  }

  if (!certData) {
    const learnerName = getLearnerDisplayName(user, currentUsername);
    certData = {
      domain: targetDomain,
      level: targetLevel,
      userName: learnerName,
      completionDate: status.completionDate || formatCompletionDate(Date.now())
    };
  }

  currentCertificateTarget = certData;

  const modal = $('certificateModal');
  if (!modal) return;

  if ($('certModalHeading')) {
    $('certModalHeading').textContent = `Certificate of Completion — ${certData.domain} (${certData.level})`;
  }

  const previewCard = $('certPreviewCard');
  if (previewCard) {
    previewCard.innerHTML = generateCertificateSvg(certData);
  }

  modal.hidden = false;
}

function closeCertificateModal() {
  const modal = $('certificateModal');
  if (modal) modal.hidden = true;
}

async function handleDownloadCertificatePng() {
  if (!currentCertificateTarget) return;
  const btn = $('certDownloadPngBtn');
  const origText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>Generating PNG...</span>';
  }
  try {
    await downloadCertificateImage(currentCertificateTarget);
  } catch (err) {
    console.error('Failed to download certificate image:', err);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origText;
    }
  }
}

function handlePrintCertificatePdf() {
  if (!currentCertificateTarget) return;
  printCertificate(currentCertificateTarget);
}

let instagramDownloadCompleted = false;
let instagramCaptionCopied = false;

let linkedInDownloadCompleted = false;
let linkedInCaptionCopied = false;

function navigateToInstagramSharePage() {
  const certPage = $('certificateModal');
  if (certPage) certPage.hidden = true;
  openInstagramShareModal(currentCertificateTarget);
}

function navigateToLinkedInSharePage() {
  const certPage = $('certificateModal');
  if (certPage) certPage.hidden = true;
  openLinkedInShareModal(currentCertificateTarget);
}

function returnToCertificatePage() {
  closeInstagramShareModal();
  closeLinkedInShareModal();
  if (currentCertificateTarget) {
    openCertificateModal(currentCertificateTarget);
  }
}

function handleCertContinueNextLevel() {
  closeCertificateModal();
  if (!currentCertificateTarget) {
    showScreen('practice');
    return;
  }
  const domain = currentCertificateTarget.domain || selectedDomain || 'Banking';
  const level = currentCertificateTarget.level || selectedLevel || 'Beginner';
  const nextTarget = getNextProgressionTarget(domain, level);

  if (nextTarget.type === 'level' && nextTarget.nextLevel) {
    startNextLevel(domain, nextTarget.nextLevel);
  } else if (nextTarget.type === 'domain' && nextTarget.nextDomain) {
    startNextDomain(nextTarget.nextDomain);
  } else {
    showScreen('practice');
  }
}

function openInstagramShareModal(certData) {
  if (!certData && currentCertificateTarget) {
    certData = currentCertificateTarget;
  }
  if (!certData) {
    const learnerName = getLearnerDisplayName(user, currentUsername);
    const status = checkLevelCompletion(selectedDomain, selectedLevel, scenarios, state);
    certData = {
      domain: selectedDomain || 'Banking',
      level: selectedLevel || 'Beginner',
      userName: learnerName,
      completionDate: status.completionDate || formatCompletionDate(Date.now())
    };
  }
  currentCertificateTarget = certData;

  // Reset 3-step unlock flow states
  instagramDownloadCompleted = false;
  instagramCaptionCopied = false;
  updateInstagramModalStates();

  const previewCard = $('instagramPreviewCard');
  if (previewCard) {
    previewCard.innerHTML = generateInstagramShareSvg(certData);
  }

  const captionBox = $('instagramCaptionBox');
  if (captionBox) {
    captionBox.value = getInstagramShareCaption(certData);
  }

  const modal = $('instagramShareModal');
  if (modal) modal.hidden = false;
}

function closeInstagramShareModal() {
  const modal = $('instagramShareModal');
  if (modal) modal.hidden = true;
}

function updateInstagramModalStates() {
  const btnDownload = $('igDownloadCertBtn');
  const btnCopy = $('igCopyCaptionBtn');
  const btnShare = $('igShareToInstagramBtn');
  const badge1 = $('igStepBadge1');
  const badge2 = $('igStepBadge2');
  const badge3 = $('igStepBadge3');
  const status1 = $('igStepStatus1');
  const status2 = $('igStepStatus2');
  const status3 = $('igStepStatus3');
  const card1 = $('igStepCard1');
  const card2 = $('igStepCard2');
  const card3 = $('igStepCard3');
  const downloadText = $('igDownloadCertBtnText');
  const copyText = $('igCopyCaptionBtnText');
  const shareText = $('igShareToInstagramBtnText');

  // Step 1: Download
  if (btnDownload) {
    btnDownload.disabled = false;
    if (instagramDownloadCompleted) {
      if (downloadText) downloadText.textContent = 'Downloaded ✓ (Download Again)';
      if (status1) { status1.textContent = 'Completed ✓'; status1.style.color = '#86efac'; }
      if (badge1) { badge1.className = 'share-step-badge done'; badge1.textContent = '✓ Step 1'; }
      if (card1) { card1.className = 'share-step-card completed-step'; }
    } else {
      if (downloadText) downloadText.textContent = 'Download Image';
      if (status1) { status1.textContent = 'Ready'; status1.style.color = '#94a3b8'; }
      if (badge1) { badge1.className = 'share-step-badge current'; badge1.textContent = '🟢 Step 1'; }
      if (card1) { card1.className = 'share-step-card active-step'; }
    }
  }

  // Step 2: Copy Caption
  if (btnCopy) {
    if (instagramDownloadCompleted) {
      btnCopy.disabled = false;
      btnCopy.style.background = '#2563eb';
      btnCopy.style.color = '#ffffff';
      btnCopy.style.cursor = 'pointer';
      if (instagramCaptionCopied) {
        if (copyText) copyText.textContent = 'Caption copied ✓';
        if (status2) { status2.textContent = 'Completed ✓'; status2.style.color = '#86efac'; }
        if (badge2) { badge2.className = 'share-step-badge done'; badge2.textContent = '✓ Step 2'; }
        if (card2) { card2.className = 'share-step-card completed-step'; }
      } else {
        if (copyText) copyText.textContent = 'Copy Caption';
        if (status2) { status2.textContent = 'Unlocked'; status2.style.color = '#93c5fd'; }
        if (badge2) { badge2.className = 'share-step-badge current'; badge2.textContent = '🟢 Step 2'; }
        if (card2) { card2.className = 'share-step-card active-step'; }
      }
    } else {
      btnCopy.disabled = true;
      btnCopy.style.background = 'rgba(255, 255, 255, 0.08)';
      btnCopy.style.color = '#64748b';
      btnCopy.style.cursor = 'not-allowed';
      if (copyText) copyText.textContent = 'Copy Caption';
      if (status2) { status2.textContent = 'Locked (Complete Step 1)'; status2.style.color = '#64748b'; }
      if (badge2) { badge2.className = 'share-step-badge'; badge2.textContent = 'Step 2'; }
      if (card2) { card2.className = 'share-step-card'; }
    }
  }

  // Step 3: Open Instagram
  if (btnShare) {
    if (instagramCaptionCopied) {
      btnShare.disabled = false;
      btnShare.style.opacity = '1';
      btnShare.style.cursor = 'pointer';
      btnShare.style.filter = 'none';
      if (shareText) shareText.textContent = 'Open Instagram';
      if (status3) { status3.textContent = 'Ready to Share'; status3.style.color = '#fcb045'; }
      if (badge3) { badge3.className = 'share-step-badge current'; badge3.textContent = '🟢 Step 3'; }
      if (card3) { card3.className = 'share-step-card active-step'; }
    } else {
      btnShare.disabled = true;
      btnShare.style.opacity = '0.45';
      btnShare.style.cursor = 'not-allowed';
      btnShare.style.filter = 'grayscale(0.6)';
      if (shareText) shareText.textContent = 'Open Instagram';
      if (status3) { status3.textContent = 'Locked (Complete Step 2)'; status3.style.color = '#64748b'; }
      if (badge3) { badge3.className = 'share-step-badge'; badge3.textContent = 'Step 3'; }
      if (card3) { card3.className = 'share-step-card'; }
    }
  }
}

async function handleDownloadInstagramImage() {
  if (!currentCertificateTarget) return;
  const btn = $('igDownloadCertBtn');
  const textEl = $('igDownloadCertBtnText');
  const origText = textEl ? textEl.textContent : 'Download Image';
  if (btn) btn.disabled = true;
  if (textEl) textEl.textContent = 'Saving PNG image...';
  try {
    await downloadInstagramShareImage(currentCertificateTarget);
    instagramDownloadCompleted = true;
    updateInstagramModalStates();
  } catch (err) {
    console.error('Failed to download Instagram image:', err);
    alert('Failed to generate Instagram image. Please try again.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleCopyInstagramCaption() {
  if (!instagramDownloadCompleted) return;
  const captionBox = $('instagramCaptionBox');
  if (!captionBox) return;
  try {
    await navigator.clipboard.writeText(captionBox.value);
    instagramCaptionCopied = true;
    updateInstagramModalStates();
  } catch (err) {
    captionBox.select();
    document.execCommand('copy');
    instagramCaptionCopied = true;
    updateInstagramModalStates();
  }
}

async function handleShareToInstagram() {
  if (!instagramCaptionCopied) return;
  try {
    const svgString = generateInstagramShareSvg(currentCertificateTarget);
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1080;
      canvas.height = 1080;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 1080, 1080);
      canvas.toBlob(async (pngBlob) => {
        const file = new File([pngBlob], 'Crack_SQL_Instagram_Certificate.png', { type: 'image/png' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({
              title: 'Crack SQL Certificate',
              text: $('instagramCaptionBox').value,
              files: [file]
            });
            URL.revokeObjectURL(url);
            return;
          } catch (shareErr) {
            if (shareErr.name !== 'AbortError') {
              console.warn('Web share failed:', shareErr);
            }
          }
        }
        URL.revokeObjectURL(url);
        window.open('https://www.instagram.com/', '_blank');
      }, 'image/png');
    };
    img.src = url;
  } catch (err) {
    window.open('https://www.instagram.com/', '_blank');
  }
}

// LinkedIn Dedicated Page Flow
function openLinkedInShareModal(certData) {
  if (!certData && currentCertificateTarget) {
    certData = currentCertificateTarget;
  }
  if (!certData) {
    const learnerName = getLearnerDisplayName(user, currentUsername);
    const status = checkLevelCompletion(selectedDomain, selectedLevel, scenarios, state);
    certData = {
      domain: selectedDomain || 'Banking',
      level: selectedLevel || 'Beginner',
      userName: learnerName,
      completionDate: status.completionDate || formatCompletionDate(Date.now())
    };
  }
  currentCertificateTarget = certData;

  linkedInDownloadCompleted = false;
  linkedInCaptionCopied = false;
  updateLinkedInModalStates();

  const previewCard = $('linkedInPreviewCard');
  if (previewCard) {
    previewCard.innerHTML = generateInstagramShareSvg(certData);
  }

  const captionBox = $('linkedInCaptionBox');
  if (captionBox) {
    captionBox.value = getLinkedInShareCaption(certData);
  }

  const modal = $('linkedInShareModal');
  if (modal) modal.hidden = false;
}

function closeLinkedInShareModal() {
  const modal = $('linkedInShareModal');
  if (modal) modal.hidden = true;
}

function updateLinkedInModalStates() {
  const btnDownload = $('liDownloadCertBtn');
  const btnCopy = $('liCopyCaptionBtn');
  const btnShare = $('liShareToLinkedInBtn');
  const badge1 = $('liStepBadge1');
  const badge2 = $('liStepBadge2');
  const badge3 = $('liStepBadge3');
  const status1 = $('liStepStatus1');
  const status2 = $('liStepStatus2');
  const status3 = $('liStepStatus3');
  const card1 = $('liStepCard1');
  const card2 = $('liStepCard2');
  const card3 = $('liStepCard3');
  const downloadText = $('liDownloadCertBtnText');
  const copyText = $('liCopyCaptionBtnText');
  const shareText = $('liShareToLinkedInBtnText');

  // Step 1: Download
  if (btnDownload) {
    btnDownload.disabled = false;
    if (linkedInDownloadCompleted) {
      if (downloadText) downloadText.textContent = 'Downloaded ✓ (Download Again)';
      if (status1) { status1.textContent = 'Completed ✓'; status1.style.color = '#86efac'; }
      if (badge1) { badge1.className = 'share-step-badge done'; badge1.textContent = '✓ Step 1'; }
      if (card1) { card1.className = 'share-step-card completed-step'; }
    } else {
      if (downloadText) downloadText.textContent = 'Download Image';
      if (status1) { status1.textContent = 'Ready'; status1.style.color = '#94a3b8'; }
      if (badge1) { badge1.className = 'share-step-badge current'; badge1.textContent = '🟢 Step 1'; }
      if (card1) { card1.className = 'share-step-card active-step'; }
    }
  }

  // Step 2: Copy Caption
  if (btnCopy) {
    if (linkedInDownloadCompleted) {
      btnCopy.disabled = false;
      btnCopy.style.background = '#2563eb';
      btnCopy.style.color = '#ffffff';
      btnCopy.style.cursor = 'pointer';
      if (linkedInCaptionCopied) {
        if (copyText) copyText.textContent = 'Caption copied ✓';
        if (status2) { status2.textContent = 'Completed ✓'; status2.style.color = '#86efac'; }
        if (badge2) { badge2.className = 'share-step-badge done'; badge2.textContent = '✓ Step 2'; }
        if (card2) { card2.className = 'share-step-card completed-step'; }
      } else {
        if (copyText) copyText.textContent = 'Copy Caption';
        if (status2) { status2.textContent = 'Unlocked'; status2.style.color = '#93c5fd'; }
        if (badge2) { badge2.className = 'share-step-badge current'; badge2.textContent = '🟢 Step 2'; }
        if (card2) { card2.className = 'share-step-card active-step'; }
      }
    } else {
      btnCopy.disabled = true;
      btnCopy.style.background = 'rgba(255, 255, 255, 0.08)';
      btnCopy.style.color = '#64748b';
      btnCopy.style.cursor = 'not-allowed';
      if (copyText) copyText.textContent = 'Copy Caption';
      if (status2) { status2.textContent = 'Locked (Complete Step 1)'; status2.style.color = '#64748b'; }
      if (badge2) { badge2.className = 'share-step-badge'; badge2.textContent = 'Step 2'; }
      if (card2) { card2.className = 'share-step-card'; }
    }
  }

  // Step 3: Open LinkedIn
  if (btnShare) {
    if (linkedInCaptionCopied) {
      btnShare.disabled = false;
      btnShare.style.opacity = '1';
      btnShare.style.cursor = 'pointer';
      btnShare.style.filter = 'none';
      if (shareText) shareText.textContent = 'Open LinkedIn';
      if (status3) { status3.textContent = 'Ready to Share'; status3.style.color = '#93c5fd'; }
      if (badge3) { badge3.className = 'share-step-badge current'; badge3.textContent = '🟢 Step 3'; }
      if (card3) { card3.className = 'share-step-card active-step'; }
    } else {
      btnShare.disabled = true;
      btnShare.style.opacity = '0.45';
      btnShare.style.cursor = 'not-allowed';
      btnShare.style.filter = 'grayscale(0.6)';
      if (shareText) shareText.textContent = 'Open LinkedIn';
      if (status3) { status3.textContent = 'Locked (Complete Step 2)'; status3.style.color = '#64748b'; }
      if (badge3) { badge3.className = 'share-step-badge'; badge3.textContent = 'Step 3'; }
      if (card3) { card3.className = 'share-step-card'; }
    }
  }
}

async function handleDownloadLinkedInImage() {
  if (!currentCertificateTarget) return;
  const btn = $('liDownloadCertBtn');
  const textEl = $('liDownloadCertBtnText');
  if (btn) btn.disabled = true;
  if (textEl) textEl.textContent = 'Saving PNG image...';
  try {
    await downloadLinkedInShareImage(currentCertificateTarget);
    linkedInDownloadCompleted = true;
    updateLinkedInModalStates();
  } catch (err) {
    console.error('Failed to download LinkedIn image:', err);
    alert('Failed to generate share image. Please try again.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleCopyLinkedInCaption() {
  if (!linkedInDownloadCompleted) return;
  const captionBox = $('linkedInCaptionBox');
  if (!captionBox) return;
  try {
    await navigator.clipboard.writeText(captionBox.value);
    linkedInCaptionCopied = true;
    updateLinkedInModalStates();
  } catch (err) {
    captionBox.select();
    document.execCommand('copy');
    linkedInCaptionCopied = true;
    updateLinkedInModalStates();
  }
}

async function handleShareToLinkedIn() {
  if (!linkedInCaptionCopied) return;
  try {
    const url = 'https://www.linkedin.com/feed/';
    window.open(url, '_blank');
  } catch (err) {
    window.open('https://www.linkedin.com/', '_blank');
  }
}

function handleOpenInstagramWeb() {
  window.open('https://www.instagram.com/', '_blank');
}

let currentActiveScreen = 'home';
const pageScrollPositions = { home: 0, practice: 0 };

async function showScreen(name) {
  if (name === 'profile') {
    openProfileModal();
    return;
  }
  if (name === 'practice' && !selectedDomain) {
    showDomainSelectionWarning();
    name = 'home';
  }
  const isProgress = name === 'progress' || name === 'progressScreen';
  const targetScreen = isProgress ? 'progress' : name;

  if (isSandboxSessionActive() && isProgress) {
    openSandboxAuthModal();
    return;
  }

  if (!user && (name === 'practice' || isProgress)) {
    if (name === 'practice' && isSandboxSessionActive()) {
      // Allow practice in sandbox session
    } else {
      if ($('appMain')) $('appMain').hidden = false;
      if ($('bottomNav')) $('bottomNav').hidden = false;
      requestGoogleLogin({
        destination: isProgress ? 'progressScreen' : 'practice',
        domain: selectedDomain,
        level: selectedLevel,
        scenarioId: current?.id || null
      });
      return;
    }
  }

  closeLoginModal();
  closeProfileDropdown();
  closeNotificationsDropdown();
  if ($('appMain')) $('appMain').hidden = false;
  if ($('bottomNav')) $('bottomNav').hidden = false;

  // Preserve scroll position of current screen before navigating away
  if (currentActiveScreen) {
    pageScrollPositions[currentActiveScreen] = window.scrollY || window.pageYOffset || 0;
  }

  if (name !== 'practice') {
    cleanupScenarioVideo();
  }

  $('home').classList.toggle('active', name === 'home');
  $('practice').classList.toggle('active', name === 'practice');
  $('progressScreen').classList.toggle('active', isProgress);
  if ($('missionMap')) $('missionMap').classList.toggle('active', name === 'missionMap');
  if ($('navHome')) $('navHome').classList.toggle('active', name === 'home');
  if ($('navPractice')) $('navPractice').classList.toggle('active', name === 'practice');
  if ($('navProgress')) $('navProgress').classList.toggle('active', isProgress);
  currentActiveScreen = targetScreen;

  if (isProgress) {
    renderProgressScreen();
  } else if (name === 'practice') {
    if (activeSessionInitPromise) {
      await activeSessionInitPromise;
    }
    if (!current || isCompleted(current, state.entries[current?.id])) {
      if (selectedDomain && selectedLevel) {
        await loadScenario();
      } else {
        showScreen('home');
        return;
      }
    } else {
      renderScenario();
    }
  } else if (name === 'home') {
    clearDomainSelectionWarning(false);
    hideAccessError();
    if ((!selectedDomain || !selectedLevel) && current && current.domain && current.level) {
      if (!selectedDomain) selectedDomain = current.domain;
      if (!selectedLevel) selectedLevel = current.level;
    }
    renderDomainAndLevelPickers();
    renderScenarioCatalog();
    updateStartPracticeUI();
    if (user && client) {
      void initContest(client, user, getCompletedCount(), isCurrentUserAdmin);
    }
  }

  // When the Progress page opens, always scroll to the top.
  // Do NOT force scroll-to-top on Dashboard, Explore, Practice, or any other page.
  // Preserve the current scroll position on other pages (e.g. returning to Practice).
  if (isProgress) {
    window.scrollTo(0, 0);
  } else {
    const savedPos = pageScrollPositions[targetScreen] || 0;
    window.scrollTo(0, savedPos);
    requestAnimationFrame(() => {
      window.scrollTo(0, savedPos);
    });
  }
}
function goHome() { showScreen('home'); }
async function openScenario(id) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    await loadFullScenariosInBackground();
  }
  let target = scenarios.find(s => s.id === id);
  if (!target) return;

  if (!isDomainUnlocked(target.domain, scenarios, state) || !isLevelUnlocked(target.domain, target.level, scenarios, state)) {
    onLockedLevelClick(target.domain, target.level);
    return;
  }

  target = await ensureFullScenario(target);
  current = target;
  selectedDomain = target.domain;
  selectedLevel = target.level;
  renderDomainAndLevelPickers();
  renderScenario();

  if (isSandboxSessionActive()) {
    const isTargetCompleted = isCompleted(target, state.entries[target.id]);
    const completedCount = getCompletedCount();
    if (!isTargetCompleted && completedCount >= 5) {
      openSandboxAuthModal();
      return;
    }
    showScreen('practice');
    return;
  }

  if (!user) {
    state = EMPTY();
    requestGoogleLogin({
      destination: 'practice',
      domain: target.domain,
      level: target.level,
      scenarioId: target.id
    });
    return;
  }

  const isTargetCompleted = isCompleted(target, state.entries[target.id]);
  const completedCount = getCompletedCount();
  if (!isTargetCompleted && completedCount >= 5 && !isPaidUnlocked && !isCurrentUserAdmin) {
    openPaywallModal();
    return;
  }

  showScreen('practice');
}
function showSampleThinking() {
  if (!user || !user.id) {
    requestGoogleLogin({
      destination: 'practice',
      domain: current?.domain || selectedDomain,
      level: current?.level || selectedLevel,
      scenarioId: current?.id || null
    });
    return;
  }
  if (!current) return;
  const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
  $('thinking').value = effective.exampleThinking || effective.pseudo;
  evaluatePlan();
}
function improveLogic() {
  if (!user || !user.id) {
    requestGoogleLogin({
      destination: 'practice',
      domain: current?.domain || selectedDomain,
      level: current?.level || selectedLevel,
      scenarioId: current?.id || null
    });
    return;
  }
  if (!current) return;
  const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
  const currentThinking = $('thinking').value.trim();
  const evaluation = evaluateThinking(effective, { response: currentThinking });
  const unpassed = evaluation.items.filter(i => !i.passed);
  if (unpassed.length === 0) {
    $('assessmentMessage').textContent = 'Your plan already satisfies all rubric criteria! You are ready to write SQL.';
    return;
  }
  const suggestions = [];
  unpassed.forEach(item => {
    if (item.category === 'result') {
      suggestions.push('• Target Goal: We need to ' + effective.question.toLowerCase().replace(/\.$/, '') + '.');
    } else if (item.category === 'data') {
      suggestions.push('• Data Sources: Query the table(s) ' + (effective.requiredTables || effective.tables).join(', ') + '.');
    } else if (item.category === 'approach') {
      suggestions.push('• Logic Step: ' + item.label + '.');
    } else if (item.category === 'check') {
      suggestions.push('• Output Validation: Verify that the output fields and filter conditions match the required logic.');
    }
  });
  let newText = currentThinking;
  if (!newText) {
    newText = suggestions.join('\n\n');
  } else {
    newText += '\n\n-- Suggested Logical Refinements --\n' + suggestions.join('\n');
  }
  $('thinking').value = newText;
  evaluatePlan();
}
function compareExpert() {
  if (!current) return;
  const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
  const userPlan = $('thinking').value.trim() || '(No thinking written yet)';
  $('userThinkingCompare').textContent = userPlan;
  $('expertThinkingCompare').textContent = effective.exampleThinking || effective.pseudo;
  $('expertPseudoCompare').textContent = effective.pseudo;
  const evaluation = evaluateThinking(effective, { response: userPlan });
  $('compareChecklist').innerHTML = evaluation.items.map(item => `
    <div class="compare-item ${item.passed ? 'passed' : 'pending'}">
      <span class="compare-icon">${item.passed ? '✓' : '○'}</span>
      <div style="flex:1">
        <div style="font-weight:700;font-size:13px;">${escapeHtml(item.label)}</div>
        <span class="compare-tag">${escapeHtml(item.category)}</span>
      </div>
    </div>
  `).join('');
  $('compareModal').hidden = false;
}
function closeCompare() { $('compareModal').hidden = true; }

function generateSql() {
  if (!user || !user.id) {
    requestGoogleLogin({
      destination: 'practice',
      domain: current?.domain || selectedDomain,
      level: current?.level || selectedLevel,
      scenarioId: current?.id || null
    });
    return;
  }
  if (!current) return;
  const e = entry();
  const thinkingScore = typeof e.assessment?.score === 'number'
    ? e.assessment.score
    : (typeof e.thinkingScore === 'number' ? e.thinkingScore : 0);
  const unlocked = Boolean(thinkingScore >= 7 || e.completed);
  if (!unlocked) {
    const unlockHint = $('sqlUnlockHint');
    if (unlockHint) {
      unlockHint.textContent = 'Please check your thinking and score at least 7/10 before generating SQL.';
    }
    return;
  }
  const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
  const sql = effective.sql || current.sql || '';
  if ($('learnerSql')) $('learnerSql').value = sql;
  changeEntry({ sql, fiddleFingerprint: null, evaluationFingerprint: null, evaluationResult: null, skill: effective.skill });
  renderSqlEvaluation(null);
  updateSqlEditorView();
  updateGates();
  updateSqlEditorStatus('PostgreSQL • Ready', 'ready');
  const genPanel = $('generatedSqlPanel');
  const genCode = $('generatedSqlCode');
  if (genCode) genCode.textContent = sql;
  if (genPanel) genPanel.hidden = !sql;
  if ($('sqlGate')) {
    $('sqlGate').textContent = '✨ PostgreSQL query generated from plan!';
    $('sqlGate').style.color = '#166534';
  }
  const sec = $('generatedSqlPanel') || $('sqlSection');
  if (sec && typeof sec.scrollIntoView === 'function') {
    sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  if ($('learnerSql')) $('learnerSql').focus();
}

function toggleSchemaSampleCard(btn) {
  if (!btn) return;
  const panelId = btn.getAttribute('aria-controls');
  const card = typeof btn.closest === 'function' ? btn.closest('.schema-card') : null;
  const panel = (panelId && document.getElementById(panelId)) || (card && card.querySelector('.schema-sample-panel'));
  if (!panel) return;
  const willExpand = Boolean(panel.hidden);
  panel.hidden = !willExpand;
  btn.setAttribute('aria-expanded', willExpand ? 'true' : 'false');
  if (card && card.classList) card.classList.toggle('sample-expanded', willExpand);
  const labelEl = typeof btn.querySelector === 'function' ? btn.querySelector('.schema-sample-toggle-label') : null;
  if (labelEl) {
    const countAttr = btn.getAttribute('data-sample-count');
    const countSuffix = countAttr ? ` (${countAttr})` : '';
    labelEl.textContent = (willExpand ? 'Hide sample records' : 'Show sample records') + countSuffix;
  }
}

function useStarterSql() {
  if (!user || !user.id) {
    requestGoogleLogin({
      destination: 'practice',
      domain: current?.domain || selectedDomain,
      level: current?.level || selectedLevel,
      scenarioId: current?.id || null
    });
    return;
  }
  if (!current) return;
  const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
  let starter = '';
  const focusTable = effective.requiredTables?.[0] || effective.tables[0];
  if (/^WITH\b/i.test(effective.sql)) {
    starter = `-- Starter CTE Template\nWITH base_data AS (\n  SELECT *\n  FROM ${focusTable}\n  -- Filter or transform here\n)\nSELECT *\nFROM base_data;\n`;
  } else {
    starter = `-- Starter Query Template\nSELECT \n  -- specify required columns\nFROM ${focusTable}\n${effective.tables.length > 1 ? effective.tables.slice(1).map(t => 'JOIN ' + t + ' ON ...').join('\n') + '\n' : ''}-- WHERE condition\n;\n`;
  }
  $('learnerSql').value = starter;
  changeEntry({ sql: starter, fiddleFingerprint: null, evaluationFingerprint: null, evaluationResult: null, skill: effective.skill });
  renderSqlEvaluation(null);
  updateSqlEditorView();
  updateGates();
  updateSqlEditorStatus('PostgreSQL • Ready', 'ready');
  $('learnerSql').focus();
}

function generateStepSql(scenario) {
  const steps = [];
  const sql = (scenario.sql || '').trim();
  if (/^WITH\b/i.test(sql)) {
    const cteMatches = [...sql.matchAll(/([a-zA-Z0-9_]+)\s+AS\s*\(\s*([\s\S]*?)\s*\)(?:,|$)/gi)];
    if (cteMatches.length > 0) {
      cteMatches.forEach((m, idx) => {
        steps.push({
          title: 'Step ' + (idx + 1) + ': Define CTE ' + m[1],
          code: m[1] + ' AS (\n  ' + m[2].trim() + '\n)'
        });
      });
      const finalSelectMatch = sql.match(/\)\s*(SELECT[\s\S]*;?)$/i);
      if (finalSelectMatch) {
        steps.push({
          title: 'Step ' + (steps.length + 1) + ': Final Output Projection',
          code: finalSelectMatch[1].trim()
        });
      }
    }
  }
  if (steps.length === 0) {
    const tablesStr = scenario.tables.join(', ');
    steps.push({
      title: 'Step 1: Identify Tables & Joins',
      code: '-- Base data sources:\nFROM ' + scenario.tables[0] + (scenario.tables.length > 1 ? '\nJOIN ' + scenario.tables.slice(1).join('\nJOIN ') : '')
    });
    const whereMatch = sql.match(/WHERE\s+([\s\S]*?)(?:GROUP BY|ORDER BY|LIMIT|;|$)/i);
    if (whereMatch) {
      steps.push({
        title: 'Step 2: Filter Conditions',
        code: 'WHERE ' + whereMatch[1].trim()
      });
    }
    const groupMatch = sql.match(/GROUP BY\s+([\s\S]*?)(?:HAVING|ORDER BY|LIMIT|;|$)/i);
    if (groupMatch) {
      const havingMatch = sql.match(/HAVING\s+([\s\S]*?)(?:ORDER BY|LIMIT|;|$)/i);
      steps.push({
        title: 'Step 3: Aggregation & Grouping',
        code: 'GROUP BY ' + groupMatch[1].trim() + (havingMatch ? '\nHAVING ' + havingMatch[1].trim() : '')
      });
    }
    const selectMatch = sql.match(/SELECT\s+([\s\S]*?)\s+FROM/i);
    const orderMatch = sql.match(/ORDER BY\s+([\s\S]*?)(?:LIMIT|;|$)/i);
    const limitMatch = sql.match(/LIMIT\s+(\d+)/i);
    steps.push({
      title: 'Step ' + (steps.length + 1) + ': Select Target Columns & Order',
      code: 'SELECT ' + (selectMatch ? selectMatch[1].trim() : '*') + (orderMatch ? '\nORDER BY ' + orderMatch[1].trim() : '') + (limitMatch ? '\nLIMIT ' + limitMatch[1] : '') + ';'
    });
  }
  return steps;
}

function showStepSql() {
  if (!current) return;
  const steps = generateStepSql(current);
  $('stepSqlList').innerHTML = steps.map(s => `
    <div class="step-card">
      <div class="step-title">${escapeHtml(s.title)}</div>
      <pre class="step-code"><code>${escapeHtml(s.code)}</code></pre>
    </div>
  `).join('');
  $('stepSqlModal').hidden = false;
}
function closeStepSql() { $('stepSqlModal').hidden = true; }

let currentSampleTable = null;
function setSchemaTab(tab) {
  const isSchema = tab !== 'sample';
  if ($('tabSchema')) {
    $('tabSchema').classList.toggle('active', isSchema);
    $('tabSchema').setAttribute('aria-selected', String(isSchema));
  }
  if ($('tabSample')) {
    $('tabSample').classList.toggle('active', !isSchema);
    $('tabSample').setAttribute('aria-selected', String(!isSchema));
  }
  if ($('schemaOverview')) $('schemaOverview').hidden = !isSchema;
  if ($('sampleDataView')) $('sampleDataView').hidden = isSchema;
  const hintTextEl = $('schemaSubtabsHintText');
  if (hintTextEl) {
    hintTextEl.textContent = isSchema
      ? 'Select a table to inspect columns or view sample records.'
      : 'Viewing sample records for the selected table.';
  }
  if (!isSchema) renderSampleDataView();
}

function selectSchemaTableCard(tableName, event) {
  if (event && event.target && typeof event.target.closest === 'function') {
    if (event.target.closest('.schema-sample-toggle')) return;
  }
  currentSampleTable = tableName;
  renderSelectedSchemaDetail(tableName, 'schema');
}

function viewSelectedTableSampleData(tableName) {
  if (tableName) currentSampleTable = tableName;
  renderSelectedSchemaDetail(currentSampleTable, 'sample');
}

function switchTableDetailMode(mode) {
  renderSelectedSchemaDetail(currentSampleTable, mode === 'sample' ? 'sample' : 'schema');
}

function syncInteractiveSchemaSelection() {
  if (currentSampleTable) {
    renderSelectedSchemaDetail(currentSampleTable, 'schema');
  }
}

function renderSampleDataView() {
  const container = $('sampleDataView');
  if (!container || !current) return;
  const sampleSql = data?.assets?.[current.domain]?.sample || DOMAIN_SCHEMA_ASSETS[current.domain]?.sample || '';
  const parsed = parseSampleRecords(sampleSql);
  const allTableNames = Object.keys(parsed).sort();
  const scenarioTables = Array.isArray(current.tables) && current.tables.length > 0
    ? current.tables.filter(t => allTableNames.includes(t))
    : [];
  const tableNames = scenarioTables.length > 0
    ? [...scenarioTables, ...allTableNames.filter(t => !scenarioTables.includes(t))]
    : allTableNames;
  if (tableNames.length === 0) {
    container.innerHTML = '<p class="small muted">No sample data available for this scenario.</p>';
    return;
  }
  if (!currentSampleTable || !tableNames.includes(currentSampleTable)) {
    currentSampleTable = tableNames[0] || null;
  }
  const tData = currentSampleTable ? parsed[currentSampleTable] : null;

  container.innerHTML = `
    <div class="sample-view-top-bar">
      <div class="sample-table-tabs">
        ${tableNames.map(t => `
          <button type="button" class="sample-tab ${t === currentSampleTable ? 'active' : ''}" onclick="selectSampleTable('${t}')">
            ${escapeHtml(t)}
          </button>
        `).join('')}
      </div>
      <button type="button" class="schema-detail-mode-pill" onclick="setSchemaTab('schema')">
        ← Back to Schema Overview
      </button>
    </div>
    ${tData ? `
      <div class="table-scroll">
        <table class="sample-table">
          <thead>
            <tr>${tData.cols.map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr>
          </thead>
          <tbody>
            ${tData.rows.slice(0, 10).map(r => `
              <tr>${r.map(v => `<td>${escapeHtml(v)}</td>`).join('')}</tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      ${tData.rows.length > 10 ? `<div class="small muted" style="margin-top:6px;">Showing first 10 of ${tData.rows.length} rows</div>` : ''}
    ` : `
      <div class="small muted" style="padding:14px; background:rgba(15, 23, 42, 0.55); border:1px dashed rgba(148, 163, 184, 0.25); border-radius:10px; text-align:center;">
        Click any table name above to view its sample data.
      </div>
    `}
  `;
}

function selectSampleTable(table) {
  currentSampleTable = table;
  renderSampleDataView();
  renderSelectedSchemaDetail(table, 'schema');
}

let scenarioSearchQuery = '';
function filterScenarioSearch(q) {
  scenarioSearchQuery = q.toLowerCase().trim();
  renderScenarioCatalog();
}

function renderScenarioCatalog() {
  const section = $('scenarioCatalogSection');
  const container = $('scenarioCatalog');
  if (!container) return;

  const hasSelection = Boolean((selectedDomain && selectedLevel) || scenarioSearchQuery);
  if (section) {
    section.hidden = !hasSelection;
    section.style.display = hasSelection ? 'block' : 'none';
  }

  const begBtn = $('catalogLevelBeginnerBtn');
  const intBtn = $('catalogLevelIntermediateBtn');
  const expBtn = $('catalogLevelExpertBtn');
  [
    [begBtn, 'Beginner'],
    [intBtn, 'Intermediate'],
    [expBtn, 'Expert']
  ].forEach(([btn, lvl]) => {
    if (!btn) return;
    const isActive = (selectedLevel === lvl);
    btn.style.background = isActive ? 'rgba(34, 211, 238, 0.2)' : 'rgba(15, 23, 42, 0.75)';
    btn.style.borderColor = isActive ? '#22d3ee' : 'rgba(56, 189, 248, 0.35)';
    btn.style.color = isActive ? '#67e8f9' : '#cbd5e1';
  });

  let list = [];
  if (scenarioSearchQuery) {
    list = scenarios.filter(s => 
      s.id.toLowerCase().includes(scenarioSearchQuery) ||
      s.question.toLowerCase().includes(scenarioSearchQuery) ||
      s.domain.toLowerCase().includes(scenarioSearchQuery) ||
      s.level.toLowerCase().includes(scenarioSearchQuery)
    );
    if ($('catalogTitle')) $('catalogTitle').textContent = `Search: "${scenarioSearchQuery}" (${list.length} matches)`;
  } else if (selectedDomain && selectedLevel) {
    list = scenarios.filter(s => s.domain === selectedDomain && s.level === selectedLevel);
    if ($('catalogTitle')) $('catalogTitle').textContent = `${selectedDomain} • ${selectedLevel} (${list.length} exercises)`;
  } else {
    if ($('catalogTitle')) {
      $('catalogTitle').textContent = currentDomainTrack === 'core'
        ? 'Explore 4 Core Domains (Pick Domain & Level above)'
        : 'Explore All Scenarios (Pick Domain & Level above)';
    }
    const baseList = currentDomainTrack === 'core'
      ? scenarios.filter(s => CORE_DOMAINS.includes(s.domain))
      : scenarios;
    list = baseList.slice(0, 8);
  }
  
  if (list.length === 0) {
    if (!fullScenariosLoaded && fullScenariosPromise) {
      container.innerHTML = '<div class="hint">Loading scenarios…</div>';
      return;
    }
    if (scenarioCatalogError) {
      container.innerHTML = '<div class="hint">Could not load scenarios. <button type="button" class="action secondary sm" onclick="retryLoadScenarioCatalog()">Retry</button></div>';
      return;
    }
    container.innerHTML = '<div class="hint">No matching scenarios found.</div>';
    return;
  }
  
  container.innerHTML = list.slice(0, 50).map(s => {
    const e = state.entries[s.id] || {};
    const effective = getEffectiveScenario(s, user?.id || 'guest_user', state);
    const completed = isCompleted(s, e);
    const attempted = isAttempted(s, e);
    const isCurrent = current && current.id === s.id;
    const totalCompleted = getCompletedCount();
    const isLocked = !completed && totalCompleted >= 5 && !isPaidUnlocked && !isCurrentUserAdmin;
    let badgeClass = 'status-pill not-started';
    let badgeText = 'Not started';
    if (isLocked) {
      badgeClass = 'status-pill warn';
      badgeText = `${uiSvgIcon('lock', 11, 'margin-right:3px;')}Unlock (₹49)`;
    } else if (completed) {
      badgeClass = 'status-pill verified';
      badgeText = '✓ Completed';
    } else if (attempted) {
      badgeClass = 'status-pill thinking';
      badgeText = (typeof e.assessment?.score === 'number') ? `Attempted (${e.assessment.score}/10)` : 'In Progress';
    } else if (e.sql && String(e.sql).trim()) {
      badgeClass = 'status-pill draft';
      badgeText = `${uiSvgIcon('edit', 11, 'margin-right:3px;')}Draft`;
    }
    return `
      <div class="catalog-item ${isCurrent ? 'active' : ''}" onclick="openScenario('${s.id}')">
        <div class="catalog-item-header">
          <span class="catalog-id">${s.id}</span>
          <span class="catalog-domain-tag">${s.domain} • ${s.level}${effective.skill ? ' • ' + effective.skill : ''}</span>
          <span class="${badgeClass}">${badgeText}</span>
        </div>
        <div class="catalog-question">${escapeHtml(effective.question)}</div>
      </div>
    `;
  }).join('');
}

function renderProgressScreen() {
  if (!scenarios.length) return;
  const trackScenarios = (currentDomainTrack === 'core')
    ? scenarios.filter(s => CORE_DOMAINS.includes(s.domain))
    : scenarios;
  
  const totalQuestions = trackScenarios.length;
  const completedCount = trackScenarios.filter(s => isCompleted(s, state.entries[s.id])).length;
  const inProgressCount = trackScenarios.filter(s => isAttempted(s, state.entries[s.id]) && !isCompleted(s, state.entries[s.id])).length;
  const completionPct = totalQuestions > 0 ? Math.round((completedCount / totalQuestions) * 100) : 0;

  let totalScore = 0, countWithScore = 0;
  for (const s of trackScenarios) {
    const e = state.entries[s.id];
    if (e?.assessment?.score !== undefined && typeof e.assessment.score === 'number') {
      totalScore += e.assessment.score;
      countWithScore++;
    }
  }
  const avgScore = countWithScore ? (totalScore / countWithScore).toFixed(1) : '0.0';

  if ($('progressTrackSubtitle')) {
    const trackTitle = currentDomainTrack === 'core' 
      ? '4 Core Domains Track (240 questions)' 
      : 'All Domains Track (420 questions)';
    $('progressTrackSubtitle').textContent = `${trackTitle} • ${completedCount} Completed • ${inProgressCount} In Progress`;
  }
  if ($('progressTotalQuestions')) $('progressTotalQuestions').textContent = String(totalQuestions);
  if ($('progressCompletedQuestions')) $('progressCompletedQuestions').textContent = String(completedCount);
  if ($('progressCompletionPct')) $('progressCompletionPct').textContent = `${completionPct}%`;
  if ($('progressAvgThinkingScore')) $('progressAvgThinkingScore').textContent = `${avgScore} / 10`;

  // Domain-wise completed questions across all 7 domains
  const targetDomains = [
    { name: 'Banking', icon: '🏦', color: '#38bdf8' },
    { name: 'Healthcare', icon: '🏥', color: '#fb7185' },
    { name: 'Insurance', icon: '🛡️', color: '#c084fc' },
    { name: 'Retail', icon: '🛒', color: '#fbbf24' },
    { name: 'Capital Markets', icon: '📈', color: '#34d399' },
    { name: 'Semiconductor', icon: '🔬', color: '#22d3ee' },
    { name: 'Education', icon: '🎓', color: '#818cf8' }
  ];

  const domainCounts = targetDomains.map(d => {
    const dScenarios = scenarios.filter(s => s.domain === d.name);
    const count = dScenarios.filter(s => isCompleted(s, state.entries[s.id])).length;
    return { ...d, count, total: dScenarios.length };
  });

  const sumDomainCompleted = domainCounts.reduce((acc, cur) => acc + cur.count, 0);

  const container = $('domainChartContent');
  if (container) {
    const size = 140;
    const r = 50;
    const cx = size / 2;
    const cy = size / 2;
    const circumference = 2 * Math.PI * r;

    let slicesSvg = '';
    if (sumDomainCompleted === 0) {
      slicesSvg = `
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(148, 163, 184, 0.2)" stroke-width="16" />
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="20" font-weight="900" fill="#94a3b8">0</text>
        <text x="${cx}" y="${cy + 15}" text-anchor="middle" font-size="11" font-weight="700" fill="#94a3b8">Completed</text>
      `;
    } else {
      let accumulatedOffset = 0;
      const paths = domainCounts.map(d => {
        if (d.count === 0) return '';
        const sliceLength = (d.count / sumDomainCompleted) * circumference;
        const offset = -accumulatedOffset;
        accumulatedOffset += sliceLength;
        return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${d.color}" stroke-width="16" stroke-dasharray="${sliceLength.toFixed(2)} ${(circumference - sliceLength).toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" />`;
      }).filter(Boolean);

      slicesSvg = `
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(148, 163, 184, 0.18)" stroke-width="16" />
        <g transform="rotate(-90 ${cx} ${cy})">
          ${paths.join('')}
        </g>
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="22" font-weight="900" fill="#f8fafc">${sumDomainCompleted}</text>
        <text x="${cx}" y="${cy + 15}" text-anchor="middle" font-size="11" font-weight="700" fill="#94a3b8">Completed</text>
      `;
    }

    const legendHtml = domainCounts.map(d => `
      <div class="domain-legend-row">
        <div class="domain-legend-left">
          <span class="domain-color-dot" style="background:${d.color};"></span>
          <span>${d.icon} <b>${d.name}</b></span>
        </div>
        <div class="domain-legend-count"><b>${d.count}</b> completed</div>
      </div>
    `).join('');

    container.innerHTML = `
      <div class="donut-chart-box" style="flex-shrink:0;">
        <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="Domain completion chart">
          ${slicesSvg}
        </svg>
      </div>
      <div class="domain-legend-list">
        ${legendHtml}
      </div>
    `;
  }

  renderCertificatesSection();
}

let currentCertFilter = 'all';

function filterAllCertificatesModal(filter) {
  currentCertFilter = filter;
  if ($('certFilterAll')) $('certFilterAll').classList.toggle('active', filter === 'all');
  if ($('certFilterEarned')) $('certFilterEarned').classList.toggle('active', filter === 'earned');
  if ($('certFilterLocked')) $('certFilterLocked').classList.toggle('active', filter === 'locked');
  renderCertificatesSection();
}

async function refreshAuthoritativeProgress() {
  if (!user || !client) return;
  try {
    const userId = user.id;

    let serverResetAt = 0;
    try {
      const { data: ssRow } = await client
        .from('system_settings')
        .select('value')
        .eq('key', 'global_progress_reset')
        .maybeSingle();
      if (ssRow?.value) {
        const val = typeof ssRow.value === 'object' ? ssRow.value : (typeof ssRow.value === 'string' && ssRow.value.startsWith('{') ? JSON.parse(ssRow.value) : { resetAt: Number(ssRow.value) });
        serverResetAt = Number(val.resetAt || val.timestamp || val.value || val) || 0;
      }
    } catch (ssEx) {
      console.warn('[D2D Progress] system_settings check notice:', ssEx);
    }

    const [lpRes, progRes, qfRes] = await Promise.all([
      client.from('learning_progress').select('state, updated_at').eq('user_id', userId).maybeSingle(),
      client.from('progress').select('scenario_id, completed_at').eq('user_id', userId),
      client.from('question_feedback').select('domain, level, created_at, feedback_text, emoji').eq('user_id', userId)
    ]);

    let workingState = state ? structuredClone(state) : EMPTY();

    if (serverResetAt > 0) {
      workingState.resetAt = Math.max(workingState.resetAt || 0, serverResetAt);
      for (const [sId, entry] of Object.entries(workingState.entries)) {
        if (entry.updatedAt <= serverResetAt) {
          delete workingState.entries[sId];
        }
      }
    }

    if (lpRes?.data?.state) {
      const cloudState = sanitize(lpRes.data.state, ids);
      if (serverResetAt > 0) {
        cloudState.resetAt = Math.max(cloudState.resetAt || 0, serverResetAt);
        for (const [sId, entry] of Object.entries(cloudState.entries)) {
          if (entry.updatedAt <= serverResetAt) {
            delete cloudState.entries[sId];
          }
        }
      }
      workingState = mergeProgress(cloudState, workingState, ids);
    }

    if (qfRes?.data && Array.isArray(qfRes.data)) {
      workingState.levelFeedback = workingState.levelFeedback || {};
      for (const item of qfRes.data) {
        if (item.domain && item.level) {
          const key = `${item.domain}_${item.level}`;
          if (!workingState.levelFeedback[key]) {
            workingState.levelFeedback[key] = {
              submittedAt: new Date(item.created_at).getTime() || Date.now(),
              text: item.feedback_text || '',
              emoji: item.emoji || ''
            };
          }
        }
      }
    }

    if (progRes?.data && Array.isArray(progRes.data)) {
      const confirmedSet = new Set();
      for (const r of progRes.data) {
        if (serverResetAt > 0) {
          const completedTime = r.completed_at ? new Date(r.completed_at).getTime() : 0;
          if (!completedTime || completedTime <= serverResetAt) continue;
        }
        confirmedSet.add(r.scenario_id);
      }
      authoritativeCompletedCount = Math.max(authoritativeCompletedCount, confirmedSet.size);

      for (const sId of confirmedSet) {
        if (!workingState.entries[sId]) {
          workingState.entries[sId] = {
            thinking: { response: '' },
            sql: '',
            status: 'completed',
            completed: true,
            attempts: 1,
            assessment: { score: 10, ready: true },
            updatedAt: Date.now()
          };
        } else {
          workingState.entries[sId].completed = true;
          workingState.entries[sId].status = 'completed';
          if (!workingState.entries[sId].assessment || typeof workingState.entries[sId].assessment.score !== 'number' || workingState.entries[sId].assessment.score < 7) {
            workingState.entries[sId].assessment = {
              ...(workingState.entries[sId].assessment || {}),
              score: 10,
              ready: true
            };
          }
        }
      }
    }

    saveProgress(storage, userId, workingState);
    state = workingState;
  } catch (err) {
    console.warn('[D2D Progress] refreshAuthoritativeProgress notice:', err);
  }
}

async function openAllCertificatesModal() {
  if (isSandboxSessionActive()) {
    openSandboxAuthModal();
    return;
  }
  if (!user) {
    requestGoogleLogin({
      destination: 'certificates',
      domain: selectedDomain,
      level: selectedLevel
    });
    return;
  }
  renderCertificatesSection();
  const modal = $('allCertificatesModal');
  if (modal) modal.hidden = false;
  if (activeSessionInitPromise) {
    await activeSessionInitPromise;
    renderCertificatesSection();
  } else if (user && client) {
    await refreshAuthoritativeProgress();
    renderCertificatesSection();
  }
}

function closeAllCertificatesModal() {
  const modal = $('allCertificatesModal');
  if (modal) modal.hidden = true;
}

function renderCertificatesSection() {
  const allCerts = getAllCertificatesStatus(scenarios, state, user, currentUsername);
  const earnedCerts = allCerts.filter(c => c.isCompleted);

  const badgeText = `${earnedCerts.length} / 21 Earned`;
  if ($('earnedCertificatesBadge')) {
    $('earnedCertificatesBadge').textContent = badgeText;
  }
  if ($('allCertsModalEarnedBadge')) {
    $('allCertsModalEarnedBadge').textContent = badgeText;
  }
  if ($('modalProfileCertificates')) {
    $('modalProfileCertificates').textContent = badgeText;
  }

  const grid = $('certificatesGrid');
  if (!grid) return;

  let filtered = allCerts;
  if (currentCertFilter === 'earned') {
    filtered = allCerts.filter(c => c.isCompleted);
  } else if (currentCertFilter === 'locked') {
    filtered = allCerts.filter(c => !c.isCompleted);
  }

  if (filtered.length === 0) {
    grid.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 32px 16px; color: var(--muted); background: rgba(9, 17, 34, 0.78); border: 1px dashed rgba(148, 163, 184, 0.28); border-radius: 16px;">
        <div style="margin-bottom: 10px; color: ${currentCertFilter === 'earned' ? '#f59e0b' : '#94a3b8'};">${uiSvgIcon(currentCertFilter === 'earned' ? 'trophy' : 'lock', 28)}</div>
        <div style="font-weight: 700; font-size: 14px; color: var(--ink);">
          ${currentCertFilter === 'earned' ? 'No certificates earned yet.' : 'All 21 certificates earned!'}
        </div>
        <div style="font-size: 12px; margin-top: 4px;">
          ${currentCertFilter === 'earned' ? 'Complete 20 scenarios in any domain and level to claim your first certificate.' : 'Great job mastering all 7 domains and 3 levels!'}
        </div>
      </div>
    `;
    return;
  }

  grid.innerHTML = filtered.map(c => {
    const isEarned = c.isCompleted;
    const isUnlocked = c.isUnlocked;
    const isLocked = !isEarned && !isUnlocked;
    const isInProgress = !isEarned && isUnlocked && c.completedCount > 0;
    const isNotStarted = !isEarned && isUnlocked && c.completedCount === 0;

    let cardClass = 'cert-card-item';
    let icon = uiSvgIcon('target', 16);
    let statusBadgeHtml = '';
    let statusText = '';
    let actions = '';

    if (isEarned) {
      cardClass = 'cert-card-item earned';
      icon = uiSvgIcon('trophy', 16, 'color:#f59e0b;');
      statusBadgeHtml = `<span style="font-size: 11px; font-weight: 800; padding: 2px 8px; border-radius: 999px; background: #dcfce7; color: #15803d; border: 1px solid #bbf7d0;">✓ Earned</span>`;
      statusText = `Completed 20/20 • Awarded ${c.completionDate}`;
      actions = `
        <button class="action primary sm" style="padding:6px 12px;font-size:12px;font-weight:700;" onclick="closeAllCertificatesModal(); viewCertificate('${c.domain}','${c.level}','${c.completionDate}')">
          View Certificate
        </button>
        <button class="action secondary sm" style="padding:6px 10px;font-size:12px;display:inline-flex;align-items:center;gap:4px;" onclick="downloadCertificateDirect('${c.domain}','${c.level}','${c.completionDate}')" title="Download High-Res PNG">
          ${uiSvgIcon('download', 13)}<span>Download</span>
        </button>
      `;
    } else if (isLocked) {
      cardClass = 'cert-card-item locked';
      icon = uiSvgIcon('lock', 16, 'color:#94a3b8;');
      statusBadgeHtml = `<span style="display:inline-flex;align-items:center;gap:4px;font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: rgba(15, 23, 42, 0.85); color: #94a3b8; border: 1px solid rgba(148, 163, 184, 0.24);">${uiSvgIcon('lock', 11)} Locked</span>`;
      if (c.level === 'Intermediate') {
        statusText = 'Complete Beginner (20/20) + Feedback to Unlock';
      } else if (c.level === 'Expert') {
        statusText = 'Complete Intermediate (20/20) + Feedback to Unlock';
      } else {
        statusText = 'Complete previous domain to unlock';
      }
      actions = `
        <button class="ghost-btn-sm" style="display:inline-flex;align-items:center;gap:5px;padding:6px 12px;font-size:12px;color:#94a3b8;font-weight:700;border:1px solid rgba(148,163,184,0.24);background:rgba(9,17,34,0.75);" onclick="closeAllCertificatesModal(); practiceDomainAndLevel('${c.domain}','${c.level}')">
          ${uiSvgIcon('lock', 12)}<span>Locked • View Requirement</span>
        </button>
      `;
    } else if (isInProgress) {
      cardClass = 'cert-card-item in-progress';
      icon = uiSvgIcon('bolt', 16, 'color:#0ea5e9;');
      statusBadgeHtml = `<span style="font-size: 11px; font-weight: 800; padding: 2px 8px; border-radius: 999px; background: rgba(212, 175, 55, 0.18); color: #fbbf24; border: 1px solid rgba(212, 175, 55, 0.42);">In Progress (${c.completedCount}/20)</span>`;
      statusText = `${c.completedCount} / 20 Scenarios Solved`;
      actions = `
        <button class="ghost-btn-sm" style="padding:6px 12px;font-size:12px;color:#5eead4;font-weight:700;" onclick="closeAllCertificatesModal(); practiceDomainAndLevel('${c.domain}','${c.level}')">
          Continue Practice →
        </button>
      `;
    } else {
      cardClass = 'cert-card-item';
      icon = uiSvgIcon('target', 16, 'color:#9ca3af;');
      statusBadgeHtml = `<span style="font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: rgba(15, 23, 42, 0.85); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.24);">Not Started (0/20)</span>`;
      statusText = `0 / 20 Scenarios Solved • Unlocked`;
      actions = `
        <button class="ghost-btn-sm" style="padding:6px 12px;font-size:12px;color:#5eead4;font-weight:700;" onclick="closeAllCertificatesModal(); practiceDomainAndLevel('${c.domain}','${c.level}')">
          Start Practice →
        </button>
      `;
    }

    const pct = Math.round((c.completedCount / 20) * 100);

    return `
      <div class="${cardClass}">
        <div class="cert-card-header">
          <div>
            <div class="cert-card-domain" style="display:flex;align-items:center;gap:6px;">
              <span>${icon}</span>
              <span>${escapeHtml(c.domain)}</span>
            </div>
            <div class="cert-card-status" style="margin-top:2px;">${statusText}</div>
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
            <span class="cert-card-level-badge">${c.level}</span>
            ${statusBadgeHtml}
          </div>
        </div>

        ${!isEarned && !isLocked ? `
          <div style="margin-top: 6px; margin-bottom: 4px;">
            <div class="progress-track" style="height: 5px;">
              <div class="progress-fill" style="width: ${pct}%;"></div>
            </div>
          </div>
        ` : ''}

        <div class="cert-card-actions" style="margin-top: auto; padding-top: 6px;">
          ${actions}
        </div>
      </div>
    `;
  }).join('');
}

function filterProgressDomain() {}
function filterProgressStatus() {}
function filterProgressSearch() {}

async function practiceDomain(domain) {
  if (!isDomainUnlocked(domain, scenarios, state)) {
    onLockedDomainClick(domain);
    return;
  }
  selectedDomain = domain;
  if (!isLevelUnlocked(domain, selectedLevel, scenarios, state)) {
    selectedLevel = getFirstUnlockedLevel(domain, scenarios, state);
  }
  renderDomainAndLevelPickers();
  await loadScenario();
  await showScreen('practice');
}

function openOnboarding() {
  const o = $('onboarding');
  if (o) o.style.display = 'flex';
}
function closeOnboarding() {
  try { storage.setItem('crack_sql_onboard_seen', '1'); } catch {}
  const o = $('onboarding');
  if (o) o.style.display = 'none';
}
function dismissSplashScreen() {
  const s = $('splashScreen');
  if (s && !s.classList.contains('hide')) {
    s.classList.add('hide');
    setTimeout(() => { s.style.display = 'none'; }, 250);
  }
}

function initAppChrome() {
  // Dismiss splash overlay as soon as DOM and shell are mounted
  requestAnimationFrame(() => {
    setTimeout(dismissSplashScreen, 50);
  });
}
async function copy(text, label = 'Content') {
  try {
    await navigator.clipboard.writeText(text);
    if ($('sqlGate')) {
      $('sqlGate').textContent = `✓ ${label} copied to clipboard! Ready to paste into DB Fiddle.`;
      $('sqlGate').style.color = '#0369a1';
    }
  } catch {
    $('manualCopy').hidden = false;
    $('copyText').value = text;
    $('copyText').focus();
    $('copyText').select();
  }
}

function copySetup() {
  if (!current) return;
  const setup = (data.assets[current.domain]?.schema || '') + '\n\n' + (data.assets[current.domain]?.sample || '');
  void copy(setup, 'Schema and sample data');
}

function copyQuery() {
  if (!current) return;
  const sql = ($('learnerSql')?.value || entry().sql || current.sql || '').trim();
  if (!sql) {
    if ($('sqlGate')) {
      $('sqlGate').textContent = 'No SQL query found. Type your query first.';
      $('sqlGate').style.color = 'var(--warn)';
    }
    return;
  }
  void copy(sql, 'SQL query');
}

function copyAllScripts() {
  if (!current) return;
  const setup = (data.assets[current.domain]?.schema || '') + '\n\n' + (data.assets[current.domain]?.sample || '');
  const sql = ($('learnerSql')?.value || entry().sql || current.sql || '').trim();
  const all = `-- =========================================\n-- POSTGRESQL SCHEMA + SAMPLE DATA\n-- =========================================\n${setup}\n\n-- =========================================\n-- YOUR SQL QUERY\n-- =========================================\n${sql || current.sql};\n`;
  void copy(all, 'All scripts (Schema + Sample data + SQL)');
}

function runDbFiddle() {
  copyAllScripts();
}

function copySqlAndOpenFiddle() {
  copyLearnerSql();
}

async function evaluateSql() {
  if (!user || !user.id) {
    if (!isSandboxSessionActive()) {
      requestGoogleLogin({
        destination: 'practice',
        domain: current?.domain || selectedDomain,
        level: current?.level || selectedLevel,
        scenarioId: current?.id || null
      });
      return;
    }
  }
  const e = entry();
  const sql = (e.sql || $('learnerSql')?.value || '').trim();
  if (!current) return;
  if (!sql) {
    if ($('sqlGate')) {
      $('sqlGate').textContent = 'Please enter or generate a SQL query before checking.';
      $('sqlGate').style.color = 'var(--warn)';
    }
    return;
  }
  if (sqlEngineManager.isBusy()) {
    return;
  }

  updateGates();
  try {
    const targetScenarioId = current.id;
    const effective = getEffectiveScenario(current, user?.id || 'guest_user', state);
    const result = await sqlEngineManager.evaluate(effective, data.assets[effective.domain], sql);

    // If scenario changed while awaiting, don't update entry of old scenario
    if (!current || current.id !== targetScenarioId) return;

    const fingerprint = workFingerprint(entry());
    changeEntry({
      evaluationFingerprint: result.passed ? fingerprint : null,
      evaluationResult: result,
      evaluationAt: Date.now(),
      attempts: (entry().attempts || 0) + 1,
      skill: effective.skill
    });
    recordSkillAttempt(state, effective, !!result.passed);
    renderSqlEvaluation(result);
  } catch (error) {
    const detail = error?.message ? ` (${error.message})` : '';
    renderSqlEvaluation({
      passed: false,
      kind: 'engine',
      message: `The local SQL engine encountered an error${detail}. Click "Reset SQL" or retry.`
    });
    console.error('SQL Engine execution failure:', error);
  } finally {
    updateGates();
  }
}
function resetProgress() {
  if(!confirm('Reset progress for '+(user?'this signed-in account':'this guest profile')+'? Other accounts will not be changed.'))return;
  const resetAt=nextTimestamp(state);state={...EMPTY(),resetAt};persist();updateProgress();
  if(current)renderScenario();
}
function importOldHistory() {
  if(!confirm('Earlier device history may belong to someone else. Import it into this profile only as “answer viewed”, without awarding thinking or SQL completion?'))return;
  let old;try{old=JSON.parse(storage.getItem('crackSqlProgress'));}catch{old=[];}
  state=importLegacy(old,state,data.aliases,ids);persist();updateProgress();if(current)renderScenario();
}
function importGuestProgress() {
  if(!user||!confirm('Import this device’s guest practice into your signed-in account?'))return;
  const guest=readProgress(storage,null,ids);
  // Explicit imports re-date entries so an intentional import works after a reset.
  const imported=structuredClone(guest);imported.resetAt=state.resetAt;
  let at=nextTimestamp(state);for(const e of Object.values(imported.entries))e.updatedAt=at++;
  state=mergeProgress(state,imported,ids);persist();updateProgress();if(current)renderScenario();
}
async function importCloudHistory() {
  if(!user||!client||!confirm('Import your earlier account completions as answer-viewed history? This will not award thinking or SQL completion.'))return;
  const owner=user.id;
  try {
    const {data:rows,error}=await client.from('progress').select('scenario_id, completed_at').eq('user_id',owner);
    if(owner!==user?.id)return;
    if(error)throw error;
    const resetAt = Number(state?.resetAt) || 0;
    const validRows = (rows || []).filter(r => {
      if (resetAt > 0) {
        const completedTime = r.completed_at ? new Date(r.completed_at).getTime() : 0;
        return completedTime > resetAt;
      }
      return true;
    });
    state=importLegacy(validRows.map(row=>row.scenario_id),state,data.aliases,ids);
    persist();updateProgress();if(current)renderScenario();
  } catch {if(owner===user?.id)alert('Earlier account history could not be fetched. Your current progress is unchanged.');}
}
function retrySync() {if(user&&client)cloud.request();else if($('syncStatus'))$('syncStatus').textContent='Sign in to sync. Guest practice is saved only on this device.';}
function renderAuth() {
  const loginMsg = $('loginErrorMessage');
  if (loginMsg && authNotice) loginMsg.textContent = authNotice;

  const displayHandle = currentUsername ? `@${currentUsername}` : (user?.email || 'learner');
  const emailSub = currentUsername && user?.email ? ` <span style="font-size:0.85em;color:var(--muted);">(${escapeHtml(user.email)})</span>` : '';
  const premiumBadge = (user && isPaidUnlocked) ? ' <span class="premium-badge">⭐ PREMIUM</span>' : '';
  if (user) {
    $('authBox').innerHTML = '<div class="auth-row" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;"><span>Signed in as <strong>'+escapeHtml(displayHandle)+'</strong>'+emailSub+premiumBadge+'</span><div style="display:flex;align-items:center;gap:8px;"><button class="linkbtn" onclick="signOut()">Sign out</button></div></div>';
  } else {
    $('authBox').innerHTML = `
      <div class="explore-login-card" style="background: #111827; border: 1px solid #1f2937; border-radius: 14px; padding: 14px 18px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 12px;">
        <div>
          <div style="font-size: 14.5px; font-weight: 700; color: #f9fafb;">Sign in to sync Thinking Scores &amp; certificates</div>
          <div style="font-size: 12.5px; color: #9ca3af; margin-top: 2px;">Save your Thinking Scores across devices and claim verified SQL certificates.</div>
        </div>
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <button type="button" class="action primary" onclick="requestGoogleLogin({ destination: 'practice' })" style="padding: 9px 16px; font-size: 13.5px; font-weight: 700; background: #ffffff; border: 1px solid #ffffff; color: #0b111e; border-radius: 10px; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 8px;">
            ${GOOGLE_G_ICON_SVG}
            <span>Continue with Google</span>
          </button>
        </div>
      </div>
    `;
  }
  if($('authMessage'))$('authMessage').textContent=authNotice;
  if($('importGuest'))$('importGuest').hidden=!user;
  if($('importCloud'))$('importCloud').hidden=!user;

  const headerBadge = $('headerPremiumBadge');
  if (headerBadge) {
    headerBadge.style.display = (user && isPaidUnlocked) ? 'inline-flex' : 'none';
  }

  renderProfileAvatar();
}

async function loadAndRestoreUserProgress(userId, prefetchedLp = null, prefetchedFeedback = null) {
  if (!userId) return;

  console.log('[D2D Progress] User authenticated:', userId);

  // 1. Isolate in-memory state for this authenticated user (never reuse guest or previous user data)
  const localCached = readProgress(storage, userId, ids);
  const localHasEntries = localCached && Object.keys(localCached.entries).length > 0;
  let workingState = localHasEntries ? localCached : EMPTY();

  console.log('[D2D Progress] Loading cloud progress');

  // Check server reset epoch setting from system_settings
  let serverResetAt = 0;
  if (client) {
    try {
      const { data: ssRow, error: ssErr } = await client
        .from('system_settings')
        .select('value')
        .eq('key', 'global_progress_reset')
        .maybeSingle();
      if (!ssErr && ssRow?.value) {
        const val = typeof ssRow.value === 'object' ? ssRow.value : (typeof ssRow.value === 'string' && ssRow.value.startsWith('{') ? JSON.parse(ssRow.value) : { resetAt: Number(ssRow.value) });
        serverResetAt = Number(val.resetAt || val.timestamp || val) || 0;
      }
    } catch (ssEx) {
      console.warn('[D2D Progress] system_settings check notice:', ssEx);
    }
  }

  if (serverResetAt > 0) {
    workingState.resetAt = Math.max(workingState.resetAt || 0, serverResetAt);
    for (const [sId, entry] of Object.entries(workingState.entries)) {
      if (entry.updatedAt <= serverResetAt) {
        delete workingState.entries[sId];
      }
    }
  }

  // 2. Fetch that user's learning_progress record from Supabase (or use prefetched)
  if (client) {
    try {
      let row = null;
      let error = null;
      if (prefetchedLp !== null && prefetchedLp !== undefined) {
        row = prefetchedLp.data;
        error = prefetchedLp.error;
      } else {
        const lpRes = await client
          .from('learning_progress')
          .select('state, updated_at')
          .eq('user_id', userId)
          .maybeSingle();
        row = lpRes?.data;
        error = lpRes?.error;
      }

      if (error) {
        console.warn('[D2D Progress] Supabase load notice (preserving local progress):', error.message || error);
      } else if (row && row.state) {
        console.log('[D2D Progress] Cloud progress found');
        const cloudState = sanitize(row.state, ids);
        if (serverResetAt > 0 && cloudState.resetAt < serverResetAt) {
          cloudState.resetAt = serverResetAt;
          for (const [sId, entry] of Object.entries(cloudState.entries)) {
            if (entry.updatedAt <= serverResetAt) {
              delete cloudState.entries[sId];
            }
          }
        }
        workingState = mergeProgress(cloudState, workingState, ids);
      } else {
        console.log('[D2D Progress] No existing cloud progress found for user');
      }

      if (userId !== user?.id) return;

      try {
        const { data: syncRes, error: syncErr } = await client.rpc('sync_user_progress');
        if (!syncErr && syncRes) {
          if (typeof syncRes.completed_count === 'number') {
            authoritativeCompletedCount = syncRes.completed_count;
          }
        }
      } catch (syncEx) {
        console.warn('[D2D Progress] sync_user_progress exception:', syncEx);
      }

      if (userId !== user?.id) return;

      // Reconcile level feedback from prefetched feedback or question_feedback table in Supabase
      try {
        let qfRows = null;
        if (Array.isArray(prefetchedFeedback)) {
          qfRows = prefetchedFeedback;
        } else if (Array.isArray(window.userFeedbackList) && window.userFeedbackList.length > 0) {
          qfRows = window.userFeedbackList;
        } else {
          const qfRes = await client
            .from('question_feedback')
            .select('domain, level, created_at, feedback_text, emoji')
            .eq('user_id', userId);
          qfRows = qfRes?.data;
        }
        if (qfRows && Array.isArray(qfRows)) {
          workingState.levelFeedback = workingState.levelFeedback || {};
          for (const item of qfRows) {
            if (item.domain && item.level) {
              const key = `${item.domain}_${item.level}`;
              if (!workingState.levelFeedback[key]) {
                workingState.levelFeedback[key] = {
                  submittedAt: new Date(item.created_at).getTime() || Date.now(),
                  text: item.feedback_text || '',
                  emoji: item.emoji || ''
                };
              }
            }
          }
        }
      } catch (qfErr) {
        console.warn('[D2D Progress] question_feedback sync notice:', qfErr);
      }

      // 3. Authoritative reconciliation with public.progress
      try {
        let recRes = await client.rpc('reconcile_user_completions', {
          p_user_id: userId
        });
        if (recRes?.error) {
          recRes = await client.rpc('reconcile_user_completions');
        }
        if (recRes?.data && typeof recRes.data.completed_count === 'number') {
          authoritativeCompletedCount = recRes.data.completed_count;
        }
      } catch (recEx) {
        console.warn('reconcile_user_completions notice:', recEx);
      }

      // Fetch confirmed distinct scenario completions from public.progress
      const { data: progRows, error: progErr } = await client
        .from('progress')
        .select('scenario_id, completed_at')
        .eq('user_id', userId);

      if (!progErr && progRows && Array.isArray(progRows)) {
        const confirmedSet = new Set();
        for (const r of progRows) {
          if (serverResetAt > 0) {
            const completedTime = r.completed_at ? new Date(r.completed_at).getTime() : 0;
            if (!completedTime || completedTime <= serverResetAt) continue;
          }
          confirmedSet.add(r.scenario_id);
        }
        authoritativeCompletedCount = Math.max(authoritativeCompletedCount, confirmedSet.size);

        // Mark confirmed scenarios as completed in working state preserving existing details
        for (const sId of confirmedSet) {
          const prevEntry = workingState.entries[sId] || {};
          const prevScore = typeof prevEntry.score === 'number'
            ? prevEntry.score
            : (typeof prevEntry.thinkingScore === 'number'
              ? prevEntry.thinkingScore
              : (prevEntry.assessment?.score || 10));
          const prevFeedback = prevEntry.feedback || prevEntry.assessment?.message || 'Reasoning validated';
          const prevEvaluation = prevEntry.evaluation || null;
          const prevAssessment = prevEntry.assessment || prevEvaluation || { version: 6, score: prevScore, ready: true, message: prevFeedback };
          const finalEvaluation = prevEvaluation || prevAssessment;

          workingState.entries[sId] = {
            ...prevEntry,
            thinking: prevEntry.thinking || { response: '' },
            sql: prevEntry.sql || '',
            status: 'completed',
            completed: true,
            score: prevScore,
            thinkingScore: prevScore,
            feedback: prevFeedback,
            evaluation: finalEvaluation,
            assessment: prevAssessment,
            attempts: prevEntry.attempts || 1,
            updatedAt: prevEntry.updatedAt || Date.now()
          };
        }
      }

      // Ensure any entries in workingState that have completed status or score >= 7 are properly initialized
      for (const [sId, entry] of Object.entries(workingState.entries)) {
        if (entry && (entry.completed === true || entry.status === 'completed' || (typeof entry.score === 'number' && entry.score >= 7) || (typeof entry.thinkingScore === 'number' && entry.thinkingScore >= 7))) {
          entry.completed = true;
          entry.status = 'completed';
          const sScore = typeof entry.score === 'number' ? entry.score : (typeof entry.thinkingScore === 'number' ? entry.thinkingScore : (entry.assessment?.score || 10));
          entry.score = sScore;
          entry.thinkingScore = sScore;
          entry.feedback = entry.feedback || entry.assessment?.message || 'Reasoning validated';
          const prevEv = entry.evaluation || null;
          const prevAs = entry.assessment || prevEv || { version: 6, score: sScore, ready: true, message: entry.feedback };
          entry.evaluation = prevEv || prevAs;
          entry.assessment = prevAs;
        }
      }
      authoritativeCompletedCount = Math.max(authoritativeCompletedCount, scenarios.filter(s => isCompleted(s, workingState.entries[s.id])).length);

      // 4. Authoritative Certificate Reconciliation
      try {
        const { data: certRows, error: certErr } = await client
          .from('certificates')
          .select('domain, level, credential_id, completed_at')
          .eq('user_id', userId);
        if (!certErr && certRows && Array.isArray(certRows) && certRows.length > 0) {
          for (const cert of certRows) {
            if (serverResetAt > 0) {
              const certTime = cert.completed_at ? new Date(cert.completed_at).getTime() : 0;
              if (!certTime || certTime <= serverResetAt) continue;
            }
            const domScenarios = scenarios.filter(s => s.domain === cert.domain && s.level === cert.level);
            if (domScenarios.length === 20) {
              for (const s of domScenarios) {
                if (!workingState.entries[s.id]) {
                  workingState.entries[s.id] = {
                    thinking: { response: 'Certificate verified historical completion' },
                    sql: '',
                    status: 'completed',
                    completed: true,
                    attempts: 1,
                    assessment: { score: 10, ready: true },
                    updatedAt: cert.completed_at ? new Date(cert.completed_at).getTime() : Date.now()
                  };
                } else {
                  workingState.entries[s.id].completed = true;
                  workingState.entries[s.id].status = 'completed';
                }
              }
            }
          }
        }
      } catch (certRecErr) {
        console.warn('[D2D Progress] certificates reconcile notice:', certRecErr);
      }
    } catch (err) {
      console.error('[D2D Progress] Exception loading cloud progress from Supabase:', err);
    }
  }

  if (userId !== user?.id) return;

  // Merge account-specific cache edits made while restoration reads were pending
  const latestLocal = readProgress(storage, userId, ids);
  workingState = mergeProgress(workingState, latestLocal, ids);

  // 5. Save merged local cache under this user's storageKey
  saveProgress(storage, userId, workingState);

  // 6. Update in-memory state
  state = workingState;

  const restoredCompleted = getCompletedCount();
  console.log('[D2D Progress] Restored completed questions:', restoredCompleted);

  // 7. Update progress UI & render scenarios
  renderAuth();
  updateProgress();
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  if (current) renderScenario();
}

let authSessionCounter = 0;
let activeSessionInitPromise = null;
let lastInitializedUserId = null;

async function setSession(session) {
  const next = session?.user || null;
  const previousUserId = user?.id;

  // Deduplicate rapid consecutive setSession calls for the same authenticated user
  if (next && next.id === lastInitializedUserId && activeSessionInitPromise) {
    return activeSessionInitPromise;
  }
  if (next && next.id === lastInitializedUserId && !activeSessionInitPromise && previousUserId === next.id) {
    return;
  }

  const currentAuthToken = ++authSessionCounter;
  if (next) authNotice = '';
  user = next;

  if (user) {
    clearSandboxSession();
    updateSandboxUI();
    if (previousUserId !== user.id) {
      stopPaymentPolling();
      isCurrentUserAdmin = false;
      isPaidUnlocked = false;
      authoritativeCompletedCount = 0;
      userPendingPayment = null;
      currentUsername = null;
      currentMobileNumber = null;
      currentWhatsappConsent = false;
      current = null;
      updateAdminPortalVisibility();
      hideAccessError();
      const localCached = readProgress(storage, user.id, ids);
      state = localCached;
    }

    lastInitializedUserId = user.id;

    closeLoginModal();
    if ($('appMain')) $('appMain').hidden = false;
    if ($('bottomNav')) $('bottomNav').hidden = false;

    // Immediately activate dashboard shell so user never sees a blank screen
    $('home').classList.add('active');
    $('practice').classList.remove('active');
    $('progressScreen').classList.remove('active');
    if ($('navHome')) $('navHome').classList.add('active');
    if ($('navPractice')) $('navPractice').classList.remove('active');
    if ($('navProgress')) $('navProgress').classList.remove('active');
    currentActiveScreen = 'home';

    clearTimeout(syncTimer);
    cloud.changeSession();
    renderAuth();

    activeSessionInitPromise = (async () => {
      try {
        // Step 1: Execute independent queries in parallel (reducing 4 sequential round trips to 1)
        const [adminResult, accessResult, feedbackResult, lpResult, notifResult] = await Promise.allSettled([
          checkAdminStatus(),
          checkUserAccessStatus(user.id),
          fetchUserFeedbackFromSupabase(user.id),
          client ? client.from('learning_progress').select('state, updated_at').eq('user_id', user.id).maybeSingle() : Promise.resolve({ data: null, error: null }),
          fetchAdminNotifications()
        ]);

        if (currentAuthToken !== authSessionCounter || user?.id !== lastInitializedUserId) return;

        initNotificationsState(user.id);
        updateNotificationsUI();

        // Step 2: Restore user progress using prefetched learning_progress and feedback data
        const prefetchedLp = lpResult.status === 'fulfilled' ? lpResult.value : null;
        const prefetchedFb = feedbackResult.status === 'fulfilled' ? feedbackResult.value : null;
        await loadAndRestoreUserProgress(user.id, prefetchedLp, prefetchedFb);
        if (currentAuthToken !== authSessionCounter || user?.id !== lastInitializedUserId) return;

        // Step 3: Username setup reusing already-resolved profile to eliminate duplicate queries
        const accessVal = accessResult.status === 'fulfilled' ? accessResult.value : null;
        const profile = accessVal?.profile || null;
        const profErr = accessVal?.error || null;
        await checkAndEnforceUsername(user.id, user.email, profile, profErr);
        if (currentAuthToken !== authSessionCounter || user?.id !== lastInitializedUserId) return;

        // Step 4: Coordinated dashboard render with authoritative state
        selectedDomain = null;
        selectedLevel = null;
        current = null;
        renderAuth();
        updateProgress();
        renderDomainAndLevelPickers();
        renderScenarioCatalog();

        // Step 5: Initialize contest ONCE with authoritative completion count and admin status
        void initContest(client, user, getCompletedCount(), isCurrentUserAdmin);
      } finally {
        if (currentAuthToken === authSessionCounter) {
          activeSessionInitPromise = null;
        }
      }
    })();

    await activeSessionInitPromise;

    // Step 6: Restore any pending Practice/Navigation intent after Supabase progress & profile check complete
    if (currentAuthToken === authSessionCounter && user?.id === lastInitializedUserId) {
      const intent = readPendingAuthIntent();
      if (intent) {
        if (intent.domain) selectedDomain = intent.domain;
        if (intent.level) selectedLevel = intent.level;
        renderDomainAndLevelPickers();
        renderScenarioCatalog();
        updateStartPracticeUI();
        const profileModal = $('profileSetupModal') || $('usernameSetupModal');
        const isProfilePopupVisible = Boolean(profileModal && !profileModal.hidden);
        if (!isProfilePopupVisible) {
          await resumePendingAuthIntent();
        }
      }
    }
  } else {
    // Signed out or unauthenticated visitor: reset in-memory active state and keep Explore accessible
    updateSandboxUI();
    const wasSignedIn = Boolean(previousUserId);
    lastInitializedUserId = null;
    activeSessionInitPromise = null;
    stopPaymentPolling();
    isCurrentUserAdmin = false;
    isPaidUnlocked = false;
    authoritativeCompletedCount = 0;
    userPendingPayment = null;
    currentUsername = null;
    currentMobileNumber = null;
    currentWhatsappConsent = false;
    closeUsernameModal();
    closePaywallModal();
    updateAdminPortalVisibility();
    hideAccessError();
    closeLoginModal();
    if ($('appMain')) $('appMain').hidden = false;
    if ($('bottomNav')) $('bottomNav').hidden = false;
    if ($('home')) $('home').classList.add('active');
    if ($('practice')) $('practice').classList.remove('active');
    if ($('progressScreen')) $('progressScreen').classList.remove('active');
    if ($('navHome')) $('navHome').classList.add('active');
    if ($('navPractice')) $('navPractice').classList.remove('active');
    if ($('navProgress')) $('navProgress').classList.remove('active');
    currentActiveScreen = 'home';
    closeProfileDropdown();
    closeProfileModal();
    closeContestModal();

    clearTimeout(syncTimer);
    cloud.changeSession();
    state = EMPTY();
    current = null;
    if (wasSignedIn) {
      selectedDomain = null;
      selectedLevel = null;
      clearPendingAuthIntent();
    }
    renderAuth();
    updateProgress();
    renderDomainAndLevelPickers();
    renderScenarioCatalog();
    updateStartPracticeUI();
    void initContest(null, null, 0, false);
  }
}

// App resume / focus listeners to refresh authoritative access without requiring logout
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && user && !isPaidUnlocked && !isCurrentUserAdmin) {
    void checkPaymentStatusSilently(false);
  }
});
window.addEventListener('focus', () => {
  if (user && !isPaidUnlocked && !isCurrentUserAdmin) {
    void checkPaymentStatusSilently(false);
  }
});
async function signInWithGoogle() {
  const button=$('googleSignIn');
  const message=$('loginErrorMessage') || $('authMessage');
  if(!client || !button || button.disabled)return;
  if (!readPendingAuthIntent() && (selectedDomain || selectedLevel)) {
    savePendingAuthIntent({
      destination: 'practice',
      domain: selectedDomain,
      level: selectedLevel,
      scenarioId: current?.id || null
    });
  }
  button.disabled=true;
  button.innerHTML=`<span>Connecting to Google…</span>`;
  authNotice='';if(message)message.textContent='';
  try {
    const redirectUrl = getOAuthRedirectUrl();
    const {error}=await client.auth.signInWithOAuth({
      provider:'google',
      options:{
        redirectTo:redirectUrl,
        queryParams:{prompt:'select_account'}
      }
    });
    if(error)throw error;
  } catch {
    button.disabled=false;
    button.innerHTML=`
      <svg class="google-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
        <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
        <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
        <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
      </svg>
      <span>Continue with Google</span>
    `;
    authNotice='Google sign-in could not start. Please retry. If it keeps failing, check the connection or allowed redirect URLs in Supabase.';
    if(message)message.textContent=authNotice;
  }
}
async function resumePendingAuthIntent() {
  const intent = readPendingAuthIntent();
  if (!intent || !user) return false;
  clearPendingAuthIntent();

  if (intent.domain) selectedDomain = intent.domain;
  if (intent.level) selectedLevel = intent.level;
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  updateStartPracticeUI();

  const dest = intent.destination || 'practice';
  if (dest === 'practice') {
    if (selectedDomain && selectedLevel) {
      const specific = intent.scenarioId ? scenarios.find(s => s.id === intent.scenarioId) : null;
      if (specific && !isCompleted(specific, state.entries[specific.id])) {
        await openScenario(specific.id);
      } else {
        await loadScenario();
        await showScreen('practice');
      }
      return true;
    }
  } else if (dest === 'progress' || dest === 'progressScreen') {
    await showScreen('progressScreen');
    return true;
  } else if (dest === 'profile') {
    openProfileModal();
    return true;
  } else if (dest === 'certificates') {
    await openAllCertificatesModal();
    return true;
  } else if (dest === 'certificate') {
    openCertificateModal(intent.certData || null);
    return true;
  } else if (dest === 'paywall') {
    openPaywallModal();
    return true;
  }
  return false;
}
async function signOut() {
  try {
    if (user?.id) {
      persist(false);
    }
    if (client) {
      const {error}=await client.auth.signOut();
      if(error) console.warn('Supabase signOut error:', error);
    }
    await setSession(null);
  }
  catch (err) {
    console.error('Sign-out error:', err);
    await setSession(null);
  }
}

function wrapClientForSandbox(rawClient) {
  if (!rawClient) return null;
  const originalFrom = rawClient.from?.bind(rawClient);
  const originalRpc = rawClient.rpc?.bind(rawClient);
  const originalInvoke = rawClient.functions?.invoke?.bind(rawClient.functions);

  if (originalRpc) {
    rawClient.rpc = function (fn, args) {
      if (isSandboxSessionActive()) {
        return Promise.resolve({ data: null, error: null });
      }
      return originalRpc(fn, args);
    };
  }

  if (rawClient.functions && originalInvoke) {
    rawClient.functions.invoke = function (name, opts) {
      if (isSandboxSessionActive()) {
        return Promise.resolve({ data: null, error: null });
      }
      return originalInvoke(name, opts);
    };
  }

  if (originalFrom) {
    rawClient.from = function (table) {
      const builder = originalFrom(table);
      if (!isSandboxSessionActive()) return builder;

      if (builder.insert) builder.insert = () => Promise.resolve({ data: null, error: null });
      if (builder.upsert) builder.upsert = () => Promise.resolve({ data: null, error: null });
      if (builder.update) builder.update = () => Promise.resolve({ data: null, error: null });
      if (builder.delete) builder.delete = () => Promise.resolve({ data: null, error: null });

      return builder;
    };
  }

  return rawClient;
}

async function initAuth() {
  try {
    client=wrapClientForSandbox(window.supabase?.createClient('https://qklnaqfspvmnlequqagf.supabase.co','sb_publishable_dthVX8zmvd1HvWaYWBaojA_2YbvHWe1')||null);
    renderAuth();
    if(!client) {
      await setSession(null);
      return;
    }
    const callback=new URLSearchParams(location.hash.slice(1));
    if(callback.has('error')||callback.has('error_description')) {
      history.replaceState(null,'',location.pathname+location.search);
      cancelGoogleLoginPopup();
      return;
    }
    let authEventSeen=false;
    client.auth.onAuthStateChange((_event, session) => {
      authEventSeen = true;
      setTimeout(() => {
        setSession(session).catch(err => console.error('setSession error in onAuthStateChange:', err));
      }, 0);
    });
    const {data:auth,error}=await client.auth.getSession();
    if(error)throw error;
    if(!authEventSeen) {
      await setSession(auth?.session || null);
    }
  } catch (err) {
    console.warn('Auth initialization error:', err);
    await setSession(null);
  }
}
window.addEventListener('beforeinstallprompt',event=>{event.preventDefault();deferredPrompt=event;$('installBanner').classList.add('show');});
async function installApp(){if(deferredPrompt){await deferredPrompt.prompt();deferredPrompt=null;$('installBanner').classList.remove('show');}}
window.addEventListener('appinstalled',()=>{$('installBanner').classList.remove('show');});
if(/iPad|iPhone|iPod/.test(navigator.userAgent)&&!navigator.standalone)$('iosHint').style.display='';
window.addEventListener('online',retrySync);
window.addEventListener('storage',event=>{
  if(event.key!==storageKey(user?.id))return;
  const merged=mergeProgress(state,readProgress(storage,user?.id,ids),ids);
  if(JSON.stringify(merged)===JSON.stringify(state))return;
  state=merged;updateProgress();if(current)renderScenario();
});

function toggleLandscapeMode() {
  document.querySelectorAll('.btn-landscape-toggle').forEach(btn => btn.remove());
}

function initLandscapeMode() {
  document.body.classList.add('landscape-layout');
  document.querySelectorAll('.btn-landscape-toggle').forEach(btn => btn.remove());
}

// -----------------------------------------------------------------------------
// Complete Profile & Contact Info System (Name, Mobile & WhatsApp Consent)
// -----------------------------------------------------------------------------
let currentMobileNumber = null;
let currentWhatsappConsent = false;

function openProfileSetupModal({ userId, userEmail, existingUsername, existingMobile, whatsappConsent }) {
  const modal = $('profileSetupModal') || $('usernameSetupModal');
  if (!modal) return;
  modal.hidden = false;

  const gmailDisplay = $('profileSetupGmailDisplay') || $('usernameModalEmail');
  if (gmailDisplay) gmailDisplay.textContent = userEmail || 'your Google account';

  const modalTitle = $('profileSetupModalTitle');
  const modalSubtitle = $('profileSetupModalSubtitle');
  const usernameWrapper = $('profileSetupUsernameWrapper');
  const usernameInput = $('profileSetupUsernameInput') || $('usernameInput');
  const usernameStaticWrapper = $('profileSetupUsernameStaticWrapper');
  const usernameStaticVal = $('profileSetupUsernameStaticVal');
  const mobileInput = $('profileSetupMobileInput');
  const whatsappCheckbox = $('profileSetupWhatsappConsent');
  const errorEl = $('profileSetupError') || $('usernameInputError');
  const btn = $('profileSetupSaveBtn') || $('saveUsernameBtn');

  if (errorEl) {
    errorEl.textContent = '';
    errorEl.style.display = 'none';
  }

  const hasUsername = Boolean(existingUsername);
  if (hasUsername) {
    if (modalTitle) modalTitle.textContent = 'Complete Your Profile Details';
    if (modalSubtitle) modalSubtitle.textContent = 'Please enter your mobile number to complete your profile';
    if (usernameWrapper) usernameWrapper.hidden = true;
    if (usernameStaticWrapper) usernameStaticWrapper.hidden = false;
    if (usernameStaticVal) usernameStaticVal.textContent = `@${existingUsername}`;
  } else {
    if (modalTitle) modalTitle.textContent = 'Welcome to Crack SQL';
    if (modalSubtitle) modalSubtitle.textContent = 'Complete your profile details to continue';
    if (usernameWrapper) usernameWrapper.hidden = false;
    if (usernameStaticWrapper) usernameStaticWrapper.hidden = true;
    if (usernameInput) {
      if (!usernameInput.value && userEmail) {
        const suggested = userEmail.split('@')[0].replace(/[^A-Za-z]/g, '');
        usernameInput.value = suggested;
      }
    }
  }

  if (mobileInput) {
    mobileInput.value = existingMobile ? existingMobile.replace(/^\+91/, '') : '';
  }

  if (whatsappCheckbox) {
    whatsappCheckbox.checked = Boolean(whatsappConsent);
  }

  if (btn) {
    btn.disabled = false;
    btn.innerHTML = 'Save Profile &amp; Continue';
  }

  setTimeout(() => {
    try {
      if (!hasUsername && usernameInput) usernameInput.focus();
      else if (mobileInput) mobileInput.focus();
    } catch (_) {}
  }, 150);
}

function closeProfileSetupModal() {
  const modal = $('profileSetupModal');
  if (modal) modal.hidden = true;
  const legacyModal = $('usernameSetupModal');
  if (legacyModal) legacyModal.hidden = true;
}

function closeUsernameModal() {
  closeProfileSetupModal();
}

function validateUsernameField() {
  const input = $('profileSetupUsernameInput') || $('usernameInput');
  const errorEl = $('profileSetupError') || $('usernameInputError');
  if (!input) return;
  input.value = input.value.replace(/[^A-Za-z]/g, '');
  if (errorEl) errorEl.style.display = 'none';
}

async function checkAndEnforceUsername(userId, userEmail, prefetchedProfile = null, prefetchedError = null) {
  if (!userId || !client) return;

  try {
    let profile = prefetchedProfile || null;
    let profErr = prefetchedError || null;

    if (!profile && !profErr) {
      const res = await checkUserAccessStatus(userId);
      profile = res.profile;
      profErr = res.error;
    }

    if (user && user.id !== userId) {
      return;
    }

    // If Supabase fetch failed or is unavailable, do NOT treat as missing mobile number (Requirement 8)
    if (!profile && profErr) {
      console.warn('[ProfileContact] Profile fetch unavailable; skipping popup enforcement until Supabase reconnects.');
      closeProfileSetupModal();
      return;
    }

    const dbUsername = (profile?.username || currentUsername || '').trim();
    const dbMobile = (profile?.mobile_number || currentMobileNumber || '').trim();

    if (dbUsername) {
      currentUsername = dbUsername;
      try { localStorage.setItem(`cracksql_username_${userId}`, dbUsername); } catch (_) {}
    }

    if (dbMobile) {
      currentMobileNumber = dbMobile;
    }
    currentWhatsappConsent = profile?.whatsapp_consent === true;

    renderProfileAvatar();
    renderAuth();
    refreshConversationLearnerIdentity();

    // If a valid mobile number already exists in the user's Supabase profile -> NEVER show the mobile number popup again! (Requirement 3)
    if (dbMobile) {
      closeProfileSetupModal();
      return dbUsername;
    }

    // Otherwise, mobile number is missing -> Display the profile completion popup (Requirement 4)
    openProfileSetupModal({
      userId,
      userEmail,
      existingUsername: dbUsername,
      existingMobile: dbMobile,
      whatsappConsent: profile?.whatsapp_consent || false
    });
    return dbUsername;
  } catch (err) {
    console.error('[ProfileContact] Error checking profile status:', err);
  }
}

async function saveProfileContactDetails() {
  const errorEl = $('profileSetupError') || $('usernameInputError');
  const btn = $('profileSetupSaveBtn') || $('saveUsernameBtn');
  if (!client || !user) return;

  const usernameInput = $('profileSetupUsernameInput') || $('usernameInput');
  const mobileInput = $('profileSetupMobileInput');
  const whatsappCheckbox = $('profileSetupWhatsappConsent');

  if (errorEl) errorEl.style.display = 'none';

  const isUsernameProvided = Boolean(currentUsername);
  let cleanUsername = currentUsername;

  if (!isUsernameProvided) {
    cleanUsername = (usernameInput?.value || '').trim().replace(/[^A-Za-z]/g, '');
    if (!cleanUsername || !/^[A-Za-z]+$/.test(cleanUsername)) {
      if (errorEl) {
        errorEl.textContent = 'Please enter a valid name using letters only (A-Z, a-z).';
        errorEl.style.display = 'block';
      }
      usernameInput?.focus();
      return;
    }
  }

  const rawMobile = (mobileInput?.value || '').trim();
  const mobileVal = validateAndFormatIndianMobile(rawMobile);
  if (!mobileVal.isValid) {
    if (errorEl) {
      errorEl.textContent = mobileVal.error;
      errorEl.style.display = 'block';
    }
    mobileInput?.focus();
    return;
  }

  const formattedMobile = mobileVal.formatted;
  const whatsappConsent = Boolean(whatsappCheckbox?.checked);
  const nowIso = new Date().toISOString();

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>Saving Profile…</span>';
  }

  try {
    // 1. Uniqueness check if user enters a new username
    if (!isUsernameProvided) {
      try {
        const { data: existing } = await client
          .from('profiles')
          .select('id, username')
          .ilike('username', cleanUsername)
          .neq('id', user.id)
          .maybeSingle();

        if (existing && existing.id && existing.id !== user.id) {
          if (errorEl) {
            errorEl.textContent = `The username "${cleanUsername}" is already taken. Please choose another.`;
            errorEl.style.display = 'block';
          }
          if (btn) { btn.disabled = false; btn.innerHTML = 'Save Profile & Continue'; }
          usernameInput?.focus();
          return;
        }
      } catch (_) {}
    }

    // 2. Targeted UPDATE on public.profiles linked to auth.uid()
    // Never perform full-row replacement to preserve progress, payment or entitlement info
    const updatePayload = {
      mobile_number: formattedMobile,
      whatsapp_consent: whatsappConsent,
      whatsapp_consent_at: whatsappConsent ? nowIso : null,
      last_active: nowIso
    };

    if (!isUsernameProvided && cleanUsername) {
      updatePayload.username = cleanUsername;
    }

    const { error: updateErr } = await client
      .from('profiles')
      .update(updatePayload)
      .eq('id', user.id);

    if (updateErr) {
      if (updateErr.code === '23505' || updateErr.message?.includes('unique')) {
        if (errorEl) {
          errorEl.textContent = `The username "${cleanUsername}" is already taken. Please choose another.`;
          errorEl.style.display = 'block';
        }
        if (btn) { btn.disabled = false; btn.innerHTML = 'Save Profile & Continue'; }
        return;
      }
      throw updateErr;
    }

    if (cleanUsername) {
      currentUsername = cleanUsername;
      try { localStorage.setItem(`cracksql_username_${user.id}`, cleanUsername); } catch (_) {}
      try { await client.auth.updateUser({ data: { username: cleanUsername } }); } catch (_) {}
    }

    currentMobileNumber = formattedMobile;
    currentWhatsappConsent = whatsappConsent;

    closeProfileSetupModal();
    renderProfileAvatar();
    renderAuth();
    refreshConversationLearnerIdentity();
    await resumePendingAuthIntent();
  } catch (err) {
    console.error('[ProfileContact] Save exception:', err);
    if (errorEl) {
      errorEl.textContent = 'Failed to save profile details: ' + (err.message || 'Please retry.');
      errorEl.style.display = 'block';
    }
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = 'Save Profile & Continue';
    }
  }
}

async function saveFirstTimeUsername() {
  return saveProfileContactDetails();
}

function toggleEditProfileContactForm(show) {
  const form = $('modalProfileContactEditForm');
  const view = $('modalProfileContactView');
  const errEl = $('modalEditContactError');
  if (!form || !view) return;

  const isHidden = form.hidden;
  const shouldShow = show !== undefined ? show : isHidden;

  form.hidden = !shouldShow;
  if (errEl) errEl.style.display = 'none';

  if (shouldShow) {
    if ($('modalEditUsernameInput')) $('modalEditUsernameInput').value = currentUsername || '';
    if ($('modalEditMobileInput')) $('modalEditMobileInput').value = currentMobileNumber ? currentMobileNumber.replace(/^\+91/, '') : '';
    if ($('modalEditWhatsappCheckbox')) $('modalEditWhatsappCheckbox').checked = Boolean(currentWhatsappConsent);
  }
}

async function saveProfileModalContactChanges() {
  const usernameInput = $('modalEditUsernameInput');
  const mobileInput = $('modalEditMobileInput');
  const whatsappCheckbox = $('modalEditWhatsappCheckbox');
  const errEl = $('modalEditContactError');
  const btn = $('modalEditContactSaveBtn');

  if (!user || !client) return;

  if (errEl) errEl.style.display = 'none';

  const newUsername = (usernameInput?.value || '').trim().replace(/[^A-Za-z]/g, '');
  if (!newUsername) {
    if (errEl) { errEl.textContent = 'Username / Name cannot be empty.'; errEl.style.display = 'block'; }
    usernameInput?.focus();
    return;
  }

  const rawMobile = (mobileInput?.value || '').trim();
  const mobileVal = validateAndFormatIndianMobile(rawMobile);
  if (!mobileVal.isValid) {
    if (errEl) { errEl.textContent = mobileVal.error; errEl.style.display = 'block'; }
    mobileInput?.focus();
    return;
  }

  const formattedMobile = mobileVal.formatted;
  const whatsappConsent = Boolean(whatsappCheckbox?.checked);
  const nowIso = new Date().toISOString();

  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

  try {
    // Uniqueness check if username changed
    if (newUsername.toLowerCase() !== (currentUsername || '').toLowerCase()) {
      const { data: existing } = await client
        .from('profiles')
        .select('id, username')
        .ilike('username', newUsername)
        .neq('id', user.id)
        .maybeSingle();

      if (existing && existing.id && existing.id !== user.id) {
        if (errEl) {
          errEl.textContent = `Username "${newUsername}" is already taken.`;
          errEl.style.display = 'block';
        }
        if (btn) { btn.disabled = false; btn.textContent = 'Save Contact Details'; }
        return;
      }
    }

    const { error: updateErr } = await client
      .from('profiles')
      .update({
        username: newUsername,
        mobile_number: formattedMobile,
        whatsapp_consent: whatsappConsent,
        whatsapp_consent_at: whatsappConsent ? nowIso : null,
        last_active: nowIso
      })
      .eq('id', user.id);

    if (updateErr) throw updateErr;

    currentUsername = newUsername;
    currentMobileNumber = formattedMobile;
    currentWhatsappConsent = whatsappConsent;

    try { localStorage.setItem(`cracksql_username_${user.id}`, newUsername); } catch (_) {}

    toggleEditProfileContactForm(false);
    renderProfileAvatar();
    renderAuth();
    refreshConversationLearnerIdentity();
    openProfileModal(); // Refresh modal view
  } catch (err) {
    console.error('[ProfileContact] Update exception:', err);
    if (errEl) {
      errEl.textContent = 'Failed to update: ' + (err.message || 'Please retry.');
      errEl.style.display = 'block';
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Save Contact Details'; }
  }
}

function getUserInfo() {
  if (!user) {
    return {
      isLoggedIn: false,
      name: 'Guest Learner',
      username: null,
      email: 'Practicing on this device',
      initial: 'G',
      avatarUrl: null
    };
  }
  const meta = user.user_metadata || {};
  const metaName = meta.full_name || meta.name;
  const name = currentUsername ? currentUsername : (metaName || (user.email ? user.email.split('@')[0] : 'Learner'));
  const email = user.email || 'learner@local';
  const initial = (currentUsername ? currentUsername[0] : (name[0] || email[0] || 'U')).toUpperCase();
  const avatarUrl = meta.avatar_url || meta.picture || null;
  return {
    isLoggedIn: true,
    name,
    username: currentUsername || null,
    email,
    initial,
    avatarUrl
  };
}

function renderProfileAvatar() {
  const info = getUserInfo();
  
  document.querySelectorAll('.profile-avatar-content').forEach(avatarContent => {
    if (info.avatarUrl) {
      avatarContent.innerHTML = `<img src="${escapeHtml(info.avatarUrl)}" alt="${escapeHtml(info.name)}" class="profile-avatar-img" onerror="this.onerror=null;this.parentElement.innerHTML='<span class=\\'profile-avatar-initial\\'>${escapeHtml(info.initial)}</span>';">`;
    } else if (info.isLoggedIn) {
      avatarContent.innerHTML = `<span class="profile-avatar-initial">${escapeHtml(info.initial)}</span>`;
    } else {
      avatarContent.innerHTML = uiSvgIcon('user', 18);
    }
  });

  const ddAvatar = $('dropdownAvatar');
  if (ddAvatar) {
    if (info.avatarUrl) {
      ddAvatar.innerHTML = `<img src="${escapeHtml(info.avatarUrl)}" alt="${escapeHtml(info.name)}" class="profile-avatar-img" onerror="this.onerror=null;this.parentElement.innerHTML='${escapeHtml(info.initial)}';">`;
    } else if (info.isLoggedIn) {
      ddAvatar.textContent = info.initial;
    } else {
      ddAvatar.innerHTML = uiSvgIcon('user', 18);
    }
  }

  const ddName = $('dropdownName');
  if (ddName) {
    if (user && isPaidUnlocked) {
      ddName.innerHTML = `${escapeHtml(info.name)} <span class="premium-badge" style="font-size:0.7rem;padding:1px 6px;">⭐ PREMIUM</span>`;
    } else {
      ddName.textContent = info.name;
    }
  }

  const ddEmail = $('dropdownEmail');
  if (ddEmail) ddEmail.textContent = info.email;

  const hasUser = Boolean(user && user.id);

  const googleSignInBtn = $('profileGoogleSignInBtn');
  if (googleSignInBtn) {
    googleSignInBtn.hidden = hasUser;
    googleSignInBtn.style.display = hasUser ? 'none' : 'flex';
  }

  const viewProfileBtn = $('profileMenuViewBtn');
  if (viewProfileBtn) {
    viewProfileBtn.hidden = false;
    viewProfileBtn.style.display = 'flex';
  }

  const progressBtn = $('profileMenuProgressBtn');
  if (progressBtn) {
    progressBtn.hidden = false;
    progressBtn.style.display = 'flex';
  }

  const signOutBtn = $('profileSignOutBtn');
  const signOutLabel = $('profileSignOutLabel');
  if (signOutLabel) {
    signOutLabel.textContent = hasUser ? 'Sign Out' : 'Sign in with Google';
  }
  if (signOutBtn) {
    signOutBtn.hidden = !hasUser;
    signOutBtn.style.display = hasUser ? 'flex' : 'none';
  }

  updateAdminPortalVisibility();
  refreshConversationLearnerIdentity();
  updateSandboxUI();
}

function toggleProfileDropdown(event) {
  if (event) event.stopPropagation();
  closeNotificationsDropdown();
  const dropdown = $('profileDropdown');
  if (!dropdown) return;
  const triggerContainer = (event && event.currentTarget && typeof event.currentTarget.closest === 'function'
    ? event.currentTarget.closest('.profile-container')
    : null) || (currentActiveScreen === 'practice' ? $('practiceProfileContainer') : (currentActiveScreen === 'progress' ? $('progressProfileContainer') : $('profileContainer'))) || $('profileContainer');
  if (triggerContainer && dropdown.parentElement !== triggerContainer) {
    triggerContainer.appendChild(dropdown);
    dropdown.hidden = true;
  }
  const isHidden = dropdown.hidden;
  dropdown.hidden = !isHidden;
  const btn = (triggerContainer && triggerContainer.querySelector('.profile-avatar-btn')) || $('profileBtn');
  if (btn) btn.setAttribute('aria-expanded', String(isHidden));
}

function closeProfileDropdown() {
  const dropdown = $('profileDropdown');
  if (dropdown && !dropdown.hidden) {
    dropdown.hidden = true;
    document.querySelectorAll('.profile-avatar-btn').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
  }
}

function openProfileModal() {
  closeProfileDropdown();
  if (isSandboxSessionActive()) {
    openSandboxAuthModal();
    return;
  }
  if (!user) {
    requestGoogleLogin({
      destination: 'profile',
      domain: selectedDomain,
      level: selectedLevel
    });
    return;
  }
  const info = getUserInfo();
  const modal = $('profileModal');
  if (!modal) return;
  
  const mAvatar = $('modalProfileAvatar');
  if (mAvatar) {
    if (info.avatarUrl) {
      mAvatar.innerHTML = `<img src="${escapeHtml(info.avatarUrl)}" alt="${escapeHtml(info.name)}" class="profile-avatar-img" onerror="this.onerror=null;this.parentElement.innerHTML='${escapeHtml(info.initial)}';">`;
    } else if (info.isLoggedIn) {
      mAvatar.textContent = info.initial;
    } else {
      mAvatar.innerHTML = uiSvgIcon('user', 28);
    }
  }

  if ($('modalProfileName')) $('modalProfileName').textContent = currentUsername ? `@${currentUsername}` : info.name;
  if ($('modalProfileEmail')) $('modalProfileEmail').textContent = info.email;
  const uBadge = $('modalProfileUsernameBadge');
  if (uBadge) {
    if (currentUsername) {
      uBadge.style.display = 'inline-block';
      uBadge.textContent = `@${currentUsername}`;
    } else {
      uBadge.style.display = 'none';
    }
  }
  if ($('modalProfileStatus')) {
    $('modalProfileStatus').textContent = info.isLoggedIn
      ? '✓ Google Account Connected'
      : 'Guest Mode (Local Practice)';
    $('modalProfileStatus').style.background = info.isLoggedIn ? '#dcfce7' : '#eff6ff';
    $('modalProfileStatus').style.color = info.isLoggedIn ? '#166534' : '#1e40af';
  }

  if ($('modalProfileMobileVal')) {
    $('modalProfileMobileVal').textContent = currentMobileNumber || 'Not provided';
  }
  if ($('modalProfileWhatsappVal')) {
    const isConsented = currentWhatsappConsent === true;
    $('modalProfileWhatsappVal').textContent = isConsented ? '✓ Subscribed' : 'Not subscribed';
    $('modalProfileWhatsappVal').style.color = isConsented ? '#166534' : '#64748b';
  }
  toggleEditProfileContactForm(false);

  const totalExercises = scenarios.length || 420;
  const verifiedCount = scenarios.filter(s => isCompleted(s, state.entries[s.id])).length;
  if ($('modalProfileSolved')) $('modalProfileSolved').textContent = `${verifiedCount} / ${totalExercises}`;
  if ($('modalProfileSync')) {
    $('modalProfileSync').textContent = info.isLoggedIn ? 'Cloud Sync Active' : 'Saved on Device';
    $('modalProfileSync').style.color = info.isLoggedIn ? '#166534' : '#64748b';
  }

  const earnedCerts = getEarnedCertificates(scenarios, state, user, currentUsername);
  if ($('modalProfileCertificates')) {
    $('modalProfileCertificates').textContent = `${earnedCerts.length} / 21 Earned`;
  }

  const authBtn = $('modalAuthActionBtn');
  if (authBtn) {
    authBtn.textContent = info.isLoggedIn ? 'Sign Out' : 'Sign in with Google';
    authBtn.className = info.isLoggedIn ? 'action danger-btn' : 'action primary';
    authBtn.style.background = info.isLoggedIn ? '#dc2626' : 'var(--primary)';
    authBtn.style.color = '#ffffff';
    authBtn.style.fontWeight = '700';
  }

  modal.hidden = false;
}

function closeProfileModal() {
  const modal = $('profileModal');
  if (modal) modal.hidden = true;
}

function handleModalAuthAction() {
  closeProfileModal();
  if (user) {
    signOut();
  } else {
    requestGoogleLogin({
      destination: 'practice',
      domain: selectedDomain,
      level: selectedLevel
    });
  }
}

function openMyProgress() {
  closeProfileDropdown();
  showScreen('progressScreen');
}

function handleProfileSignOut() {
  closeProfileDropdown();
  if (user && user.id) {
    signOut();
  } else {
    requestGoogleLogin({
      destination: 'practice',
      domain: selectedDomain,
      level: selectedLevel
    });
  }
}

let isCurrentUserAdmin = false;

async function checkAdminStatus() {
  if (!user || !client) {
    isCurrentUserAdmin = false;
    updateAdminPortalVisibility();
    return { isAdmin: false, error: null };
  }

  let isAuthorized = false;
  let lastError = null;

  // 1. Authoritative check via RPC is_admin()
  try {
    const { data: rpcAdmin, error: rpcErr } = await client.rpc('is_admin');
    if (!rpcErr && typeof rpcAdmin === 'boolean') {
      isAuthorized = rpcAdmin;
    } else if (rpcErr) {
      lastError = rpcErr;
      console.warn('[AdminCheck] RPC is_admin notice:', rpcErr);
    }
  } catch (e) {
    lastError = e;
    console.warn('[AdminCheck] RPC is_admin exception:', e);
  }

  // 2. Direct protected admin_users table check (protected role source)
  if (!isAuthorized) {
    try {
      const { data: adminRow, error: adminErr } = await client
        .from('admin_users')
        .select('role')
        .eq('user_id', user.id)
        .maybeSingle();

      if (!adminErr && adminRow) {
        isAuthorized = true;
        lastError = null;
      } else if (adminErr && adminErr.code !== 'PGRST116') {
        lastError = adminErr;
        console.warn('[AdminCheck] admin_users query notice:', adminErr);
      }
    } catch (e) {
      lastError = e;
      console.warn('[AdminCheck] admin_users exception:', e);
    }
  }

  // 3. Fallback to protected profiles.is_admin
  if (!isAuthorized) {
    try {
      const { data: profileRow, error: profErr } = await client
        .from('profiles')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle();

      if (!profErr && profileRow?.is_admin === true) {
        isAuthorized = true;
        lastError = null;
      } else if (profErr) {
        lastError = profErr;
        console.warn('[AdminCheck] profiles is_admin query notice:', profErr);
      }
    } catch (e) {
      lastError = e;
      console.warn('[AdminCheck] profiles is_admin exception:', e);
    }
  }

  isCurrentUserAdmin = isAuthorized;
  updateAdminPortalVisibility();
  return { isAdmin: isAuthorized, error: lastError };
}

function updateAdminPortalVisibility() {
  const showAdmin = Boolean(user && isCurrentUserAdmin);
  const adminBtn = $('adminPortalBtn');
  if (adminBtn) {
    adminBtn.hidden = !showAdmin;
    adminBtn.style.display = showAdmin ? 'flex' : 'none';
  }
  const headerAdminBtn = $('headerAdminPortalBtn');
  if (headerAdminBtn) {
    headerAdminBtn.hidden = !showAdmin;
    headerAdminBtn.style.display = showAdmin ? 'inline-flex' : 'none';
  }
}

function openAdminPortal() {
  closeProfileDropdown();
  if (isSandboxSessionActive()) {
    openSandboxAuthModal();
    return false;
  }
  if (!user || !isCurrentUserAdmin) {
    console.warn('[Security] Admin portal access blocked: requires authenticated admin session.');
    return false;
  }
  const loc = window.location;
  if (loc.pathname.includes('/D2d/')) {
    const basePath = loc.pathname.substring(0, loc.pathname.indexOf('/D2d/') + 5);
    window.location.href = `${loc.origin}${basePath}admin.html`;
    return;
  }
  if (loc.pathname.endsWith('/D2d')) {
    window.location.href = `${loc.origin}${loc.pathname}/admin.html`;
    return;
  }
  window.location.href = new URL('admin.html', loc.href).href;
}

async function toggleNotificationsDropdown(event) {
  if (event) event.stopPropagation();
  closeProfileDropdown();
  const dropdown = $('notificationsDropdown');
  if (!dropdown) return;
  const triggerContainer = (event && event.currentTarget && typeof event.currentTarget.closest === 'function'
    ? event.currentTarget.closest('.notifications-container')
    : null) || (currentActiveScreen === 'practice' ? $('practiceNotificationsContainer') : (currentActiveScreen === 'progress' ? $('progressNotificationsContainer') : $('notificationsContainer'))) || $('notificationsContainer');
  if (triggerContainer && dropdown.parentElement !== triggerContainer) {
    triggerContainer.appendChild(dropdown);
    dropdown.hidden = true;
  }
  const isHidden = dropdown.hidden;
  dropdown.hidden = !isHidden;
  const btn = (triggerContainer && triggerContainer.querySelector('.notification-avatar-btn')) || $('notificationsBtn');
  if (btn) btn.setAttribute('aria-expanded', String(isHidden));
  if (isHidden) {
    updateNotificationsUI();
    await fetchAdminNotifications();
    updateNotificationsUI();
  }
}

function closeNotificationsDropdown() {
  const dropdown = $('notificationsDropdown');
  if (dropdown && !dropdown.hidden) {
    dropdown.hidden = true;
    document.querySelectorAll('.notification-avatar-btn').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
  }
}

function markAllNotificationsRead() {
  const contestState = typeof getContestState === 'function' ? getContestState() : null;
  const list = getNotifications({
    scenarios,
    state,
    user,
    currentUsername,
    activeContest: contestState?.contest || null
  });
  markAllNotificationsAsRead(list);
  updateNotificationsUI();
}

function handleNotificationAction(notifId, type, domain, level, completionDate) {
  if (type === 'certificate') {
    claimCertificateNotification(notifId);
    updateNotificationsUI();
    closeNotificationsDropdown();
    const learnerName = getLearnerDisplayName(user, currentUsername);
    openCertificateModal({
      domain: domain || 'Banking',
      level: level || 'Beginner',
      userName: learnerName,
      completionDate: completionDate || formatCompletionDate(Date.now())
    });
  } else if (type === 'contest') {
    markNotificationRead(notifId);
    updateNotificationsUI();
    closeNotificationsDropdown();
    showScreen('home');
    const contestCard = $('contestInvitationCard') || $('contestWaitingCard');
    if (contestCard) contestCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    markNotificationRead(notifId);
    updateNotificationsUI();
    closeNotificationsDropdown();
    showScreen('progressScreen');
  }
}

document.addEventListener('click', event => {
  const inProfile = event.target && typeof event.target.closest === 'function' && event.target.closest('.profile-container');
  if (!inProfile) {
    closeProfileDropdown();
  }
  const inNotif = event.target && typeof event.target.closest === 'function' && event.target.closest('.notifications-container');
  if (!inNotif) {
    closeNotificationsDropdown();
  }
});

document.addEventListener('keydown', event => {
  if (isEmptyThinkingModalOpen()) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeEmptyThinkingModal({ restoreFocus: true });
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const okBtn = $('emptyThinkingOkBtn');
      if (okBtn && typeof okBtn.focus === 'function') {
        okBtn.focus();
      }
      return;
    }
  }
  if (event.key === 'Escape') {
    clearDomainSelectionWarning();
    const savedPracticeLevel = currentActiveScreen === 'practice' ? selectedLevel : null;
    closeChooseLevelModal();
    if (savedPracticeLevel) {
      selectedLevel = savedPracticeLevel;
    }
    closeProfileDropdown();
    closeNotificationsDropdown();
    closeProfileModal();
    closeMotivationModal();
    closeCertificateModal();
    closeAllCertificatesModal();
    closeLevelCompletionModal();
    closeInstagramShareModal();
    closeLinkedInShareModal();
  }
});

// Global helpers for certificate interactions
window.viewCertificate = (domain, level, completionDate) => {
  const status = checkLevelCompletion(domain, level, scenarios, state);
  if (!status.isCompleted) {
    console.warn(`Certificate not eligible for ${domain} (${level}): ${status.completedCount}/20 completed.`);
    return;
  }
  const learnerName = getLearnerDisplayName(user, currentUsername);
  openCertificateModal({
    domain,
    level,
    userName: learnerName,
    completionDate: completionDate || status.completionDate || formatCompletionDate(Date.now())
  });
};

window.downloadCertificateDirect = (domain, level, completionDate) => {
  const status = checkLevelCompletion(domain, level, scenarios, state);
  if (!status.isCompleted) {
    console.warn(`Certificate download not eligible for ${domain} (${level}): ${status.completedCount}/20 completed.`);
    return;
  }
  const learnerName = getLearnerDisplayName(user, currentUsername);
  currentCertificateTarget = {
    domain,
    level,
    userName: learnerName,
    completionDate: completionDate || status.completionDate || formatCompletionDate(Date.now())
  };
  void downloadCertificateImage(currentCertificateTarget);
};

window.practiceDomainAndLevel = async (domain, level) => {
  if (!isDomainUnlocked(domain, scenarios, state)) {
    onLockedDomainClick(domain);
    return;
  }
  if (!isLevelUnlocked(domain, level, scenarios, state)) {
    onLockedLevelClick(domain, level);
    return;
  }
  selectedDomain = domain;
  selectedLevel = level;
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  updateStartPracticeUI();
  await startPracticeSession();
};


// --- Numbered Mission Progression Map State & Helpers ---
let mapScrollPositions = {};

function showMapNotice(msg) {
  const noticeEl = $('missionMapNotice');
  if (!noticeEl) return;
  noticeEl.textContent = msg;
  noticeEl.hidden = false;
  noticeEl.style.display = 'block';
  clearTimeout(noticeEl._timeout);
  noticeEl._timeout = setTimeout(() => {
    noticeEl.hidden = true;
    noticeEl.style.display = 'none';
  }, 4000);
}

let missionMapResizeBound = false;
let missionMapResizeRaf = null;
let missionMapWindowScrollBound = false;

function openMissionMap(domain, level, restoreScroll = false) {
  if (domain) selectedDomain = domain;
  if (level) selectedLevel = level;
  if (!selectedDomain) selectedDomain = 'Banking';
  if (!selectedLevel) selectedLevel = 'Beginner';
  void loadDomainScenarios(selectedDomain, { includeSql: true });

  const chooseModal = $('chooseLevelModal');
  if (chooseModal) {
    chooseModal.hidden = true;
    chooseModal.style.display = 'none';
  }
  document.body.style.overflow = '';

  showScreen('missionMap');
  renderMissionMap(selectedDomain, selectedLevel);

  if (!missionMapResizeBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    missionMapResizeBound = true;
    window.addEventListener('resize', () => {
      const mapScreen = $('missionMap');
      if (!mapScreen || !mapScreen.classList.contains('active')) return;
      if (missionMapResizeRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(missionMapResizeRaf);
      }
      if (typeof requestAnimationFrame === 'function') {
        missionMapResizeRaf = requestAnimationFrame(() => {
          missionMapResizeRaf = null;
          renderMissionMap(selectedDomain, selectedLevel);
        });
      } else {
        renderMissionMap(selectedDomain, selectedLevel);
      }
    });
  }

  const viewport = $('missionMapViewport');
  const key = `${selectedDomain}_${selectedLevel}`;
  const isNestedScroller = Boolean(viewport && viewport.scrollHeight > viewport.clientHeight + 2);

  if (restoreScroll && typeof mapScrollPositions[key] === 'number') {
    if (isNestedScroller) {
      viewport.scrollTop = mapScrollPositions[key];
    } else if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      requestAnimationFrame(() => window.scrollTo(0, mapScrollPositions[key]));
    }
  } else {
    scrollToActiveMapNode();
  }

  if (viewport) {
    viewport.onscroll = () => {
      if (viewport.scrollHeight > viewport.clientHeight + 2) {
        mapScrollPositions[`${selectedDomain}_${selectedLevel}`] = viewport.scrollTop;
      }
    };
  }

  if (!missionMapWindowScrollBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    missionMapWindowScrollBound = true;
    window.addEventListener('scroll', () => {
      const mapScreen = $('missionMap');
      if (!mapScreen || !mapScreen.classList.contains('active')) return;
      mapScrollPositions[`${selectedDomain}_${selectedLevel}`] = window.scrollY || window.pageYOffset || 0;
    }, { passive: true });
  }
}

function scrollToActiveMapNode() {
  requestAnimationFrame(() => {
    const viewport = $('missionMapViewport');
    if (!viewport) return;
    const activeNode = viewport.querySelector('.map-node.available') ||
                       viewport.querySelector('.map-node.completed:last-of-type') ||
                       viewport.querySelector('.map-node');
    if (activeNode) {
      const reducedMotion = typeof window !== 'undefined' &&
                            typeof window.matchMedia === 'function' &&
                            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const behavior = reducedMotion ? 'auto' : 'smooth';
      if (viewport.scrollHeight > viewport.clientHeight + 2) {
        const viewportHeight = viewport.clientHeight;
        const nodeTop = activeNode.offsetTop;
        const nodeHeight = activeNode.clientHeight;
        viewport.scrollTo({
          top: Math.max(0, nodeTop - (viewportHeight / 2) + (nodeHeight / 2)),
          behavior
        });
      } else if (typeof activeNode.scrollIntoView === 'function') {
        activeNode.scrollIntoView({ block: 'center', behavior });
      }
    }
  });
}

function switchMapLevel(level) {
  if (selectedDomain && !isLevelUnlocked(selectedDomain, level, scenarios, state)) {
    onLockedLevelClick(selectedDomain, level);
    return;
  }
  selectedLevel = level;
  renderMissionMap(selectedDomain, selectedLevel);
  scrollToActiveMapNode();
}

function exitMissionMapToExplore() {
  showScreen('home');
}

function backFromPractice() {
  if (selectedDomain && selectedLevel) {
    openMissionMap(selectedDomain, selectedLevel, true);
  } else {
    goHome();
  }
}

function renderMissionMap(domain, level) {
  const canvas = $('missionMapCanvas');
  const titleEl = $('missionMapDomainTitle');
  const iconEl = $('missionMapDomainIcon');
  const levelBadge = $('missionMapLevelBadge');
  const countEl = $('missionMapSolvedCount');

  if (titleEl) titleEl.textContent = domain;
  if (iconEl) {
    const meta = DOMAIN_METAS[domain] || { icon: '📁' };
    iconEl.textContent = meta.icon;
  }
  if (levelBadge) {
    levelBadge.textContent = level;
    levelBadge.setAttribute('data-level', (level || '').toLowerCase());
  }

  ['Beginner', 'Intermediate', 'Expert'].forEach(l => {
    const tab = $(`mapTier${l}Btn`);
    if (tab) tab.classList.toggle('active', l === level);
  });

  const pool = scenarios.filter(s => s.domain === domain && s.level === level);
  const total = pool.length;

  if (total === 0) {
    if (!fullScenariosLoaded && fullScenariosPromise) {
      if (canvas) canvas.innerHTML = '<div style="color:#94a3b8;text-align:center;padding:40px 0;">Loading scenarios…</div>';
      if (countEl) countEl.textContent = '…';
      return;
    }
    if (scenarioCatalogError) {
      if (canvas) canvas.innerHTML = '<div style="color:#94a3b8;text-align:center;padding:40px 0;">Could not load scenarios. <button type="button" class="action secondary sm" onclick="retryLoadScenarioCatalog()">Retry</button></div>';
      if (countEl) countEl.textContent = '0/0';
      return;
    }
    if (canvas) canvas.innerHTML = '<div style="color:#94a3b8;text-align:center;padding:40px 0;">No scenarios found for this tier.</div>';
    if (countEl) countEl.textContent = '0/0';
    return;
  }

  const completedCount = pool.filter(s => isCompleted(s, state.entries[s.id])).length;
  if (countEl) countEl.textContent = `${completedCount}/${total}`;

  const viewportEl = $('missionMapViewport');
  const canvasWidth = (canvas && canvas.clientWidth) || 0;
  const rawWidth = canvasWidth ||
                   (viewportEl && viewportEl.clientWidth ? viewportEl.clientWidth - 24 : 0) ||
                   (typeof window !== 'undefined' && window.innerWidth ? Math.min(window.innerWidth - 56, 1120) : 1040) ||
                   1040;
  const W = Math.round(Math.min(1120, Math.max(220, rawWidth)));
  const cols = W >= 840 ? 5 : W >= 560 ? 4 : W >= 280 ? 3 : 2;
  const padX = Math.round(Math.max(36, Math.min(82, W * 0.08)));
  const colStep = cols > 1 ? (W - 2 * padX) / (cols - 1) : 0;
  const rows = Math.ceil(total / cols);
  const rowHeight = cols >= 5 ? 104 : cols >= 4 ? 100 : 92;
  const waveAmp = cols >= 5 ? 15 : cols >= 4 ? 11 : 7;
  const Y0 = cols >= 5 ? 56 : 50;
  const H = Y0 + Math.max(0, rows - 1) * rowHeight + 66;

  let firstAvailableFound = false;
  const nodeData = pool.map((s, i) => {
    const row = Math.floor(i / cols);
    const colInRow = i % cols;
    const visualCol = (row % 2 === 0) ? colInRow : (cols - 1 - colInRow);
    const xi = Math.round(padX + visualCol * colStep);
    const yi = Math.round(Y0 + row * rowHeight + Math.sin(i * 0.95) * waveAmp);
    const isDone = isCompleted(s, state.entries[s.id]);

    let isUnlocked = false;
    if (i === 0) {
      isUnlocked = true;
    } else {
      const prevDone = isCompleted(pool[i - 1], state.entries[pool[i - 1].id]);
      isUnlocked = prevDone || isDone;
    }

    let status = 'locked';
    if (isDone) {
      status = 'completed';
    } else if (isUnlocked && !firstAvailableFound) {
      status = 'available';
      firstAvailableFound = true;
    } else {
      status = 'locked';
    }

    return { scenario: s, index: i, x: xi, y: yi, status, isDone, isUnlocked };
  });

  function buildRiverTrailSegment(p1, p2) {
    const row1 = Math.floor(p1.index / cols);
    const row2 = Math.floor(p2.index / cols);
    if (row1 === row2) {
      const cx = (p1.x + p2.x) / 2;
      return ` C ${cx} ${p1.y}, ${cx} ${p2.y}, ${p2.x} ${p2.y}`;
    }
    const turnDir = (row1 % 2 === 0) ? 1 : -1;
    const turnOut = Math.round(Math.min(54, Math.max(26, padX * 0.78)));
    return ` C ${p1.x + turnDir * turnOut} ${p1.y}, ${p2.x + turnDir * turnOut} ${p2.y}, ${p2.x} ${p2.y}`;
  }

  let fullPathD = `M ${nodeData[0].x} ${nodeData[0].y}`;
  for (let i = 0; i < total - 1; i++) {
    fullPathD += buildRiverTrailSegment(nodeData[i], nodeData[i + 1]);
  }

  let activeIndex = nodeData.findIndex(n => n.status === 'available');
  if (activeIndex === -1) {
    activeIndex = total - 1;
  }
  let activePathD = '';
  if (activeIndex > 0) {
    activePathD = `M ${nodeData[0].x} ${nodeData[0].y}`;
    for (let i = 0; i < activeIndex; i++) {
      activePathD += buildRiverTrailSegment(nodeData[i], nodeData[i + 1]);
    }
  }

  let svgHtml = `
    <svg class="mission-map-svg-trail" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <filter id="trailGlow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="0" stdDeviation="3.5" flood-color="#22d3ee" flood-opacity="0.55"/>
        </filter>
      </defs>
      <path d="${fullPathD}" stroke="rgba(30, 58, 95, 0.55)" stroke-width="14" stroke-linecap="round" stroke-linejoin="round" fill="none" />
      <path d="${fullPathD}" stroke="rgba(34, 211, 238, 0.48)" stroke-width="2.5" stroke-dasharray="2 10" stroke-linecap="round" fill="none" filter="url(#trailGlow)" />
      ${activePathD ? `
        <path d="${activePathD}" stroke="rgba(13, 148, 136, 0.65)" stroke-width="8" stroke-linecap="round" fill="none" filter="url(#trailGlow)" />
        <path d="${activePathD}" stroke="#67e8f9" stroke-width="2.5" stroke-dasharray="2 10" stroke-linecap="round" fill="none" />
      ` : ''}
    </svg>
  `;

  let nodesHtml = nodeData.map(node => {
    const s = node.scenario;
    const num = node.index + 1;
    let badgeHtml = '';
    let clickHandler = '';
    let ariaLabel = '';

    if (node.status === 'completed') {
      badgeHtml = `<span class="map-node-badge completed-badge" aria-hidden="true">✓</span>`;
      clickHandler = `openCompletedReviewModal('${s.id}', ${num})`;
      ariaLabel = `Scenario ${num}: Completed. Click to review answer.`;
    } else if (node.status === 'available') {
      badgeHtml = `<span class="map-node-badge available-badge" aria-hidden="true">▶</span>`;
      clickHandler = `openScenario('${s.id}')`;
      ariaLabel = `Scenario ${num}: Available. Click to start practice.`;
    } else {
      badgeHtml = `<span class="map-node-badge locked-badge" aria-hidden="true">${uiSvgIcon('lock', 12)}</span>`;
      const prevNum = num - 1;
      clickHandler = `showMapNotice('Complete Scenario ${prevNum} first to unlock Scenario ${num}')`;
      ariaLabel = `Scenario ${num}: Locked. Complete Scenario ${prevNum} to unlock.`;
    }

    return `
      <button type="button"
              class="map-node ${node.status}"
              style="left:${(node.x / W * 100).toFixed(2)}%; top:${node.y}px;"
              onclick="${clickHandler}"
              aria-label="${ariaLabel}">
        <span class="map-node-number">${num}</span>
        ${badgeHtml}
      </button>
    `;
  }).join('');

  if (canvas) {
    canvas.style.height = `${H}px`;
    canvas.innerHTML = svgHtml + nodesHtml;
  }
}

// --- Completed Answer Review Panel (Read-Only) ---
function openCompletedReviewModal(scenarioId, nodeNumber) {
  const s = scenarios.find(item => item.id === scenarioId);
  if (!s) return;

  const modal = $('completedReviewModal');
  if (!modal) return;

  const titleEl = $('reviewModalTitle');
  const domainBadgeEl = $('reviewDomainBadge');
  const questionEl = $('reviewBusinessQuestion');
  const thinkingEl = $('reviewLearnerThinking');
  const scoreBadgeEl = $('reviewScoreBadge');
  const feedbackEl = $('reviewFeedbackText');
  const sqlCodeEl = $('reviewSqlCode');

  if (titleEl) titleEl.textContent = `Scenario ${nodeNumber}: ${s.id}`;
  if (domainBadgeEl) domainBadgeEl.textContent = `${s.domain} · ${s.level}`;
  if (questionEl) questionEl.textContent = s.business_scenario || s.question || '';

  const e = state.entries[s.id] || {};

  const savedThinking = (e.thinking && e.thinking.response) || e.thinkingAnswer || e.response || '';
  if (thinkingEl) {
    if (savedThinking && savedThinking.trim()) {
      thinkingEl.textContent = savedThinking.trim();
      thinkingEl.classList.remove('empty-review-notice');
    } else {
      thinkingEl.innerHTML = '<span class="empty-review-notice">Saved answer unavailable</span>';
    }
  }

  const score = typeof e.score === 'number'
    ? e.score
    : (typeof e.thinkingScore === 'number'
      ? e.thinkingScore
      : (typeof e.assessment?.score === 'number' ? e.assessment.score : null));
  const feedback = e.feedback || e.assessment?.message || e.evaluation?.message || '';

  if (scoreBadgeEl) {
    if (score !== null) {
      scoreBadgeEl.style.display = 'inline-flex';
      scoreBadgeEl.textContent = `Score: ${score}/10 ${score >= 7 ? '✓ Passed' : ''}`;
      scoreBadgeEl.style.borderColor = score >= 7 ? '#10b981' : '#f59e0b';
      scoreBadgeEl.style.color = score >= 7 ? '#34d399' : '#fbbf24';
      scoreBadgeEl.style.background = score >= 7 ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)';
    } else {
      scoreBadgeEl.style.display = 'none';
    }
  }

  if (feedbackEl) {
    if (feedback && feedback.trim()) {
      feedbackEl.textContent = feedback.trim();
      feedbackEl.style.display = 'block';
    } else if (score === null) {
      feedbackEl.innerHTML = '<span class="empty-review-notice">No score or feedback recorded</span>';
      feedbackEl.style.display = 'block';
    } else {
      feedbackEl.style.display = 'none';
    }
  }

  const savedSql = e.sql || e.unlockedSql || e.revealedSql || '';
  if (sqlCodeEl) {
    if (savedSql && savedSql.trim()) {
      sqlCodeEl.textContent = savedSql.trim();
      sqlCodeEl.style.color = '#38bdf8';
    } else {
      sqlCodeEl.textContent = '-- SQL was not generated or saved for this scenario';
      sqlCodeEl.style.color = '#64748b';
    }
  }

  modal.hidden = false;
  modal.style.display = 'flex';
}

function closeCompletedReviewModal() {
  const modal = $('completedReviewModal');
  if (modal) {
    modal.hidden = true;
    modal.style.display = 'none';
  }
}

Object.assign(window,{
  openMissionMap,renderMissionMap,switchMapLevel,showMapNotice,
  openCompletedReviewModal,closeCompletedReviewModal,backFromPractice,exitMissionMapToExplore,
  selectDomain,selectLevel,selectCatalogLevel,openScenarioFromModal,renderChooseLevelScenarios,
  startPracticeSession,cancelGoogleLoginPopup,requestGoogleLogin,
  openChooseLevelModal,closeChooseLevelModal,showChooseLevelNotice,getAvailableDomains,toggleAdditionalDomains,
  openLoginModal,closeLoginModal,updateStartPracticeUI,
  handleProfileGoogleSignIn,
  openPaywallModal,closePaywallModal,payCourseUnlockWithRazorpay,
  savePendingAuthIntent,readPendingAuthIntent,clearPendingAuthIntent,resumePendingAuthIntent,
  evaluatePlan,evaluateSql,nextScenario,goHome,
  generateSql,copySqlAndOpenFiddle,copyAllScripts,
  copySetup,copyQuery,runDbFiddle,resetProgress,importOldHistory,importGuestProgress,importCloudHistory,
  retrySync,signInWithGoogle,signOut,installApp,
  showScreen,openScenario,showSampleThinking,improveLogic,compareExpert,closeCompare,
  useStarterSql,showStepSql,closeStepSql,selectSampleTable,setSchemaTab,practiceDomain,
  selectSchemaTableCard,viewSelectedTableSampleData,switchTableDetailMode,syncInteractiveSchemaSelection,renderSelectedSchemaDetail,
  filterScenarioSearch,filterProgressDomain,filterProgressStatus,filterProgressSearch,
  setDomainTrack,openOnboarding,closeOnboarding,toggleLandscapeMode,
  toggleProfileDropdown,closeProfileDropdown,openProfileModal,closeProfileModal,
  handleModalAuthAction,openMyProgress,handleProfileSignOut,openAdminPortal,
  copySchemaAndOpenFiddle,buildFiddlePracticePackage,isCompleted,isAttempted,
  copyLearnerSql,clearLearnerSql,updateSqlEditorView,resetCurrentSqlSession,
  saveFirstTimeUsername,validateUsernameField,closeUsernameModal,
  openProfileSetupModal,closeProfileSetupModal,saveProfileContactDetails,
  toggleEditProfileContactForm,saveProfileModalContactChanges,validateAndFormatIndianMobile,
  checkAdminStatus,retryUserAccessCheck,
  openMotivationPopup,closeMotivationModal,handleMotivationRetry,handleMotivationNext,playThinkingScoreSound,
  openLevelCompletionModal,closeLevelCompletionModal,
  handleViewCertificateFromAchievement,handleDownloadCertificateFromAchievement,
  startNextLevel,handlePracticeAgain,
  openCertificateModal,closeCertificateModal,
  navigateToInstagramSharePage,navigateToLinkedInSharePage,returnToCertificatePage,handleCertContinueNextLevel,
  openInstagramShareModal,closeInstagramShareModal,
  handleDownloadInstagramImage,handleCopyInstagramCaption,handleShareToInstagram,handleOpenInstagramWeb,
  openLinkedInShareModal,closeLinkedInShareModal,
  handleDownloadLinkedInImage,handleCopyLinkedInCaption,handleShareToLinkedIn,
  openAllCertificatesModal,closeAllCertificatesModal,filterAllCertificatesModal,
  handleDownloadCertificatePng,handlePrintCertificatePdf,
  renderCertificatesSection,
  checkLevelCompletion,getEarnedCertificates,getAllCertificatesStatus,
  toggleNotificationsDropdown,closeNotificationsDropdown,markAllNotificationsRead,handleNotificationAction,
  updateNotificationsUI,
  sqlEngineManager,
  selectMandatoryFeedbackEmoji,
  onMandatoryFeedbackInput,
  submitMandatoryLevelFeedback,
  onLockedLevelClick,
  onLockedDomainClick,
  closeProgressionNoticeModal,
  handleProgressionNoticeAction,
  startNextDomain,
  openMandatoryLevelFeedbackModal,
  renderDomainAndLevelPickers,
  getDomainManagerPersona,
  getConversationLearnerName,
  refreshConversationLearnerIdentity,
  getScenarioConversationDialogue,
  toggleSchemaSampleCard,
  openEmptyThinkingModal,
  closeEmptyThinkingModal,
  scenarioVideos,
  getScenarioVideoUrl,
  syncScenarioVideoState,
  playScenarioVideo,
  replayScenarioVideo,
  toggleScenarioVideoPlayPause,
  toggleScenarioVideoSpeed,
  cleanupScenarioVideo,
  isSandboxSessionActive,
  getSandboxState,
  saveSandboxState,
  clearSandboxSession,
  updateSandboxUI,
  openSandboxAuthModal,
  closeSandboxAuthModal,
  handleSandboxSignInClick,
  startSandboxSession
});
try {
  initLandscapeMode();
  initNotificationsState(null);
  renderProfileAvatar();
  scenarios = buildInitialScenarioStubs();
  ids = new Set(scenarios.map(s => s.id));
  data = {
    scenarios,
    assets: { ...DOMAIN_SCHEMA_ASSETS }
  };
  state = EMPTY();
  document.querySelectorAll('.domain,.level').forEach(el=>{
    el.setAttribute('role','button');el.tabIndex=0;
    el.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();el.click();}});
  });
  const thinkingEl = $('thinking');
  if (thinkingEl) {
    thinkingEl.addEventListener('input',()=>{
      activeEvaluateRequestToken += 1;
      const evalBtn = $('evaluate');
      if (evalBtn) {
        evalBtn.disabled = false;
        evalBtn.removeAttribute('aria-busy');
      }
      if (!user || !user.id) return;
      const prev = entry();
      if (isCompleted(current, prev)) {
        changeEntry({
          thinking: readThinking(),
          completed: true,
          status: 'completed'
        }, false);
        updateGates();
        return;
      }
      changeEntry({
        thinking: readThinking(),
        assessment: null,
        evaluation: null,
        score: null,
        thinkingScore: null,
        feedback: '',
        completed: false,
        status: 'in_progress',
        fiddleFingerprint: null,
        evaluationFingerprint: null,
        evaluationResult: null
      }, false);
      renderAssessment(null);
      if(typeof renderSqlEvaluation==='function') renderSqlEvaluation(null);
      updateGates();
    });
    thinkingEl.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void evaluatePlan();
      }
    });
  }
  const sqlInput = $('learnerSql');
  if (sqlInput) {
    sqlInput.addEventListener('input', () => {
      if (!user || !user.id) return;
      changeEntry({ sql: sqlInput.value, fiddleFingerprint: null, evaluationFingerprint: null, evaluationResult: null });
      renderSqlEvaluation(null);
      updateSqlEditorView();
      updateGates();
    });
    sqlInput.addEventListener('scroll', syncEditorScroll);
    sqlInput.addEventListener('keydown', event => {
      if (event.key === 'Tab') {
        event.preventDefault();
        const start = sqlInput.selectionStart;
        const end = sqlInput.selectionEnd;
        const val = sqlInput.value;
        sqlInput.value = val.substring(0, start) + '  ' + val.substring(end);
        sqlInput.selectionStart = sqlInput.selectionEnd = start + 2;
        sqlInput.dispatchEvent(new Event('input'));
      } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        evaluateSql();
      }
    });
  }
  const solutionHelpEl = $('solutionHelp');
  if (solutionHelpEl) {
    solutionHelpEl.addEventListener('toggle',()=>{
      if(solutionHelpEl.open && current && stage(current,entry())==='verified'){
        if ($('pseudo')) $('pseudo').textContent=current.pseudo;
        if ($('referenceSql')) $('referenceSql').textContent=current.sql;
        changeEntry({answerViewed:true});
      }
    });
  }
  selectedDomain = null;
  selectedLevel = null;
  current = null;
  setDomainTrack('all');
  if (isSandboxSessionActive()) {
    const sb = getSandboxState();
    state = { version: 2, resetAt: 0, entries: sb.entries || {} };
    updateSandboxUI();
  }
  updateProgress();
  renderDomainAndLevelPickers();
  renderScenarioCatalog();
  updateStartPracticeUI();
  initAppChrome();
  window.selectFeedbackEmoji = selectFeedbackEmoji;
  window.fetchUserFeedbackFromSupabase = fetchUserFeedbackFromSupabase;
  window.saveSubmittedFeedback = saveSubmittedFeedback;
  window.loadDomainScenarios = loadDomainScenarios;
  window.loadDomainAnswerSql = loadDomainAnswerSql;
  window.retryLoadScenarioCatalog = () => (selectedDomain ? loadDomainScenarios(selectedDomain, { includeSql: true, forceRetry: true }) : loadFullScenariosInBackground(true));
  void initAuth();
  if ('serviceWorker' in navigator) {
    if (document.readyState === 'complete') {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    } else {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }, { once: true });
    }
  }
} catch(error) {
  if ($('syncStatus')) $('syncStatus').textContent='Could not load exercises. Reconnect and reload this page.';
  console.error(error);
}
