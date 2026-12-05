/**
 * EchoPocket — Main Application UI Controller
 *
 * Features:
 * - Hierarchical Directory Browser (create nested folders, upload audio/ZIP directly into any folder)
 * - Direct inline 0.1-increment speed stepper right on the Player screen
 * - 5-second (configurable) rewind/forward + prev/next track + A-B repeat + sleep timer
 * - Lock screen button toggle (Media Session API)
 * - Clear 2-step uninstall flow (clears IndexedDB, Cache Storage, and Service Workers)
 */

import * as db from './db.js';
import { buildDemoTracks } from './demo-audio.js';
import { AudioPlayerController } from './player.js';
import {
  cleanPlaylistName,
  cleanTrackTitle,
  clamp,
  compareNatural,
  evaluateHorizontalSwipe,
  evaluateSwipeBackGesture,
  evaluateSwipeDownGesture,
  evaluateSwipeUpGesture,
  formatBytes,
  formatRelativeTime,
  formatTime,
  inferAudioMimeType,
  isIosNonStandalone,
  isSupportedAudioFile,
  isZipFile,
} from './utils.js';
import {
  extractZipEntryBlob,
  groupZipEntriesByFolder,
  listZipAudioEntries,
} from './zip.js';

const DIAL_CIRCUMFERENCE = 2 * Math.PI * 74; // r=74 in index.html SVG

const state = {
  activeTab: 'player', // 'player' | 'library' | 'settings'
  libraryMode: 'folders', // 'folders' | 'favorites' | 'history'
  allFolders: [],
  allTracks: [],
  favorites: [],
  history: [],
  currentFolderId: null, // null = root ('__root__')
  navHistoryStack: [null],
  childFolders: [],
  directTracks: [],
  searchQuery: '',
  searchOpen: false,
  reorderMode: false,
  selectionMode: false,
  selectedTrackIds: new Set(),
  modalMode: 'create', // 'create' | 'rename' | 'rename-track'
  modalTargetFolderId: null,
  modalTargetTrackId: null,
  menuTargetFolderId: null,
  menuTargetTrackId: null,
  moveContext: null, // { type: 'folder', folderId } | { type: 'tracks', trackIds, sourceFolderId }
  isScrubbing: false,
  scrubPreviewTime: 0,
  toastTimer: null,
  isImporting: false,
  isSubmittingModal: false,
  isMovingTrack: false,
  isDeleting: false,
};

const player = new AudioPlayerController();
const desktopMedia = window.matchMedia('(min-width: 900px)');
const reducedMotionMedia = window.matchMedia('(prefers-reduced-motion: reduce)');

const $ = (id) => document.getElementById(id);

const els = {
  audioFileInput: $('audioFileInput'),
  zipFileInput: $('zipFileInput'),
  iosBanner: $('iosBanner'),
  iosBannerClose: $('iosBannerClose'),
  offlineChip: $('offlineChip'),
  offlineLabel: $('offlineLabel'),
  viewsContainer: $('viewsContainer'),
  viewPlayer: $('viewPlayer'),
  viewLibrary: $('viewLibrary'),
  viewSettings: $('viewSettings'),

  // Player
  playerEmpty: $('playerEmpty'),
  playerStage: $('playerStage'),
  playerDragHandle: $('playerDragHandle'),
  emptyCreateFolderBtn: $('emptyCreateFolderBtn'),
  emptyImportBtn: $('emptyImportBtn'),
  emptyDemoBtn: $('emptyDemoBtn'),
  emptyCloudGuideBtn: $('emptyCloudGuideBtn'),
  deckPlaylistPill: $('deckPlaylistPill'),
  deckTrackPos: $('deckTrackPos'),
  btnFavoriteTrack: $('btnFavoriteTrack'),
  iconStarOutline: $('iconStarOutline'),
  iconStarFilled: $('iconStarFilled'),
  studioDial: $('studioDial'),
  dialProgressArc: $('dialProgressArc'),
  dialSpeedReadout: $('dialSpeedReadout'),
  nowTitle: $('nowTitle'),
  statusBadges: $('statusBadges'),
  scrubberWrap: $('scrubberWrap'),
  scrubberFill: $('scrubberFill'),
  scrubberThumb: $('scrubberThumb'),
  scrubberAbRange: $('scrubberAbRange'),
  scrubberPinA: $('scrubberPinA'),
  scrubberPinB: $('scrubberPinB'),
  timeCurrent: $('timeCurrent'),
  timeDuration: $('timeDuration'),
  abDock: $('abDock'),
  abTimeA: $('abTimeA'),
  abMinusA: $('abMinusA'),
  abPlusA: $('abPlusA'),
  abPointBGroup: $('abPointBGroup'),
  abTimeB: $('abTimeB'),
  abMinusB: $('abMinusB'),
  abPlusB: $('abPlusB'),
  abClearBtn: $('abClearBtn'),
  btnPrevTrack: $('btnPrevTrack'),
  btnSkipBack: $('btnSkipBack'),
  skipBackLabel: $('skipBackLabel'),
  btnPlayPause: $('btnPlayPause'),
  iconPlay: $('iconPlay'),
  iconPause: $('iconPause'),
  btnSkipFwd: $('btnSkipFwd'),
  skipFwdLabel: $('skipFwdLabel'),
  btnNextTrack: $('btnNextTrack'),
  btnSpeedDown: $('btnSpeedDown'),
  btnSpeedReset: $('btnSpeedReset'),
  speedVal: $('speedVal'),
  speedResetHint: $('speedResetHint'),
  btnSpeedUp: $('btnSpeedUp'),
  btnAB: $('btnAB'),
  abVal: $('abVal'),
  btnRepeat: $('btnRepeat'),
  repeatVal: $('repeatVal'),
  btnSleep: $('btnSleep'),
  sleepVal: $('sleepVal'),
  btnLockMode: $('btnLockMode'),
  lockModeVal: $('lockModeVal'),

  // Library (3-mode switcher + Minimal Directory Browser + Favorites + History)
  favCountBadge: $('favCountBadge'),
  historyCountBadge: $('historyCountBadge'),
  foldersModePane: $('foldersModePane'),
  favoritesModePane: $('favoritesModePane'),
  historyModePane: $('historyModePane'),
  breadcrumbTrail: $('breadcrumbTrail'),
  playlistHeaderCard: $('playlistHeaderCard'),
  playlistHeading: $('playlistHeading'),
  playlistSubmeta: $('playlistSubmeta'),
  btnPlayAllNested: $('btnPlayAllNested'),
  btnToggleSearch: $('btnToggleSearch'),
  btnOpenAddSheet: $('btnOpenAddSheet'),
  btnPlaylistMenu: $('btnPlaylistMenu'),
  reorderBar: $('reorderBar'),
  btnExitReorderMode: $('btnExitReorderMode'),
  selectionBar: $('selectionBar'),
  selectionCountLabel: $('selectionCountLabel'),
  btnSelectAllTracks: $('btnSelectAllTracks'),
  btnExitSelectMode: $('btnExitSelectMode'),
  btnBatchMoveTracks: $('btnBatchMoveTracks'),
  btnBatchDeleteTracks: $('btnBatchDeleteTracks'),
  searchWrap: $('searchWrap'),
  trackSearchInput: $('trackSearchInput'),
  trackSearchClear: $('trackSearchClear'),
  folderSectionLabel: $('folderSectionLabel'),
  folderList: $('folderList'),
  trackSectionLabel: $('trackSectionLabel'),
  trackList: $('trackList'),
  libraryEmpty: $('libraryEmpty'),
  libraryEmptyTitle: $('libraryEmptyTitle'),
  libraryEmptyDesc: $('libraryEmptyDesc'),
  libEmptyAddAudioBtn: $('libEmptyAddAudioBtn'),
  libEmptyCreateFolderBtn: $('libEmptyCreateFolderBtn'),
  libEmptyDemoBtn: $('libEmptyDemoBtn'),
  libCloudGuideBtn: $('libCloudGuideBtn'),
  favoritesSubmeta: $('favoritesSubmeta'),
  btnPlayAllFavorites: $('btnPlayAllFavorites'),
  favoriteList: $('favoriteList'),
  favoritesEmpty: $('favoritesEmpty'),
  historySubmeta: $('historySubmeta'),
  btnClearHistory: $('btnClearHistory'),
  historyList: $('historyList'),
  historyEmpty: $('historyEmpty'),

  // Settings & Uninstall
  statPlaylists: $('statPlaylists'),
  statTracks: $('statTracks'),
  statSize: $('statSize'),
  persistBadge: $('persistBadge'),
  btnSettingsDemo: $('btnSettingsDemo'),
  uninstallDoneBox: $('uninstallDoneBox'),
  btnClearAllData: $('btnClearAllData'),

  // Mini Player & Tabs
  miniPlayer: $('miniPlayer'),
  miniProgressFill: $('miniProgressFill'),
  miniInfoBtn: $('miniInfoBtn'),
  miniTitle: $('miniTitle'),
  miniSub: $('miniSub'),
  miniSkipBack: $('miniSkipBack'),
  miniPlayPause: $('miniPlayPause'),
  miniIconPlay: $('miniIconPlay'),
  miniIconPause: $('miniIconPause'),
  tabBar: $('tabBar'),

  // Sheets & Modals
  addActionSheet: $('addActionSheet'),
  addSheetTargetLabel: $('addSheetTargetLabel'),
  btnCreateFolder: $('btnCreateFolder'),
  btnImportAudio: $('btnImportAudio'),
  btnImportZip: $('btnImportZip'),
  sleepSheet: $('sleepSheet'),
  playlistModal: $('playlistModal'),
  playlistModalTitle: $('playlistModalTitle'),
  playlistModalHint: $('playlistModalHint'),
  playlistForm: $('playlistForm'),
  playlistNameInput: $('playlistNameInput'),
  playlistMenuSheet: $('playlistMenuSheet'),
  playlistMenuTitle: $('playlistMenuTitle'),
  menuToggleSelect: $('menuToggleSelect'),
  menuSortPlaylist: $('menuSortPlaylist'),
  menuToggleReorder: $('menuToggleReorder'),
  menuMovePlaylist: $('menuMovePlaylist'),
  menuMoveAllFolderTracks: $('menuMoveAllFolderTracks'),
  menuRenamePlaylist: $('menuRenamePlaylist'),
  menuDeletePlaylist: $('menuDeletePlaylist'),
  trackMenuSheet: $('trackMenuSheet'),
  trackMenuTitle: $('trackMenuTitle'),
  menuMoveTrack: $('menuMoveTrack'),
  menuRenameTrack: $('menuRenameTrack'),
  menuDeleteTrack: $('menuDeleteTrack'),
  movePickerSheet: $('movePickerSheet'),
  movePickerTitle: $('movePickerTitle'),
  movePickerDesc: $('movePickerDesc'),
  movePickerList: $('movePickerList'),
  moveNewFolderForm: $('moveNewFolderForm'),
  moveNewFolderInput: $('moveNewFolderInput'),
  cloudGuideSheet: $('cloudGuideSheet'),
  importProgressModal: $('importProgressModal'),
  importProgressTitle: $('importProgressTitle'),
  importProgressFill: $('importProgressFill'),
  importProgressDetail: $('importProgressDetail'),
  swipeBackIndicator: $('swipeBackIndicator'),
  swipeBackLabel: $('swipeBackLabel'),
  toast: $('toast'),
};

// ============================================================================
// Toast & Modals
// ============================================================================

function triggerAnimation(el, className) {
  if (!el || reducedMotionMedia.matches) return;
  el.classList.remove(className);
  void el.offsetWidth;
  el.classList.add(className);
  el.addEventListener('animationend', () => el.classList.remove(className), { once: true });
}

function showToast(message, durationMs = 2600) {
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, durationMs);
}

function formatErrorMessage(err) {
  if (err?.name === 'QuotaExceededError') {
    return '端末の空き容量が不足しています';
  }
  return err?.message || 'もう一度お試しください';
}

function runSafeAction(label, fn) {
  return Promise.resolve()
    .then(fn)
    .catch((err) => {
      console.error(`${label} failed:`, err);
      showToast(`${label}に失敗しました：${formatErrorMessage(err)}`, 4200);
    });
}

const ALL_SHEETS = () => [
  els.addActionSheet,
  els.sleepSheet,
  els.playlistModal,
  els.playlistMenuSheet,
  els.trackMenuSheet,
  els.movePickerSheet,
  els.cloudGuideSheet,
];

const sheetCloseTimers = new WeakMap();

function openSheet(sheetEl) {
  if (!sheetEl) return;
  const pending = sheetCloseTimers.get(sheetEl);
  if (pending) {
    clearTimeout(pending);
    sheetCloseTimers.delete(sheetEl);
  }
  sheetEl.classList.remove('is-closing');
  sheetEl.hidden = false;
}

function closeAllSheets({ animate = false } = {}) {
  ALL_SHEETS().forEach((s) => {
    if (!s || s.hidden) return;
    const pending = sheetCloseTimers.get(s);
    if (!animate) {
      if (pending) {
        clearTimeout(pending);
        sheetCloseTimers.delete(s);
      }
      s.classList.remove('is-closing');
      s.hidden = true;
      return;
    }
    if (s.classList.contains('is-closing')) return;
    if (pending) {
      clearTimeout(pending);
      sheetCloseTimers.delete(s);
    }
    s.classList.add('is-closing');
    const tid = setTimeout(() => {
      sheetCloseTimers.delete(s);
      if (s.classList.contains('is-closing')) {
        s.classList.remove('is-closing');
        s.hidden = true;
      }
    }, 175);
    sheetCloseTimers.set(s, tid);
  });
}

// ============================================================================
// Navigation & Layout (Spatial Player Sheet <-> Library Transitions)
// ============================================================================

let isDismissingPlayer = false;
let dismissPlayerTimer = null;

function clearPlayerDragStyles() {
  els.viewPlayer.classList.remove('is-dragging-down', 'is-dismissing');
  els.viewPlayer.style.transition = '';
  els.viewPlayer.style.transform = '';
  els.viewPlayer.style.opacity = '';
}

function setActiveTab(tab, { animate = true } = {}) {
  if (desktopMedia.matches && tab === 'player') {
    tab = 'library';
  }
  if (dismissPlayerTimer) {
    clearTimeout(dismissPlayerTimer);
    dismissPlayerTimer = null;
  }
  const prevTab = state.activeTab;
  const changed = prevTab !== tab;
  state.activeTab = tab;

  clearPlayerDragStyles();
  isDismissingPlayer = false;

  els.viewPlayer.classList.toggle('is-active', tab === 'player');
  els.viewLibrary.classList.toggle('is-active', tab === 'library');
  els.viewSettings.classList.toggle('is-active', tab === 'settings');

  els.tabBar.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === tab);
  });

  if (tab === 'settings') {
    refreshStorageSummary().catch(() => {});
  }

  const miniJustAppeared = updateMiniPlayerVisibility();

  if (animate && changed && !desktopMedia.matches) {
    if (tab === 'player') {
      // Smooth upward "ぬわっと" rise from Library/Settings into Player
      triggerAnimation(els.viewPlayer, 'is-rising');
    } else if (tab === 'library' && prevTab === 'player') {
      // Gentle spatial reveal of Library + rising Mini-Player
      triggerAnimation(els.viewLibrary, 'is-revealing');
      if (miniJustAppeared) {
        triggerAnimation(els.miniPlayer, 'is-entering');
      }
    } else if (tab === 'settings') {
      triggerAnimation(els.viewSettings, 'is-fading');
      if (miniJustAppeared) {
        triggerAnimation(els.miniPlayer, 'is-entering');
      }
    } else if (tab === 'library') {
      triggerAnimation(els.viewLibrary, 'is-fading');
    }
  }
}

function dismissPlayerToLibrary() {
  if (desktopMedia.matches || state.activeTab !== 'player' || isDismissingPlayer) return;
  isDismissingPlayer = true;
  els.viewPlayer.classList.remove('is-dragging-down', 'is-rising');
  els.viewPlayer.classList.add('is-dismissing');

  if (dismissPlayerTimer) clearTimeout(dismissPlayerTimer);
  dismissPlayerTimer = setTimeout(() => {
    dismissPlayerTimer = null;
    isDismissingPlayer = false;
    setActiveTab('library', { animate: true });
  }, 190);
}

function updateMiniPlayerVisibility() {
  const wasHidden = els.miniPlayer.hidden;
  const showMini =
    !desktopMedia.matches &&
    Boolean(player.currentTrack) &&
    state.activeTab !== 'player';

  els.miniPlayer.hidden = !showMini;
  els.viewsContainer.classList.toggle('has-miniplayer', showMini);
  return showMini && wasHidden;
}

const THEME_COLOR_LIGHT = '#f5f2eb';
const THEME_COLOR_DARK = '#121210';

function applyTheme(theme) {
  const valid = theme === 'light' || theme === 'dark' ? theme : 'auto';
  document.documentElement.dataset.theme = valid;
  document.documentElement.style.colorScheme = valid === 'auto' ? 'light dark' : valid;
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
    if (valid === 'dark') {
      meta.setAttribute('content', THEME_COLOR_DARK);
    } else if (valid === 'light') {
      meta.setAttribute('content', THEME_COLOR_LIGHT);
    } else {
      const media = meta.getAttribute('media') || '';
      meta.setAttribute(
        'content',
        media.includes('dark') ? THEME_COLOR_DARK : THEME_COLOR_LIGHT
      );
    }
  });
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.themeOpt === valid);
  });
}

function updateNetworkChip() {
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  els.offlineChip.hidden = !isOffline;
  els.offlineLabel.textContent = 'オフライン';
}

// ============================================================================
// Folder Tree Helpers
// ============================================================================

function getFolderDisplayPath(folderId) {
  if (!folderId || folderId === db.ROOT_FOLDER_ID) return 'ライブラリ';
  const crumbs = db.buildFolderBreadcrumbs(state.allFolders, folderId);
  if (crumbs.length === 0) return 'ライブラリ';
  return crumbs.map((c) => c.name).join(' / ');
}

function getFolderPlaylistObject(folderId) {
  if (!folderId || folderId === db.ROOT_FOLDER_ID) {
    return { id: db.ROOT_FOLDER_ID, name: 'ライブラリ' };
  }
  const found = state.allFolders.find((f) => f.id === folderId);
  return found
    ? { ...found, name: getFolderDisplayPath(found.id) }
    : { id: folderId, name: 'ライブラリ' };
}

function getFolderStats(folderId) {
  const descendantIds = db.collectDescendantFolderIds(state.allFolders, folderId);
  const descSet = new Set(descendantIds);
  const subfolderCount = descendantIds.length - 1;
  let trackCount = 0;
  let bytes = 0;
  for (const t of state.allTracks) {
    if (descSet.has(t.playlistId)) {
      trackCount += 1;
      bytes += t.size || 0;
    }
  }
  return { subfolderCount, trackCount, bytes };
}

// ============================================================================
// Library Data & Directory Browser Rendering
// ============================================================================

const LIBRARY_MODES = ['folders', 'favorites', 'history'];

function getActiveLibraryPane() {
  if (state.libraryMode === 'favorites') return els.favoritesModePane;
  if (state.libraryMode === 'history') return els.historyModePane;
  return els.foldersModePane;
}

function animatePaneEnter(pane, slideFrom) {
  if (!pane || !slideFrom || reducedMotionMedia.matches) return;
  pane.classList.remove('pane-enter-left', 'pane-enter-right');
  // Force reflow so rapid consecutive swipes re-trigger the animation cleanly
  void pane.offsetWidth;
  const cls = slideFrom === 'left' ? 'pane-enter-left' : 'pane-enter-right';
  pane.classList.add(cls);
  pane.addEventListener(
    'animationend',
    () => pane.classList.remove('pane-enter-left', 'pane-enter-right'),
    { once: true }
  );
}

function setLibraryMode(mode, slideFrom = null) {
  const valid = LIBRARY_MODES.includes(mode) ? mode : 'folders';
  const prevIdx = LIBRARY_MODES.indexOf(state.libraryMode);
  const nextIdx = LIBRARY_MODES.indexOf(valid);
  const effectiveSlide =
    slideFrom || (prevIdx !== nextIdx ? (nextIdx > prevIdx ? 'right' : 'left') : null);

  state.libraryMode = valid;

  els.foldersModePane.hidden = valid !== 'folders';
  els.favoritesModePane.hidden = valid !== 'favorites';
  els.historyModePane.hidden = valid !== 'history';

  document.querySelectorAll('[data-libmode]').forEach((btn) => {
    const active = btn.dataset.libmode === valid;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  if (valid === 'favorites') {
    renderFavoritesList();
  } else if (valid === 'history') {
    renderHistoryList();
  }

  animatePaneEnter(getActiveLibraryPane(), effectiveSlide);
}

async function refreshFavoritesAndHistory() {
  const [favorites, history] = await Promise.all([
    db.listFavoriteTracks(),
    db.listPlayHistory(),
  ]);
  state.favorites = favorites;
  state.history = history;

  els.favCountBadge.textContent = String(favorites.length);
  els.favCountBadge.hidden = favorites.length === 0;

  els.historyCountBadge.textContent = String(history.length);
  els.historyCountBadge.hidden = history.length === 0;

  renderFavoritesList();
  renderHistoryList();
}

async function refreshLibrary(targetFolderId = state.currentFolderId) {
  const [allFolders, allTracks, favorites, history] = await Promise.all([
    db.listPlaylists(),
    db.listAllTracks(),
    db.listFavoriteTracks(),
    db.listPlayHistory(),
  ]);

  state.allFolders = allFolders;
  state.allTracks = allTracks;
  state.favorites = favorites;
  state.history = history;

  els.favCountBadge.textContent = String(favorites.length);
  els.favCountBadge.hidden = favorites.length === 0;
  els.historyCountBadge.textContent = String(history.length);
  els.historyCountBadge.hidden = history.length === 0;

  // Validate currentFolderId (fall back to root if deleted)
  if (
    targetFolderId &&
    targetFolderId !== db.ROOT_FOLDER_ID &&
    allFolders.some((f) => f.id === targetFolderId)
  ) {
    state.currentFolderId = targetFolderId;
  } else {
    state.currentFolderId = null;
  }

  const currentKey = state.currentFolderId || db.ROOT_FOLDER_ID;
  state.childFolders = allFolders
    .filter((f) => (f.parentId ?? null) === state.currentFolderId)
    .sort((a, b) => compareNatural(a.name, b.name));

  state.directTracks = await db.listTracksByPlaylist(currentKey);

  // Sync active player queue (folder, nested:<id>, or __favorites__) against latest DB state
  player.syncFromLibrary({
    allFolders: state.allFolders,
    allTracks: state.allTracks,
    favorites: state.favorites,
  });

  renderBreadcrumbs();
  renderFolderHeader();
  renderFolderAndTrackLists();
  renderFavoritesList();
  renderHistoryList();
  refreshStorageSummary().catch(() => {});
}

function getParentFolderLabel() {
  if (!state.currentFolderId) return 'ライブラリ';
  const cur = state.allFolders.find((f) => f.id === state.currentFolderId);
  if (!cur?.parentId) return 'ライブラリ';
  const parent = state.allFolders.find((f) => f.id === cur.parentId);
  return parent?.name || 'ライブラリ';
}

let lastFolderBackAt = 0;

/**
 * Arm a persistent history sentinel ({ epGuard: true }) directly behind our active SPA
 * slot ({ epApp: true }) so iOS Safari/PWA's native left-bezel back gesture can NEVER
 * pop past our app, reload the page, or bounce back to the Player tab.
 */
function armHistoryGuard(folderId) {
  const normalized = !folderId || folderId === db.ROOT_FOLDER_ID ? null : folderId;
  try {
    window.history.replaceState({ epGuard: true }, '');
    window.history.pushState({ epApp: true, epFolder: normalized }, '');
  } catch {
    // ignore restricted history environments
  }
}

function syncHistoryFolder(folderId) {
  const normalized = !folderId || folderId === db.ROOT_FOLDER_ID ? null : folderId;
  try {
    window.history.replaceState({ epApp: true, epFolder: normalized }, '');
  } catch {
    // ignore
  }
}

async function navigateToFolder(folderId, { slideFrom = null } = {}) {
  const normalized = !folderId || folderId === db.ROOT_FOLDER_ID ? null : folderId;

  state.searchQuery = '';
  state.searchOpen = false;
  els.trackSearchInput.value = '';
  state.reorderMode = false;
  els.reorderBar.hidden = true;
  exitSelectionMode(false);

  await refreshLibrary(normalized);
  syncHistoryFolder(normalized);

  if (slideFrom) {
    animatePaneEnter(els.foldersModePane, slideFrom);
  }
}

function goToParentFolder() {
  if (!state.currentFolderId) return;
  const cur = state.allFolders.find((f) => f.id === state.currentFolderId);
  const parentId = cur?.parentId ?? null;
  lastFolderBackAt = Date.now();
  // Pure in-app navigation (never calls window.history.back(), preventing double-back
  // collisions with iOS WebKit's native left-bezel gesture!)
  runSafeAction('フォルダの移動', () => navigateToFolder(parentId, { slideFrom: 'left' }));
}

function isAnyModalOpen() {
  return [
    els.addActionSheet,
    els.sleepSheet,
    els.playlistModal,
    els.playlistMenuSheet,
    els.trackMenuSheet,
    els.movePickerSheet,
    els.cloudGuideSheet,
    els.importProgressModal,
  ].some((el) => el && !el.hidden);
}

/**
 * Bind iOS-native touch gestures in the Library view:
 * 1. Left-edge right swipe (startX <= 44px, with touchstart preventDefault inside the 0..24px
 *    left screen margin so iOS WebKit's system back gesture never collides with in-app back
 *    or reveals a blank white history snapshot!)
 * 2. Normal horizontal swipe (left / right) -> switch smoothly between Folders ⇄ Favorites ⇄ History
 * 3. Suppress ghost clicks after any horizontal drag so swiping over a track row never opens Player tab
 */
function bindLibrarySwipes() {
  const IOS_BEZEL_GUARD_PX = 24;
  const LEFT_EDGE_PX = 44;
  let tracking = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let startTime = 0;
  let isLeftEdge = false;
  let lock = null; // null | 'horizontal' | 'vertical'
  let activePane = null;
  let suppressClickUntil = 0;

  // Capture-phase guard: block stray tap/click on track rows immediately after a horizontal swipe
  document.addEventListener(
    'click',
    (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  const resetVisuals = (immediate = false) => {
    if (activePane) {
      if (immediate) {
        activePane.style.transition = '';
        activePane.style.transform = '';
      } else {
        activePane.style.transition = 'transform 0.18s cubic-bezier(0.22, 1, 0.36, 1)';
        activePane.style.transform = '';
        const p = activePane;
        setTimeout(() => {
          p.style.transition = '';
        }, 200);
      }
    }
    els.swipeBackIndicator.classList.remove('is-dragging', 'is-ready');
    els.swipeBackIndicator.style.transform = '';
    els.swipeBackIndicator.style.opacity = '';
  };

  document.addEventListener(
    'touchstart',
    (e) => {
      const target = e.target;

      // Always cancel iOS Safari/PWA's UIScreenEdgePanGestureRecognizer in the 0..24px left
      // bezel margin on mobile (even at root folder / Player / Settings where there is no back
      // screen!) so iOS never slides in a blank white history-guard snapshot.
      if (
        !desktopMedia.matches &&
        e.touches.length === 1 &&
        e.touches[0].clientX <= IOS_BEZEL_GUARD_PX &&
        !target?.closest?.(
          'input, textarea, select, #scrubberWrap, .tab-bar, .mini-player, .app-header, .library-mode-bar, .crumb-btn'
        )
      ) {
        e.preventDefault();
      }

      if (
        state.activeTab !== 'library' ||
        e.touches.length !== 1 ||
        isAnyModalOpen() ||
        state.selectionMode
      ) {
        tracking = false;
        return;
      }
      if (
        target?.closest?.(
          '#viewPlayer, #viewSettings, input, textarea, select, .tab-bar, .mini-player, .app-header, .library-mode-bar'
        )
      ) {
        tracking = false;
        return;
      }

      const touch = e.touches[0];
      tracking = true;
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = startX;
      lastY = startY;
      startTime = Date.now();
      isLeftEdge = startX <= LEFT_EDGE_PX;
      lock = null;
      activePane = getActiveLibraryPane();
    },
    { passive: false }
  );

  document.addEventListener(
    'touchmove',
    (e) => {
      if (!tracking || state.activeTab !== 'library' || e.touches.length !== 1) return;
      const touch = e.touches[0];
      lastX = touch.clientX;
      lastY = touch.clientY;
      const dx = lastX - startX;
      const dy = lastY - startY;

      if (!lock) {
        if (Math.hypot(dx, dy) < 10) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.25) {
          lock = 'horizontal';
        } else {
          lock = 'vertical';
          return;
        }
      }

      if (lock !== 'horizontal') return;

      const modeIdx = LIBRARY_MODES.indexOf(state.libraryMode);
      const isEdgeFolderBack =
        isLeftEdge &&
        dx > 0 &&
        state.libraryMode === 'folders' &&
        Boolean(state.currentFolderId);

      if (isEdgeFolderBack) {
        e.preventDefault();
        suppressClickUntil = Date.now() + 400;
        const shift = clamp(dx * 0.28, 0, 56);
        if (activePane) {
          activePane.style.transition = 'none';
          activePane.style.transform = `translateX(${shift}px)`;
        }
        const progress = clamp(dx / 72, 0, 1);
        els.swipeBackLabel.textContent = getParentFolderLabel();
        els.swipeBackIndicator.classList.add('is-dragging');
        els.swipeBackIndicator.classList.toggle('is-ready', dx >= 72);
        els.swipeBackIndicator.style.opacity = String(clamp(progress * 1.2, 0.25, 1));
        els.swipeBackIndicator.style.transform = `translate(${-100 + progress * 100}%, -50%)`;
        return;
      }

      const canSwipeLeft = dx < 0 && modeIdx < LIBRARY_MODES.length - 1;
      const canSwipeRight = dx > 0 && modeIdx > 0;

      if (canSwipeLeft || canSwipeRight) {
        e.preventDefault();
        suppressClickUntil = Date.now() + 400;
        const shift = clamp(dx * 0.3, -64, 64);
        if (activePane) {
          activePane.style.transition = 'none';
          activePane.style.transform = `translateX(${shift}px)`;
        }
      } else if (isLeftEdge && dx > 0) {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  const finishTouch = (canceled) => {
    if (!tracking) return;
    const dx = lastX - startX;
    const dy = lastY - startY;
    const durationMs = Date.now() - startTime;
    const wasHorizontal = lock === 'horizontal';
    const wasLeftEdge = isLeftEdge;

    tracking = false;
    lock = null;

    if (wasHorizontal) {
      suppressClickUntil = Date.now() + 360;
    }

    if (canceled || !wasHorizontal || state.activeTab !== 'library') {
      resetVisuals(false);
      return;
    }

    // 1. Left-edge right swipe inside subfolder -> go up to parent folder
    if (
      wasLeftEdge &&
      dx > 0 &&
      state.libraryMode === 'folders' &&
      Boolean(state.currentFolderId)
    ) {
      if (evaluateSwipeBackGesture({ dx, dy, durationMs })) {
        resetVisuals(true);
        goToParentFolder();
        return;
      }
      resetVisuals(false);
      return;
    }

    // 2. Normal horizontal swipe -> strictly switch Folders ⇄ Favorites ⇄ History
    const dir = evaluateHorizontalSwipe({ dx, dy, durationMs });
    const modeIdx = LIBRARY_MODES.indexOf(state.libraryMode);
    if (dir === 'left' && modeIdx < LIBRARY_MODES.length - 1) {
      resetVisuals(true);
      setLibraryMode(LIBRARY_MODES[modeIdx + 1], 'right');
      return;
    }
    if (dir === 'right' && modeIdx > 0) {
      resetVisuals(true);
      setLibraryMode(LIBRARY_MODES[modeIdx - 1], 'left');
      return;
    }
    resetVisuals(false);
  };

  document.addEventListener('touchend', () => finishTouch(false), { passive: true });
  document.addEventListener('touchcancel', () => finishTouch(true), { passive: true });
}

/**
 * Interactive finger-tracking swipe-down on the Player view -> smoothly glides down
 * into the Library view (mirrors Apple Music / Podcasts sheet physics).
 */
function bindPlayerSwipeDown() {
  let tracking = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let startTime = 0;
  let lock = null; // null | 'vertical' | 'horizontal'
  let suppressClickUntil = 0;

  els.viewPlayer.addEventListener(
    'click',
    (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  const springBack = () => {
    els.viewPlayer.classList.remove('is-dragging-down');
    els.viewPlayer.style.transition =
      'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease';
    els.viewPlayer.style.transform = '';
    els.viewPlayer.style.opacity = '';
    setTimeout(() => {
      if (!tracking && !isDismissingPlayer) {
        els.viewPlayer.style.transition = '';
      }
    }, 250);
  };

  els.viewPlayer.addEventListener(
    'touchstart',
    (e) => {
      if (
        desktopMedia.matches ||
        state.activeTab !== 'player' ||
        isDismissingPlayer ||
        state.isScrubbing ||
        isAnyModalOpen() ||
        e.touches.length !== 1 ||
        (window.scrollY || document.documentElement?.scrollTop || 0) > 0 ||
        (els.viewPlayer.scrollTop || 0) > 0
      ) {
        tracking = false;
        return;
      }
      const target = e.target;
      if (target?.closest?.('#scrubberWrap, .ab-dock, input, textarea, select')) {
        tracking = false;
        return;
      }

      const touch = e.touches[0];
      tracking = true;
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = startX;
      lastY = startY;
      startTime = Date.now();
      lock = null;
    },
    { passive: true }
  );

  els.viewPlayer.addEventListener(
    'touchmove',
    (e) => {
      if (!tracking || state.activeTab !== 'player' || e.touches.length !== 1) return;
      const touch = e.touches[0];
      lastX = touch.clientX;
      lastY = touch.clientY;
      const dx = lastX - startX;
      const dy = lastY - startY;

      if (!lock) {
        if (Math.hypot(dx, dy) < 10) return;
        if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.25) {
          lock = 'vertical';
        } else {
          lock = 'horizontal';
          return;
        }
      }

      if (lock !== 'vertical') return;

      if (dy > 0) {
        e.preventDefault();
        suppressClickUntil = Date.now() + 360;
        const shiftY = dy * 0.86;
        const scale = 1 - clamp(dy / 2200, 0, 0.045);
        const opacity = 1 - clamp(dy / 560, 0, 0.3);
        els.viewPlayer.classList.add('is-dragging-down');
        els.viewPlayer.classList.remove('is-rising');
        els.viewPlayer.style.transition = 'none';
        els.viewPlayer.style.transform = `translateY(${shiftY}px) scale(${scale})`;
        els.viewPlayer.style.opacity = String(opacity);
      } else {
        els.viewPlayer.classList.remove('is-dragging-down');
        els.viewPlayer.style.transform = '';
        els.viewPlayer.style.opacity = '';
      }
    },
    { passive: false }
  );

  const finishTouch = (canceled) => {
    if (!tracking) return;
    const dx = lastX - startX;
    const dy = lastY - startY;
    const durationMs = Date.now() - startTime;
    const wasVertical = lock === 'vertical';

    tracking = false;
    lock = null;

    if (wasVertical) {
      suppressClickUntil = Date.now() + 320;
    }

    if (canceled || !wasVertical || state.activeTab !== 'player') {
      springBack();
      return;
    }

    if (evaluateSwipeDownGesture({ dx, dy, durationMs })) {
      dismissPlayerToLibrary();
    } else {
      springBack();
    }
  };

  els.viewPlayer.addEventListener('touchend', () => finishTouch(false), { passive: true });
  els.viewPlayer.addEventListener('touchcancel', () => finishTouch(true), { passive: true });
}

/**
 * Symmetrical swipe-up gesture on the Mini-Player -> rises smoothly into the Player screen.
 */
function bindMiniPlayerSwipeUp() {
  let tracking = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let startTime = 0;
  let draggingUp = false;

  const resetMini = () => {
    els.miniPlayer.style.transition = 'transform 0.2s cubic-bezier(0.22, 1, 0.36, 1)';
    els.miniPlayer.style.transform = '';
    setTimeout(() => {
      els.miniPlayer.style.transition = '';
    }, 220);
  };

  els.miniPlayer.addEventListener(
    'touchstart',
    (e) => {
      if (desktopMedia.matches || e.touches.length !== 1 || isAnyModalOpen()) {
        tracking = false;
        return;
      }
      if (e.target?.closest?.('.mini-controls')) {
        tracking = false;
        return;
      }
      const touch = e.touches[0];
      tracking = true;
      startX = touch.clientX;
      startY = touch.clientY;
      lastX = startX;
      lastY = startY;
      startTime = Date.now();
      draggingUp = false;
    },
    { passive: true }
  );

  els.miniPlayer.addEventListener(
    'touchmove',
    (e) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      lastX = touch.clientX;
      lastY = touch.clientY;
      const dx = lastX - startX;
      const dy = lastY - startY;

      if (!draggingUp && dy < -8 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        draggingUp = true;
      }
      if (draggingUp && dy < 0) {
        e.preventDefault();
        const shiftY = clamp(dy * 0.45, -28, 0);
        els.miniPlayer.style.transition = 'none';
        els.miniPlayer.style.transform = `translateY(${shiftY}px)`;
      }
    },
    { passive: false }
  );

  const finishMini = (canceled) => {
    if (!tracking) return;
    const dx = lastX - startX;
    const dy = lastY - startY;
    const durationMs = Date.now() - startTime;
    const wasDragging = draggingUp;
    tracking = false;
    draggingUp = false;

    if (!canceled && wasDragging && evaluateSwipeUpGesture({ dx, dy, durationMs })) {
      els.miniPlayer.style.transition = '';
      els.miniPlayer.style.transform = '';
      setActiveTab('player', { animate: true });
      return;
    }
    if (wasDragging) resetMini();
  };

  els.miniPlayer.addEventListener('touchend', () => finishMini(false), { passive: true });
  els.miniPlayer.addEventListener('touchcancel', () => finishMini(true), { passive: true });
}

function exitSelectionMode(rerender = true) {
  if (!state.selectionMode && state.selectedTrackIds.size === 0) return;
  state.selectionMode = false;
  state.selectedTrackIds.clear();
  els.selectionBar.hidden = true;
  if (rerender) {
    renderFolderAndTrackLists();
  }
}

function exitReorderMode(rerender = true) {
  if (!state.reorderMode) return;
  state.reorderMode = false;
  els.reorderBar.hidden = true;
  if (rerender) {
    renderFolderAndTrackLists();
  }
}

function getVisibleDirectTracks() {
  const q = state.searchQuery.trim().toLowerCase();
  return q
    ? state.directTracks.filter((t) => t.title.toLowerCase().includes(q))
    : state.directTracks;
}

function pruneSelectedTracksToVisible() {
  if (state.selectedTrackIds.size === 0) return;
  const visibleIds = new Set(getVisibleDirectTracks().map((t) => t.id));
  for (const id of [...state.selectedTrackIds]) {
    if (!visibleIds.has(id)) {
      state.selectedTrackIds.delete(id);
    }
  }
}

function renderSelectionBar() {
  els.selectionBar.hidden = !state.selectionMode;
  if (!state.selectionMode) return;
  pruneSelectedTracksToVisible();
  const visibleTracks = getVisibleDirectTracks();
  const count = state.selectedTrackIds.size;
  els.selectionCountLabel.textContent = `${count}曲を選択`;
  const allSelected =
    visibleTracks.length > 0 &&
    visibleTracks.every((t) => state.selectedTrackIds.has(t.id));
  els.btnSelectAllTracks.textContent = allSelected ? 'すべて解除' : 'すべて選択';
  els.btnSelectAllTracks.disabled = visibleTracks.length === 0;
  els.btnBatchMoveTracks.disabled = count === 0;
  els.btnBatchDeleteTracks.disabled = count === 0;
}

const HOME_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M9 22V12h6v10"/></svg>`;
const FOLDER_CLOSED_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2Z"/></svg>`;
const BACK_CHEVRON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>`;

function renderBreadcrumbs() {
  const crumbs = state.currentFolderId
    ? db.buildFolderBreadcrumbs(state.allFolders, state.currentFolderId)
    : [];

  els.breadcrumbTrail.innerHTML = '';
  if (crumbs.length === 0) {
    els.breadcrumbTrail.hidden = true;
    return;
  }

  els.breadcrumbTrail.hidden = false;

  // Ancestors above the current folder (current folder itself is the bold heading below)
  const ancestors = [
    { id: null, name: 'ライブラリ' },
    ...crumbs.slice(0, -1).map((f) => ({ id: f.id, name: f.name })),
  ];

  ancestors.forEach((node, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      sep.setAttribute('aria-hidden', 'true');
      els.breadcrumbTrail.appendChild(sep);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = idx === 0 ? 'crumb-btn is-back-anchor' : 'crumb-btn';

    if (idx === 0) {
      const chev = document.createElement('span');
      chev.innerHTML = BACK_CHEVRON_SVG;
      chev.style.display = 'inline-grid';
      chev.style.placeItems = 'center';
      btn.appendChild(chev);
    }

    const label = document.createElement('span');
    label.className = 'crumb-label';
    label.textContent = node.name;
    btn.appendChild(label);

    btn.addEventListener('click', () => {
      if (idx === ancestors.length - 1) {
        goToParentFolder();
      } else {
        runSafeAction('フォルダの移動', () => navigateToFolder(node.id, { slideFrom: 'left' }));
      }
    });
    els.breadcrumbTrail.appendChild(btn);
  });
}

function renderFolderHeader() {
  const isRoot = !state.currentFolderId;
  const currentFolder = isRoot
    ? null
    : state.allFolders.find((f) => f.id === state.currentFolderId);

  els.playlistHeading.textContent = currentFolder ? currentFolder.name : 'ライブラリ';

  let totalNestedTracks = state.directTracks.length;
  let totalBytes = state.directTracks.reduce((s, t) => s + (t.size || 0), 0);

  if (currentFolder) {
    const stats = getFolderStats(currentFolder.id);
    totalNestedTracks = stats.trackCount;
    totalBytes = stats.bytes;
  } else {
    totalNestedTracks = state.allTracks.length;
    totalBytes = state.allTracks.reduce((s, t) => s + (t.size || 0), 0);
  }

  const parts = [];
  if (state.childFolders.length > 0) parts.push(`${state.childFolders.length}フォルダ`);
  parts.push(`${totalNestedTracks}曲`);
  if (totalBytes > 0) parts.push(formatBytes(totalBytes));
  els.playlistSubmeta.textContent = parts.join(' ・ ');

  // Show quiet "すべて再生" inline link when folder has subfolders containing audio
  const hasNestedAudioInSubfolders =
    state.childFolders.length > 0 && totalNestedTracks > state.directTracks.length;
  els.btnPlayAllNested.hidden = !hasNestedAudioInSubfolders;

  const hasAnyTracks = state.directTracks.length >= 1;
  const hasMultipleTracks = state.directTracks.length >= 2;

  if (!hasAnyTracks && state.selectionMode) {
    exitSelectionMode(false);
  }
  if (!hasMultipleTracks && state.reorderMode) {
    exitReorderMode(false);
  }

  // Header "..." menu is available inside any folder OR at root when root has direct tracks
  els.btnPlaylistMenu.hidden = isRoot && !hasAnyTracks;
  els.reorderBar.hidden = !state.reorderMode;
  renderSelectionBar();

  // Collapsible search icon shown when folder has >= 3 items (or active search)
  const itemCount = state.childFolders.length + state.directTracks.length;
  const searchVisible = state.searchOpen || Boolean(state.searchQuery);
  els.btnToggleSearch.hidden = itemCount < 3 && !searchVisible;
  els.btnToggleSearch.classList.toggle('is-active', searchVisible);
  els.btnToggleSearch.setAttribute('aria-pressed', String(searchVisible));
  els.searchWrap.hidden = !searchVisible;
}

function renderFolderAndTrackLists() {
  const q = state.searchQuery.trim().toLowerCase();
  const visibleFolders = q
    ? state.childFolders.filter((f) => f.name.toLowerCase().includes(q))
    : state.childFolders;
  const visibleTracks = getVisibleDirectTracks();

  const isEmptyFolder = state.childFolders.length === 0 && state.directTracks.length === 0;
  els.libraryEmpty.hidden = !isEmptyFolder;

  if (isEmptyFolder) {
    if (state.currentFolderId) {
      const f = state.allFolders.find((x) => x.id === state.currentFolderId);
      els.libraryEmptyTitle.textContent = `「${f?.name || 'このフォルダ'}」は空です`;
      els.libraryEmptyDesc.innerHTML =
        'このフォルダに音声を追加したり、さらにサブフォルダを作成できます。';
    } else {
      els.libraryEmptyTitle.textContent = 'ライブラリは空です';
      els.libraryEmptyDesc.innerHTML =
        '教材ごとのフォルダを作るか、音声ファイルをそのまま追加できます。';
    }
  }

  // Render subfolders inside unified grouped list
  els.folderList.innerHTML = '';
  els.folderList.hidden = visibleFolders.length === 0;
  els.folderSectionLabel.hidden = visibleFolders.length === 0 || visibleTracks.length === 0;

  for (const folder of visibleFolders) {
    const stats = getFolderStats(folder.id);
    const metaParts = [];
    if (stats.subfolderCount > 0) metaParts.push(`${stats.subfolderCount}フォルダ`);
    metaParts.push(`${stats.trackCount}曲`);
    if (stats.bytes > 0) metaParts.push(formatBytes(stats.bytes));

    const li = document.createElement('li');
    li.className = 'folder-item';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'folder-open-btn';

    const iconBadge = document.createElement('span');
    iconBadge.className = 'folder-icon-badge';
    iconBadge.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2Z"/></svg>`;

    const info = document.createElement('div');
    info.className = 'folder-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'folder-name';
    nameEl.textContent = folder.name;

    const metaEl = document.createElement('div');
    metaEl.className = 'folder-meta tabular';
    metaEl.textContent = metaParts.join(' ・ ');

    info.append(nameEl, metaEl);

    const chevron = document.createElement('span');
    chevron.className = 'folder-chevron';
    chevron.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`;

    openBtn.append(iconBadge, info, chevron);
    openBtn.addEventListener('click', () =>
      runSafeAction('フォルダの表示', () => navigateToFolder(folder.id, { slideFrom: 'right' }))
    );

    const actions = document.createElement('div');
    actions.className = 'folder-actions';

    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'track-action-btn';
    menuBtn.setAttribute('aria-label', `${folder.name} の操作`);
    menuBtn.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg>`;
    menuBtn.addEventListener('click', () => openFolderMenu(folder.id, { isCurrentView: false }));

    actions.appendChild(menuBtn);
    li.append(openBtn, actions);
    els.folderList.appendChild(li);
  }

  // Render direct audio tracks inside unified grouped list
  els.trackList.innerHTML = '';
  els.trackSectionLabel.hidden = visibleTracks.length === 0 || visibleFolders.length === 0;

  if (!isEmptyFolder && visibleFolders.length === 0 && visibleTracks.length === 0 && q) {
    els.trackList.hidden = false;
    const emptyLi = document.createElement('li');
    emptyLi.className = 'search-empty-row';
    emptyLi.textContent = `「${state.searchQuery}」に一致する項目がありません`;
    els.trackList.appendChild(emptyLi);
    return;
  }

  els.trackList.hidden = visibleTracks.length === 0;

  const currentKey = state.currentFolderId || db.ROOT_FOLDER_ID;
  const activePlObj = getFolderPlaylistObject(currentKey);

  visibleTracks.forEach((track, visIdx) => {
    const fullIdx = state.directTracks.findIndex((t) => t.id === track.id);
    const isCurrent = player.currentTrack?.id === track.id;
    const isSelected = state.selectionMode && state.selectedTrackIds.has(track.id);

    const li = document.createElement('li');
    li.className = 'track-item';
    if (isCurrent && !state.selectionMode) li.classList.add('is-current');
    if (isSelected) li.classList.add('is-selected');

    const playArea = document.createElement('button');
    playArea.type = 'button';
    playArea.className = 'track-play-area';

    if (state.selectionMode) {
      const check = document.createElement('span');
      check.className = 'track-checkbox';
      check.setAttribute('aria-hidden', 'true');
      check.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
      playArea.appendChild(check);
    } else {
      const badge = document.createElement('span');
      badge.className = 'track-index-badge tabular';
      badge.textContent = isCurrent && !player.audio.paused ? '▶' : String(fullIdx + 1);
      playArea.appendChild(badge);
    }

    const info = document.createElement('div');
    info.className = 'track-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'track-title';
    titleEl.textContent = track.title;

    const metaEl = document.createElement('div');
    metaEl.className = 'track-meta tabular';

    const dur = isCurrent ? player.getDuration() : track.duration || 0;
    const pos = isCurrent ? player.getCurrentTime() : track.position || 0;

    if (pos > 1 && dur > 0) {
      const resumeSpan = document.createElement('span');
      resumeSpan.className = 'track-resume-pill';
      resumeSpan.textContent = `${formatTime(pos)} / ${formatTime(dur)}`;
      metaEl.appendChild(resumeSpan);
    } else if (dur > 0) {
      const durSpan = document.createElement('span');
      durSpan.textContent = formatTime(dur);
      metaEl.appendChild(durSpan);
    }

    const sizeSpan = document.createElement('span');
    sizeSpan.textContent = formatBytes(track.size || 0);
    metaEl.appendChild(sizeSpan);

    info.append(titleEl, metaEl);

    if (pos > 1 && dur > 0) {
      const bar = document.createElement('div');
      bar.className = 'track-mini-progress';
      const fill = document.createElement('div');
      fill.className = 'track-mini-progress-fill';
      fill.style.width = `${clamp((pos / dur) * 100, 0, 100)}%`;
      bar.appendChild(fill);
      info.appendChild(bar);
    }

    playArea.appendChild(info);
    playArea.addEventListener('click', () => {
      if (state.selectionMode) {
        if (state.selectedTrackIds.has(track.id)) {
          state.selectedTrackIds.delete(track.id);
        } else {
          state.selectedTrackIds.add(track.id);
        }
        renderSelectionBar();
        renderFolderAndTrackLists();
        return;
      }

      runSafeAction('再生', async () => {
        if (isCurrent) {
          await player.togglePlayPause();
        } else {
          await player.loadTrack(activePlObj, state.directTracks, track.id, {
            autoplay: true,
          });
        }
        if (!desktopMedia.matches) {
          setActiveTab('player');
        }
      });
    });

    li.appendChild(playArea);

    if (!state.selectionMode) {
      const actions = document.createElement('div');
      actions.className = 'track-item-actions';

      if (state.reorderMode && !q) {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'track-action-btn';
        upBtn.setAttribute('aria-label', '上へ移動');
        upBtn.disabled = visIdx === 0;
        upBtn.style.opacity = visIdx === 0 ? '0.3' : '1';
        upBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m18 15-6-6-6 6"/></svg>`;
        upBtn.addEventListener('click', () => moveTrack(fullIdx, -1));

        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'track-action-btn';
        downBtn.setAttribute('aria-label', '下へ移動');
        downBtn.disabled = visIdx === visibleTracks.length - 1;
        downBtn.style.opacity = visIdx === visibleTracks.length - 1 ? '0.3' : '1';
        downBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>`;
        downBtn.addEventListener('click', () => moveTrack(fullIdx, 1));

        actions.append(upBtn, downBtn);
      }

      actions.appendChild(createStarButton(track));

      const menuBtn = document.createElement('button');
      menuBtn.type = 'button';
      menuBtn.className = 'track-action-btn';
      menuBtn.setAttribute('aria-label', `${track.title} の操作`);
      menuBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>`;
      menuBtn.addEventListener('click', () => openTrackMenu(track.id));
      actions.appendChild(menuBtn);

      li.appendChild(actions);
    }

    els.trackList.appendChild(li);
  });
}

function createStarButton(track) {
  const isFav = Boolean(track.favorite);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'track-action-btn';
  if (isFav) btn.classList.add('is-favorited');
  btn.setAttribute('aria-label', isFav ? `${track.title} をお気に入り解除` : `${track.title} をお気に入りに追加`);
  btn.setAttribute('aria-pressed', String(isFav));
  btn.innerHTML = isFav
    ? `<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`
    : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
  btn.addEventListener('click', () => toggleFavorite(track.id));
  return btn;
}

async function toggleFavorite(trackId) {
  if (!trackId) return;
  try {
    const updated = await db.toggleTrackFavorite(trackId);
    if (!updated) return;

    // Keep player's active track & queue synced immediately
    if (player.currentTrack?.id === trackId) {
      player.currentTrack = { ...player.currentTrack, favorite: updated.favorite, favoritedAt: updated.favoritedAt };
    }
    if (Array.isArray(player.tracks)) {
      const idx = player.tracks.findIndex((t) => t.id === trackId);
      if (idx >= 0) {
        player.tracks[idx] = { ...player.tracks[idx], favorite: updated.favorite, favoritedAt: updated.favoritedAt };
      }
    }

    await refreshLibrary(state.currentFolderId);
    renderFavoriteButton(player.getSnapshot());
    if (updated.favorite && player.currentTrack?.id === trackId) {
      triggerAnimation(els.btnFavoriteTrack, 'is-popping');
    }
    showToast(updated.favorite ? '★ お気に入りに追加しました' : 'お気に入りから外しました');
  } catch (err) {
    console.error('Toggle favorite failed:', err);
    showToast(`お気に入り更新に失敗しました：${formatErrorMessage(err)}`, 4000);
  }
}

function buildTrackRowElement(track, { indexLabel, folderPath, timeAgoLabel = '', onPlay }) {
  const isCurrent = player.currentTrack?.id === track.id;

  const li = document.createElement('li');
  li.className = 'track-item';
  if (isCurrent) li.classList.add('is-current');

  const playArea = document.createElement('button');
  playArea.type = 'button';
  playArea.className = 'track-play-area';

  const badge = document.createElement('span');
  badge.className = 'track-index-badge tabular';
  badge.textContent = isCurrent && !player.audio.paused ? '▶' : String(indexLabel);

  const info = document.createElement('div');
  info.className = 'track-info';

  const titleEl = document.createElement('div');
  titleEl.className = 'track-title';
  titleEl.textContent = track.title;

  const metaEl = document.createElement('div');
  metaEl.className = 'track-meta tabular';
  metaEl.style.flexWrap = 'wrap';

  if (folderPath) {
    const folderTag = document.createElement('span');
    folderTag.className = 'track-folder-tag';
    folderTag.textContent = folderPath;
    metaEl.appendChild(folderTag);
  }

  const dur = isCurrent ? player.getDuration() : track.duration || 0;
  const pos = isCurrent ? player.getCurrentTime() : track.position || 0;

  if (pos > 1 && dur > 0) {
    const resumeSpan = document.createElement('span');
    resumeSpan.className = 'track-resume-pill';
    resumeSpan.textContent = `${formatTime(pos)} / ${formatTime(dur)}`;
    metaEl.appendChild(resumeSpan);
  } else if (dur > 0) {
    const durSpan = document.createElement('span');
    durSpan.textContent = formatTime(dur);
    metaEl.appendChild(durSpan);
  }

  if (timeAgoLabel) {
    const agoSpan = document.createElement('span');
    agoSpan.className = 'track-time-ago';
    agoSpan.textContent = timeAgoLabel;
    metaEl.appendChild(agoSpan);
  }

  info.append(titleEl, metaEl);

  if (pos > 1 && dur > 0) {
    const bar = document.createElement('div');
    bar.className = 'track-mini-progress';
    const fill = document.createElement('div');
    fill.className = 'track-mini-progress-fill';
    fill.style.width = `${clamp((pos / dur) * 100, 0, 100)}%`;
    bar.appendChild(fill);
    info.appendChild(bar);
  }

  playArea.append(badge, info);
  playArea.addEventListener('click', () => runSafeAction('再生', onPlay));

  const actions = document.createElement('div');
  actions.className = 'track-item-actions';
  actions.appendChild(createStarButton(track));

  li.append(playArea, actions);
  return li;
}

function renderFavoritesList() {
  const favs = state.favorites;
  els.favoritesSubmeta.textContent = `${favs.length}曲`;
  els.btnPlayAllFavorites.hidden = favs.length === 0;
  els.favoritesEmpty.hidden = favs.length > 0;
  els.favoriteList.hidden = favs.length === 0;
  els.favoriteList.innerHTML = '';

  const favQueueObj = { id: '__favorites__', name: 'お気に入り' };

  favs.forEach((track, idx) => {
    const row = buildTrackRowElement(track, {
      indexLabel: idx + 1,
      folderPath: getFolderDisplayPath(track.playlistId),
      onPlay: async () => {
        if (player.currentTrack?.id === track.id) {
          await player.togglePlayPause();
        } else {
          await player.loadTrack(favQueueObj, favs, track.id, { autoplay: true });
        }
        if (!desktopMedia.matches) {
          setActiveTab('player');
        }
      },
    });
    els.favoriteList.appendChild(row);
  });
}

function renderHistoryList() {
  const items = state.history;
  els.historySubmeta.textContent =
    items.length > 0 ? `直近 ${items.length}件（最大5件）` : '直近5件まで自動記録';
  els.btnClearHistory.hidden = items.length === 0;
  els.historyEmpty.hidden = items.length > 0;
  els.historyList.hidden = items.length === 0;
  els.historyList.innerHTML = '';

  items.forEach(({ track, playedAt }, idx) => {
    const folderKey = track.playlistId || db.ROOT_FOLDER_ID;
    const row = buildTrackRowElement(track, {
      indexLabel: idx + 1,
      folderPath: getFolderDisplayPath(folderKey),
      timeAgoLabel: formatRelativeTime(playedAt),
      onPlay: async () => {
        if (player.currentTrack?.id === track.id) {
          await player.togglePlayPause();
        } else {
          const folderTracks = await db.listTracksByPlaylist(folderKey);
          if (folderTracks.length > 0) {
            await player.loadTrack(getFolderPlaylistObject(folderKey), folderTracks, track.id, {
              autoplay: true,
            });
          }
        }
        if (!desktopMedia.matches) {
          setActiveTab('player');
        }
      },
    });
    els.historyList.appendChild(row);
  });
}

async function moveTrack(index, direction) {
  if (state.isMovingTrack) return;
  const targetIdx = index + direction;
  if (targetIdx < 0 || targetIdx >= state.directTracks.length) return;
  state.isMovingTrack = true;
  try {
    const copy = [...state.directTracks];
    const [item] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, item);
    await db.reorderTracks(
      state.currentFolderId || db.ROOT_FOLDER_ID,
      copy.map((t) => t.id)
    );
    await refreshLibrary(state.currentFolderId);
  } catch (err) {
    console.error('Move track order failed:', err);
    showToast(`曲順の変更に失敗しました：${formatErrorMessage(err)}`, 4000);
  } finally {
    state.isMovingTrack = false;
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================================================
// Player Rendering
// ============================================================================

function renderPlayerFull() {
  const snap = player.getSnapshot();
  const hasTrack = Boolean(snap.currentTrack);

  els.playerEmpty.hidden = hasTrack;
  els.playerStage.hidden = !hasTrack;

  updateMiniPlayerVisibility();

  if (!hasTrack) {
    return;
  }

  els.deckPlaylistPill.textContent = snap.playlist?.name || 'ライブラリ';
  els.deckTrackPos.textContent = `${snap.currentIndex + 1} / ${snap.tracks.length}`;
  els.nowTitle.textContent = snap.currentTrack.title;
  els.miniTitle.textContent = snap.currentTrack.title;

  renderFavoriteButton(snap);
  renderPlayState(snap);
  renderTimeAndScrubber(snap);
  renderUtilityControls(snap);
  renderABControls(snap);
  renderStatusBadges(snap);
}

function renderFavoriteButton(snap) {
  const isFav = Boolean(snap?.currentTrack?.favorite);
  els.btnFavoriteTrack.classList.toggle('is-favorited', isFav);
  els.btnFavoriteTrack.setAttribute('aria-pressed', String(isFav));
  els.btnFavoriteTrack.setAttribute(
    'aria-label',
    isFav ? 'お気に入りから外す' : 'お気に入りに登録'
  );
  els.iconStarOutline.toggleAttribute('hidden', isFav);
  els.iconStarFilled.toggleAttribute('hidden', !isFav);
}

function renderPlayState(snap) {
  const playing = snap.isPlaying;
  els.studioDial.classList.toggle('is-playing', playing);
  els.iconPlay.toggleAttribute('hidden', playing);
  els.iconPause.toggleAttribute('hidden', !playing);
  els.btnPlayPause.setAttribute('aria-label', playing ? '一時停止' : '再生');

  els.miniIconPlay.toggleAttribute('hidden', playing);
  els.miniIconPause.toggleAttribute('hidden', !playing);
}

function renderTimeAndScrubber(snap) {
  if (!snap.currentTrack) return;
  const dur = snap.duration || 0;
  const cur = state.isScrubbing ? state.scrubPreviewTime : snap.currentTime || 0;
  const pct = dur > 0 ? clamp((cur / dur) * 100, 0, 100) : 0;

  els.timeCurrent.textContent = formatTime(cur);
  els.timeDuration.textContent = formatTime(dur);

  els.scrubberFill.style.width = `${pct}%`;
  els.scrubberThumb.style.left = `${pct}%`;
  els.scrubberWrap.setAttribute('aria-valuenow', String(Math.round(pct)));

  const offset = DIAL_CIRCUMFERENCE * (1 - pct / 100);
  els.dialProgressArc.style.strokeDashoffset = String(offset);

  els.miniProgressFill.style.width = `${pct}%`;
  els.miniSub.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
}

function renderUtilityControls(snap) {
  const s = snap.settings;
  const skip = s.skipSeconds || 5;

  els.skipBackLabel.textContent = `-${skip}s`;
  els.skipFwdLabel.textContent = `+${skip}s`;
  els.btnSkipBack.setAttribute('aria-label', `${skip}秒戻す`);
  els.btnSkipFwd.setAttribute('aria-label', `${skip}秒進める`);
  els.miniSkipBack.setAttribute('aria-label', `${skip}秒戻す`);

  // Direct Inline Speed Stepper (0.1 increments)
  const rate = Math.round((Number(s.playbackRate) || 1.0) * 10) / 10;
  const rateStr = `${rate.toFixed(1)}x`;
  const isModified = Math.abs(rate - 1.0) > 0.01;
  els.speedVal.textContent = rateStr;
  els.dialSpeedReadout.textContent = rateStr;
  els.btnSpeedReset.classList.toggle('is-modified', isModified);
  els.speedResetHint.hidden = !isModified;
  els.btnSpeedDown.disabled = rate <= 0.5;
  els.btnSpeedUp.disabled = rate >= 2.0;

  // Repeat
  const repeatLabels = { sequential: '連続', all: '全曲', one: '1曲' };
  els.repeatVal.textContent = repeatLabels[s.repeatMode] || '連続';
  els.btnRepeat.classList.toggle('is-active', s.repeatMode !== 'sequential');

  // Sleep Timer
  renderSleepState(snap.sleep);

  // Lock Screen Mode
  const isTrackMode = s.lockScreenMode === 'track';
  els.lockModeVal.textContent = isTrackMode ? '曲送り' : `${skip}秒`;
  els.btnLockMode.classList.toggle('is-active', isTrackMode);

  // Settings segmented states
  document.querySelectorAll('[data-skip]').forEach((btn) => {
    btn.classList.toggle('is-active', Number(btn.dataset.skip) === skip);
  });
  document.querySelectorAll('[data-lockmode]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.lockmode === s.lockScreenMode);
  });
}

function renderSleepState(sleep) {
  if (sleep.mode === 'timed') {
    const remSec = Math.max(0, Math.ceil(sleep.remainingMs / 1000));
    const mins = Math.floor(remSec / 60);
    const secs = remSec % 60;
    els.sleepVal.textContent = `${mins}:${String(secs).padStart(2, '0')}`;
    els.btnSleep.classList.add('is-active');
  } else if (sleep.mode === 'end-of-track') {
    els.sleepVal.textContent = '曲末';
    els.btnSleep.classList.add('is-active');
  } else {
    els.sleepVal.textContent = 'OFF';
    els.btnSleep.classList.remove('is-active');
  }

  els.sleepSheet.querySelectorAll('[data-sleep]').forEach((btn) => {
    const val = btn.dataset.sleep;
    const active =
      (sleep.mode === 'off' && val === 'off') ||
      (sleep.mode === 'end-of-track' && val === 'end-of-track') ||
      (sleep.mode === 'timed' && Number(val) === sleep.minutes);
    btn.classList.toggle('is-active', active);
  });
}

function renderABControls(snap) {
  const { ab, duration } = snap;
  const hasA = ab.a !== null;
  const hasB = ab.b !== null;

  els.btnAB.classList.toggle('is-teal-active', hasA);
  if (!hasA) {
    els.abVal.textContent = 'A-B';
  } else if (!hasB) {
    els.abVal.textContent = 'B設定';
  } else {
    els.abVal.textContent = 'A-B中';
  }

  els.abDock.hidden = !hasA;
  if (hasA) {
    els.abTimeA.textContent = formatTime(ab.a, true);
    els.abPointBGroup.hidden = !hasB;
    if (hasB) {
      els.abTimeB.textContent = formatTime(ab.b, true);
    }
  }

  if (duration > 0 && hasA) {
    const aPct = clamp((ab.a / duration) * 100, 0, 100);
    els.scrubberPinA.hidden = false;
    els.scrubberPinA.style.left = `${aPct}%`;

    if (hasB) {
      const bPct = clamp((ab.b / duration) * 100, 0, 100);
      els.scrubberPinB.hidden = false;
      els.scrubberPinB.style.left = `${bPct}%`;
      els.scrubberAbRange.hidden = false;
      els.scrubberAbRange.style.left = `${aPct}%`;
      els.scrubberAbRange.style.width = `${Math.max(0.5, bPct - aPct)}%`;
    } else {
      els.scrubberPinB.hidden = true;
      els.scrubberAbRange.hidden = true;
    }
  } else {
    els.scrubberPinA.hidden = true;
    els.scrubberPinB.hidden = true;
    els.scrubberAbRange.hidden = true;
  }
}

function renderStatusBadges(snap) {
  const badges = [];
  if (snap.ab.active) {
    badges.push({
      cls: 'is-teal',
      text: `A-B ${formatTime(snap.ab.a)} - ${formatTime(snap.ab.b)}`,
    });
  } else if (snap.ab.a !== null) {
    badges.push({
      cls: 'is-teal',
      text: `A点 ${formatTime(snap.ab.a)}（もう一度A-BでB点を設定）`,
    });
  }

  if (snap.sleep.mode === 'timed') {
    const remSec = Math.max(0, Math.ceil(snap.sleep.remainingMs / 1000));
    badges.push({
      cls: 'is-accent',
      text: `スリープ ${formatTime(remSec)}`,
    });
  } else if (snap.sleep.mode === 'end-of-track') {
    badges.push({
      cls: 'is-accent',
      text: 'このトラック終了後に停止',
    });
  }

  els.statusBadges.innerHTML = badges
    .map((b) => `<span class="status-badge tabular ${b.cls}">${b.text}</span>`)
    .join('');
}

// ============================================================================
// Scrubber Pointer & Keyboard Handling
// ============================================================================

function bindScrubber() {
  const getTimeFromClientX = (clientX) => {
    const rect = els.scrubberWrap.getBoundingClientRect();
    const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    return ratio * player.getDuration();
  };

  els.scrubberWrap.addEventListener('pointerdown', (e) => {
    if (!player.currentTrack) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    state.isScrubbing = true;
    els.scrubberWrap.classList.add('is-dragging');
    try {
      els.scrubberWrap.setPointerCapture(e.pointerId);
    } catch {
      // ignore unsupported pointer capture
    }
    state.scrubPreviewTime = getTimeFromClientX(e.clientX);
    renderTimeAndScrubber(player.getSnapshot());
  });

  els.scrubberWrap.addEventListener('pointermove', (e) => {
    if (!state.isScrubbing) return;
    state.scrubPreviewTime = getTimeFromClientX(e.clientX);
    renderTimeAndScrubber(player.getSnapshot());
  });

  const finishScrub = (e) => {
    if (!state.isScrubbing) return;
    state.isScrubbing = false;
    els.scrubberWrap.classList.remove('is-dragging');
    try {
      els.scrubberWrap.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    player.seekTo(state.scrubPreviewTime);
  };

  els.scrubberWrap.addEventListener('pointerup', finishScrub);
  els.scrubberWrap.addEventListener('pointercancel', finishScrub);

  els.scrubberWrap.addEventListener('keydown', (e) => {
    if (!player.currentTrack || e.shiftKey) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      player.skipBackward();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      player.skipForward();
    }
  });
}

// ============================================================================
// File & ZIP Importing (into currently open directory!)
// ============================================================================

function setImportProgress(visible, { title = '', percent = 0, detail = '' } = {}) {
  els.importProgressModal.hidden = !visible;
  if (!visible) return;
  if (title) els.importProgressTitle.textContent = title;
  els.importProgressFill.style.width = `${clamp(percent, 0, 100)}%`;
  els.importProgressDetail.textContent = detail;
}

async function handleSelectedFiles(fileList) {
  if (state.isImporting) {
    showToast('取り込み処理を実行中です。完了までお待ちください');
    return;
  }

  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const zipFiles = [];
  const audioFiles = [];
  let skippedUnsupported = 0;

  for (const file of files) {
    if (isZipFile(file.name, file.type)) {
      zipFiles.push(file);
    } else if (isSupportedAudioFile(file.name, file.type)) {
      audioFiles.push(file);
    } else {
      skippedUnsupported += 1;
    }
  }

  if (zipFiles.length === 0 && audioFiles.length === 0) {
    showToast('対応する音声ファイル（MP3/M4A/WAV等）またはZIPを選択してください', 3600);
    return;
  }

  els.uninstallDoneBox.hidden = true;
  state.isImporting = true;

  const importBaseFolderId = state.currentFolderId;
  let totalAdded = 0;
  let destinationFolderId = importBaseFolderId;
  let firstImportedTrack = null;
  let firstImportedFolderId = null;
  let importError = null;

  try {
    try {
      // 1. Direct audio files -> save right into the folder active when import started (or root)
      if (audioFiles.length > 0) {
        audioFiles.sort((a, b) => compareNatural(a.name, b.name));

        const targetKey = importBaseFolderId || db.ROOT_FOLDER_ID;
        const existing = await db.listTracksByPlaylist(targetKey);
        let nextOrder = db.getNextTrackOrder(existing);

        setImportProgress(true, {
          title: `「${getFolderDisplayPath(targetKey)}」へ保存中...`,
          percent: 5,
          detail: `0 / ${audioFiles.length} 曲`,
        });

        for (let i = 0; i < audioFiles.length; i += 1) {
          const file = audioFiles[i];
          const mimeType = inferAudioMimeType(file.name, file.type);
          const title = cleanTrackTitle(file.name);

          setImportProgress(true, {
            percent: Math.round(((i + 0.5) / audioFiles.length) * 100),
            detail: `${i + 1} / ${audioFiles.length} 曲：${title}`,
          });

          const track = await db.addTrackWithBlob({
            playlistId: targetKey,
            title,
            fileName: file.name,
            mimeType,
            blob: file,
            order: nextOrder,
          });
          nextOrder += 1;
          totalAdded += 1;

          if (!firstImportedTrack) {
            firstImportedTrack = track;
            firstImportedFolderId = targetKey;
          }
        }
      }

      // 2. ZIP archives -> reproduce nested folder hierarchy right under pinned base folder
      for (const zipFile of zipFiles) {
        setImportProgress(true, {
          title: `ZIPを解析中：${zipFile.name}`,
          percent: 8,
          detail: 'フォルダ構造とファイル一覧を読み込んでいます...',
        });

        const { entries, skippedEncrypted } = await listZipAudioEntries(zipFile);

        if (entries.length === 0) {
          if (skippedEncrypted > 0) {
            showToast(`「${zipFile.name}」はパスワード付きZIPのため解凍できませんでした`, 4000);
          } else {
            showToast(`「${zipFile.name}」内に対応音声ファイルが見つかりませんでした`, 3600);
          }
          continue;
        }

        const groups = groupZipEntriesByFolder(entries, cleanPlaylistName(zipFile.name));
        let doneCount = 0;

        for (const group of groups) {
          const leafFolder = await db.ensureFolderPath(
            group.folderSegments,
            importBaseFolderId
          );
          const targetKey = leafFolder ? leafFolder.id : importBaseFolderId || db.ROOT_FOLDER_ID;
          const existing = await db.listTracksByPlaylist(targetKey);
          let nextOrder = db.getNextTrackOrder(existing);

          if (destinationFolderId === importBaseFolderId && leafFolder) {
            // Navigate into top created folder if flat, or keep current parent if multiple
            destinationFolderId = groups.length === 1 ? leafFolder.id : importBaseFolderId;
          }

          for (const entry of group.entries) {
            const title = cleanTrackTitle(entry.fileName);
            doneCount += 1;
            setImportProgress(true, {
              title: `ZIP展開中：${group.folderSegments.join(' / ')}`,
              percent: Math.round(((doneCount - 0.4) / entries.length) * 100),
              detail: `${doneCount} / ${entries.length} 曲：${title}`,
            });

            const audioBlob = await extractZipEntryBlob(zipFile, entry);
            const track = await db.addTrackWithBlob({
              playlistId: targetKey,
              title,
              fileName: entry.fileName,
              mimeType: entry.mimeType,
              blob: audioBlob,
              order: nextOrder,
            });
            nextOrder += 1;
            totalAdded += 1;

            if (!firstImportedTrack) {
              firstImportedTrack = track;
              firstImportedFolderId = targetKey;
            }
          }
        }
      }
    } catch (err) {
      console.error('Import error:', err);
      importError = err;
    } finally {
      setImportProgress(false);
    }

    if (totalAdded > 0) {
      try {
        if (destinationFolderId !== state.currentFolderId) {
          await navigateToFolder(destinationFolderId, { slideFrom: null });
        } else {
          await refreshLibrary(destinationFolderId);
        }

        if (!player.currentTrack && firstImportedTrack && firstImportedFolderId) {
          const tracks = await db.listTracksByPlaylist(firstImportedFolderId);
          if (tracks.length > 0) {
            await player.loadTrack(
              getFolderPlaylistObject(firstImportedFolderId),
              tracks,
              firstImportedTrack.id,
              { autoplay: false }
            );
          }
        }

        renderPlayerFull();
      } catch (refreshErr) {
        console.error('Post-import refresh failed:', refreshErr);
        if (!importError) importError = refreshErr;
      }

      if (importError) {
        showToast(
          `${totalAdded}曲を保存しましたが途中でエラーが発生しました：${formatErrorMessage(importError)}`,
          4800
        );
      } else {
        const skipNote = skippedUnsupported > 0 ? `（対応外${skippedUnsupported}件をスキップ）` : '';
        showToast(`${totalAdded}曲を保存しました${skipNote}`, 3000);
      }
    } else if (importError) {
      showToast(`取り込みエラー：${formatErrorMessage(importError)}`, 4500);
    }
  } finally {
    state.isImporting = false;
  }
}

async function importDemoPlaylist() {
  if (state.isImporting) return;
  state.isImporting = true;
  els.uninstallDoneBox.hidden = true;
  setImportProgress(true, {
    title: 'テスト音声を生成中...',
    percent: 45,
    detail: 'オフライン用サンプル音声を作成しています',
  });

  const importBaseFolderId = state.currentFolderId;

  try {
    const folder = await db.createPlaylist('テスト英語トレーニング', importBaseFolderId);
    const demos = buildDemoTracks();
    let firstTrack = null;

    for (let i = 0; i < demos.length; i += 1) {
      const d = demos[i];
      const saved = await db.addTrackWithBlob({
        playlistId: folder.id,
        title: d.title,
        fileName: d.fileName,
        mimeType: d.mimeType,
        blob: d.blob,
        duration: d.duration,
        order: i,
      });
      if (!firstTrack) firstTrack = saved;
    }

    await navigateToFolder(folder.id, { slideFrom: null });
    const tracks = await db.listTracksByPlaylist(folder.id);
    if (firstTrack) {
      await player.loadTrack(getFolderPlaylistObject(folder.id), tracks, firstTrack.id, {
        autoplay: false,
      });
    }
    renderPlayerFull();
    if (!desktopMedia.matches) {
      setActiveTab('player');
    }
    showToast('テスト音声を3曲追加しました（再生して操作を試せます）', 3200);
  } catch (err) {
    console.error('Demo import failed:', err);
    showToast(`テスト音声の作成エラー：${formatErrorMessage(err)}`, 4200);
  } finally {
    setImportProgress(false);
    state.isImporting = false;
  }
}

// ============================================================================
// Folder Create / Rename / Menu / Delete
// ============================================================================

function openFolderModal(mode, targetId = null) {
  state.modalMode = mode;
  state.modalTargetFolderId = mode === 'rename' ? targetId : null;
  state.modalTargetTrackId = mode === 'rename-track' ? targetId : null;

  if (mode === 'rename') {
    const folder = state.allFolders.find((f) => f.id === targetId);
    if (!folder) return;
    els.playlistModalTitle.textContent = 'フォルダ名を変更';
    els.playlistModalHint.textContent = '';
    els.playlistNameInput.placeholder = 'フォルダ名を入力';
    els.playlistNameInput.value = folder.name;
  } else if (mode === 'rename-track') {
    const track = state.allTracks.find((t) => t.id === targetId);
    if (!track) return;
    els.playlistModalTitle.textContent = 'トラック名を変更';
    els.playlistModalHint.textContent = '';
    els.playlistNameInput.placeholder = 'タイトルを入力';
    els.playlistNameInput.value = track.title;
  } else {
    const parentPath = getFolderDisplayPath(state.currentFolderId);
    els.playlistModalTitle.textContent = '新しいフォルダを作成';
    els.playlistModalHint.textContent = `作成先：${parentPath}`;
    els.playlistNameInput.placeholder = '例：英語のハノン上級、Disc 1、Unit 1';
    els.playlistNameInput.value = '';
  }

  openSheet(els.playlistModal);
  setTimeout(() => els.playlistNameInput.focus(), 60);
}

function openAddSheet() {
  els.addSheetTargetLabel.textContent = state.currentFolderId
    ? getFolderDisplayPath(state.currentFolderId)
    : 'ライブラリ（トップ）';
  openSheet(els.addActionSheet);
}

function openFolderMenu(folderId, { isCurrentView = false } = {}) {
  const isRootTarget = !folderId || folderId === db.ROOT_FOLDER_ID;
  const folder = isRootTarget ? null : state.allFolders.find((f) => f.id === folderId);
  if (!isRootTarget && !folder) return;

  const targetKey = isRootTarget ? db.ROOT_FOLDER_ID : folder.id;
  state.menuTargetFolderId = targetKey;
  els.playlistMenuTitle.textContent = isRootTarget ? 'ライブラリ' : folder.name;

  const directCount = state.allTracks.filter(
    (t) => (t.playlistId || db.ROOT_FOLDER_ID) === targetKey
  ).length;

  els.menuToggleSelect.hidden = !isCurrentView || directCount < 1;
  els.menuSortPlaylist.hidden = directCount < 2;
  els.menuToggleReorder.hidden = !isCurrentView || directCount < 2;
  els.menuMoveAllFolderTracks.hidden = directCount < 1;
  els.menuMoveAllFolderTracks.querySelector('.sheet-action-title').textContent = isRootTarget
    ? `トップの音声（${directCount}曲）をフォルダへ移動`
    : `中の音声（${directCount}曲）を別フォルダへ移動`;
  els.menuMovePlaylist.hidden = isRootTarget;
  els.menuRenamePlaylist.hidden = isRootTarget;
  els.menuDeletePlaylist.hidden = isRootTarget;

  openSheet(els.playlistMenuSheet);
}

function openTrackMenu(trackId) {
  const track = state.allTracks.find((t) => t.id === trackId);
  if (!track) return;
  state.menuTargetTrackId = trackId;
  els.trackMenuTitle.textContent = track.title;
  openSheet(els.trackMenuSheet);
}

function openMovePicker(context) {
  state.moveContext = context;
  els.moveNewFolderInput.value = '';

  if (context.type === 'folder') {
    const folder = state.allFolders.find((f) => f.id === context.folderId);
    if (!folder) return;
    els.movePickerTitle.textContent = 'フォルダの移動先を選択';
    els.movePickerDesc.textContent = `「${folder.name}」の移動先を選んでください`;
  } else {
    const count = context.trackIds.length;
    if (count === 1) {
      const t = state.allTracks.find((x) => x.id === context.trackIds[0]);
      els.movePickerTitle.textContent = '音声の移動先を選択';
      els.movePickerDesc.textContent = `「${t?.title || 'トラック'}」の移動先を選んでください`;
    } else {
      els.movePickerTitle.textContent = `${count}曲の移動先を選択`;
      els.movePickerDesc.textContent = `選択した ${count}曲 をまとめて移動します`;
    }
  }

  els.movePickerList.innerHTML = '';

  const addDestOption = ({ id, label, depth, iconHtml, disabled, tagText }) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'move-dest-btn';
    btn.disabled = disabled;
    if (depth > 0) {
      btn.style.paddingLeft = `${12 + depth * 18}px`;
      const branch = document.createElement('span');
      branch.className = 'tree-branch';
      branch.textContent = '└';
      branch.setAttribute('aria-hidden', 'true');
      btn.appendChild(branch);
    }

    const icon = document.createElement('span');
    icon.className = 'tree-node-icon';
    icon.innerHTML = iconHtml;

    const name = document.createElement('span');
    name.className = 'move-dest-name';
    name.textContent = label;

    btn.append(icon, name);

    if (tagText) {
      const tag = document.createElement('span');
      tag.className = 'move-dest-tag';
      tag.textContent = tagText;
      btn.appendChild(tag);
    }

    if (!disabled) {
      btn.addEventListener('click', () => executeMove(id));
    }

    li.appendChild(btn);
    els.movePickerList.appendChild(li);
  };

  // Option 0: Root (ライブラリ トップ)
  let rootDisabled = false;
  let rootTag = '';
  if (context.type === 'folder') {
    const folder = state.allFolders.find((f) => f.id === context.folderId);
    if ((folder?.parentId ?? null) === null) {
      rootDisabled = true;
      rootTag = '現在地';
    }
  } else if (context.sourceFolderId === db.ROOT_FOLDER_ID || context.sourceFolderId === null) {
    rootDisabled = true;
    rootTag = '現在地';
  }

  addDestOption({
    id: null,
    label: 'ライブラリ（トップ）',
    depth: 0,
    iconHtml: HOME_SVG,
    disabled: rootDisabled,
    tagText: rootTag,
  });

  // Full indented folder hierarchy
  const tree = db.buildIndentedFolderTree(state.allFolders);
  const movingDescendants =
    context.type === 'folder'
      ? new Set(db.collectDescendantFolderIds(state.allFolders, context.folderId))
      : null;

  for (const { folder, depth } of tree) {
    let disabled = false;
    let tagText = '';

    if (context.type === 'folder') {
      const movingFolder = state.allFolders.find((f) => f.id === context.folderId);
      if (folder.id === context.folderId) {
        disabled = true;
        tagText = '移動対象';
      } else if (movingDescendants.has(folder.id)) {
        disabled = true;
        tagText = '配下フォルダ';
      } else if ((movingFolder?.parentId ?? null) === folder.id) {
        disabled = true;
        tagText = '現在地';
      }
    } else if (context.sourceFolderId === folder.id) {
      disabled = true;
      tagText = '現在地';
    }

    addDestOption({
      id: folder.id,
      label: folder.name,
      depth: depth + 1,
      iconHtml: FOLDER_CLOSED_SVG,
      disabled,
      tagText,
    });
  }

  openSheet(els.movePickerSheet);
}

async function executeMove(targetFolderId, { fromLock = false } = {}) {
  const ctx = state.moveContext;
  if (!ctx) return;
  if (!fromLock && state.isSubmittingModal) return;

  if (!fromLock) state.isSubmittingModal = true;
  closeAllSheets();
  state.moveContext = null;

  try {
    const destLabel = targetFolderId ? getFolderDisplayPath(targetFolderId) : 'ライブラリ（トップ）';

    if (ctx.type === 'folder') {
      const folder = state.allFolders.find((f) => f.id === ctx.folderId);
      const updated = await db.moveFolder(ctx.folderId, targetFolderId);
      if (!updated) {
        showToast('この場所には移動できません');
        return;
      }
      await refreshLibrary(state.currentFolderId);
      renderPlayerFull();
      showToast(`「${folder?.name || 'フォルダ'}」を「${destLabel}」へ移動しました`);
      return;
    }

    if (ctx.type === 'tracks') {
      const moved = await db.moveTracks(ctx.trackIds, targetFolderId);
      exitSelectionMode(false);
      await refreshLibrary(state.currentFolderId);
      renderPlayerFull();
      showToast(`${moved}曲を「${destLabel}」へ移動しました`);
    }
  } catch (err) {
    console.error('Move failed:', err);
    showToast(`移動に失敗しました：${formatErrorMessage(err)}`, 4200);
  } finally {
    if (!fromLock) state.isSubmittingModal = false;
  }
}

// ============================================================================
// Storage Summary
// ============================================================================

async function refreshStorageSummary() {
  const summary = await db.getStorageSummary();
  els.statPlaylists.textContent = String(summary.playlistCount);
  els.statTracks.textContent = String(summary.trackCount);
  els.statSize.textContent = formatBytes(summary.audioBytes);

  if (summary.persisted === true) {
    els.persistBadge.textContent = '永続化で保護済み';
    els.persistBadge.className = 'status-badge is-teal';
  } else if (isIosNonStandalone()) {
    els.persistBadge.textContent = 'ホーム画面追加を推奨';
    els.persistBadge.className = 'status-badge is-accent';
  } else {
    els.persistBadge.textContent = '端末内保存アクティブ';
    els.persistBadge.className = 'status-badge';
  }
}

// ============================================================================
// Speed Adjustment (Direct 0.1 Increments)
// ============================================================================

async function stepPlaybackRate(delta) {
  const current = Math.round((Number(player.settings.playbackRate) || 1.0) * 10) / 10;
  const next = Math.round(clamp(current + delta, 0.5, 2.0) * 10) / 10;
  if (next === current) return;
  try {
    await player.setPlaybackRate(next);
    triggerAnimation(els.speedVal, 'is-bumped');
  } catch (err) {
    console.error('Playback rate update failed:', err);
    showToast(`再生速度の保存に失敗しました：${formatErrorMessage(err)}`, 4000);
  }
}

// ============================================================================
// Event Wiring
// ============================================================================

function bindEvents() {
  window.addEventListener('online', updateNetworkChip);
  window.addEventListener('offline', updateNetworkChip);

  desktopMedia.addEventListener('change', () => {
    if (desktopMedia.matches && state.activeTab === 'player') {
      setActiveTab('library');
    } else {
      updateMiniPlayerVisibility();
    }
  });

  els.iosBannerClose.addEventListener('click', () => {
    els.iosBanner.hidden = true;
    db.saveSettings({ iosBannerDismissed: true }).catch(() => {});
  });

  els.tabBar.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  // Library 3-mode switcher (Folders | Favorites | Recent 5 History)
  document.querySelectorAll('[data-libmode]').forEach((btn) => {
    btn.addEventListener('click', () => setLibraryMode(btn.dataset.libmode));
  });

  // Player favorite toggle
  els.btnFavoriteTrack.addEventListener('click', () => {
    if (player.currentTrack) {
      toggleFavorite(player.currentTrack.id);
    }
  });

  // Player deck folder pill -> jump straight to that folder in Library
  els.deckPlaylistPill.addEventListener('click', () =>
    runSafeAction('フォルダの表示', async () => {
      const plId = player.playlist?.id;
      if (plId === '__favorites__') {
        setActiveTab('library');
        setLibraryMode('favorites');
        return;
      }
      let folderId = null;
      if (plId && plId.startsWith('nested:')) {
        const raw = plId.slice('nested:'.length);
        folderId = raw === db.ROOT_FOLDER_ID ? null : raw;
      } else if (plId && plId !== db.ROOT_FOLDER_ID) {
        folderId = plId;
      }
      setActiveTab('library');
      setLibraryMode('folders');
      await navigateToFolder(folderId, { slideFrom: null });
    })
  );

  // Play all favorites
  els.btnPlayAllFavorites.addEventListener('click', () =>
    runSafeAction('お気に入り再生', async () => {
      if (state.favorites.length === 0) return;
      await player.loadTrack(
        { id: '__favorites__', name: 'お気に入り' },
        state.favorites,
        state.favorites[0].id,
        { autoplay: true }
      );
      if (!desktopMedia.matches) {
        setActiveTab('player');
      }
    })
  );

  // Clear playback history
  els.btnClearHistory.addEventListener('click', () =>
    runSafeAction('再生履歴のクリア', async () => {
      await db.clearPlayHistory();
      await refreshFavoritesAndHistory();
      showToast('再生履歴をクリアしました');
    })
  );

  // File pickers & Add Action Sheet
  const triggerAudioPicker = () => {
    els.audioFileInput.value = '';
    els.audioFileInput.click();
  };
  const triggerZipPicker = () => {
    els.zipFileInput.value = '';
    els.zipFileInput.click();
  };

  els.emptyCreateFolderBtn.addEventListener('click', () => {
    setActiveTab('library');
    openFolderModal('create');
  });
  els.emptyImportBtn.addEventListener('click', triggerAudioPicker);

  els.btnOpenAddSheet.addEventListener('click', openAddSheet);
  els.btnCreateFolder.addEventListener('click', () => {
    closeAllSheets();
    openFolderModal('create');
  });
  els.btnImportAudio.addEventListener('click', () => {
    closeAllSheets();
    triggerAudioPicker();
  });
  els.btnImportZip.addEventListener('click', () => {
    closeAllSheets();
    triggerZipPicker();
  });

  els.libEmptyAddAudioBtn.addEventListener('click', triggerAudioPicker);
  els.libEmptyCreateFolderBtn.addEventListener('click', () => openFolderModal('create'));

  els.audioFileInput.addEventListener('change', (e) => handleSelectedFiles(e.target.files));
  els.zipFileInput.addEventListener('change', (e) => handleSelectedFiles(e.target.files));

  // Demo audio triggers
  els.emptyDemoBtn.addEventListener('click', importDemoPlaylist);
  els.libEmptyDemoBtn.addEventListener('click', importDemoPlaylist);
  els.btnSettingsDemo.addEventListener('click', importDemoPlaylist);

  // Cloud guide modal
  const openCloudGuide = () => openSheet(els.cloudGuideSheet);
  els.emptyCloudGuideBtn.addEventListener('click', openCloudGuide);
  els.libCloudGuideBtn.addEventListener('click', openCloudGuide);

  // Collapsible inline search toggle
  els.btnToggleSearch.addEventListener('click', () => {
    if (state.searchOpen || state.searchQuery) {
      state.searchOpen = false;
      state.searchQuery = '';
      els.trackSearchInput.value = '';
      renderFolderHeader();
      renderFolderAndTrackLists();
    } else {
      state.searchOpen = true;
      renderFolderHeader();
      setTimeout(() => els.trackSearchInput.focus(), 40);
    }
  });

  // Play all tracks recursively under current folder
  els.btnPlayAllNested.addEventListener('click', () =>
    runSafeAction('連続再生', async () => {
      const targetKey = state.currentFolderId || db.ROOT_FOLDER_ID;
      const tracks = await db.listTracksRecursive(targetKey);
      if (tracks.length === 0) return;
      const label = `${getFolderDisplayPath(targetKey)}（配下すべて）`;
      await player.loadTrack({ id: `nested:${targetKey}`, name: label }, tracks, tracks[0].id, {
        autoplay: true,
      });
      if (!desktopMedia.matches) {
        setActiveTab('player');
      }
      showToast(`配下の ${tracks.length}曲を連続再生します`);
    })
  );

  // Player top grab handle tap -> smoothly descend to Library
  els.playerDragHandle.addEventListener('click', () => {
    dismissPlayerToLibrary();
  });

  // Player transport controls
  els.btnPlayPause.addEventListener('click', () =>
    runSafeAction('再生切替', () => player.togglePlayPause())
  );
  els.btnSkipBack.addEventListener('click', () => {
    triggerAnimation(els.btnSkipBack, 'is-kick-back');
    player.skipBackward();
  });
  els.btnSkipFwd.addEventListener('click', () => {
    triggerAnimation(els.btnSkipFwd, 'is-kick-fwd');
    player.skipForward();
  });
  els.btnPrevTrack.addEventListener('click', () =>
    runSafeAction('前の曲へ移動', () => player.prevTrack())
  );
  els.btnNextTrack.addEventListener('click', () =>
    runSafeAction('次の曲へ移動', () => player.nextTrack())
  );

  // Direct Inline 0.1 Speed Stepper
  els.btnSpeedDown.addEventListener('click', () => stepPlaybackRate(-0.1));
  els.btnSpeedUp.addEventListener('click', () => stepPlaybackRate(0.1));
  els.btnSpeedReset.addEventListener('click', () =>
    runSafeAction('再生速度の変更', async () => {
      if (Math.abs((player.settings.playbackRate || 1.0) - 1.0) < 0.01) return;
      await player.setPlaybackRate(1.0);
      triggerAnimation(els.speedVal, 'is-bumped');
      showToast('再生速度を 1.0x に戻しました');
    })
  );

  // Mini player
  els.miniInfoBtn.addEventListener('click', () => setActiveTab('player'));
  els.miniSkipBack.addEventListener('click', () => player.skipBackward());
  els.miniPlayPause.addEventListener('click', () =>
    runSafeAction('再生切替', () => player.togglePlayPause())
  );

  // Utility strip
  els.btnSleep.addEventListener('click', () => openSheet(els.sleepSheet));

  els.btnAB.addEventListener('click', () => {
    const ab = player.toggleAB();
    if (ab.a !== null && ab.b === null) {
      showToast(`A点を ${formatTime(ab.a, true)} に設定。終了位置でもう一度タップ`);
    } else if (ab.active) {
      showToast(`A-Bリピート開始（${formatTime(ab.a)} 〜 ${formatTime(ab.b)}）`);
    } else {
      showToast('A-Bリピートを解除しました');
    }
  });

  els.abMinusA.addEventListener('click', () => player.nudgeA(-0.5));
  els.abPlusA.addEventListener('click', () => player.nudgeA(0.5));
  els.abMinusB.addEventListener('click', () => player.nudgeB(-0.5));
  els.abPlusB.addEventListener('click', () => player.nudgeB(0.5));
  els.abClearBtn.addEventListener('click', () => {
    player.clearAB();
    showToast('A-Bリピートを解除しました');
  });

  els.btnRepeat.addEventListener('click', () =>
    runSafeAction('リピート設定', async () => {
      const mode = await player.cycleRepeatMode();
      const names = {
        sequential: '連続再生（末尾で停止）',
        all: '全曲リピート',
        one: '1曲リピート',
      };
      showToast(`リピート：${names[mode]}`);
    })
  );

  els.btnLockMode.addEventListener('click', () =>
    runSafeAction('ロック画面設定', async () => {
      const next = player.settings.lockScreenMode === 'skip' ? 'track' : 'skip';
      await player.setLockScreenMode(next);
      const skip = player.settings.skipSeconds || 5;
      showToast(
        next === 'skip'
          ? `ロック画面ボタン：${skip}秒戻し / 進み`
          : 'ロック画面ボタン：前の曲 / 次の曲'
      );
    })
  );

  // Sleep sheet controls
  els.sleepSheet.querySelectorAll('[data-sleep]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.sleep;
      player.setSleepTimer(val);
      closeAllSheets();
      if (val === 'off') {
        showToast('スリープタイマーをOFFにしました');
      } else if (val === 'end-of-track') {
        showToast('このトラックの終了後に自動停止します');
      } else {
        showToast(`${val}分後に自動停止します`);
      }
    });
  });

  // Library header "..." menu & mode strips
  els.btnPlaylistMenu.addEventListener('click', () => {
    openFolderMenu(state.currentFolderId, { isCurrentView: true });
  });

  els.menuToggleSelect.addEventListener('click', () => {
    closeAllSheets();
    exitReorderMode(false);
    state.selectionMode = true;
    state.selectedTrackIds.clear();
    renderFolderHeader();
    renderFolderAndTrackLists();
  });

  els.menuToggleReorder.addEventListener('click', () => {
    closeAllSheets();
    exitSelectionMode(false);
    state.reorderMode = !state.reorderMode;
    renderFolderHeader();
    renderFolderAndTrackLists();
  });

  els.btnExitReorderMode.addEventListener('click', () => exitReorderMode(true));

  els.btnSelectAllTracks.addEventListener('click', () => {
    pruneSelectedTracksToVisible();
    const visibleTracks = getVisibleDirectTracks();
    const allSelected =
      visibleTracks.length > 0 &&
      visibleTracks.every((t) => state.selectedTrackIds.has(t.id));
    if (allSelected) {
      visibleTracks.forEach((t) => state.selectedTrackIds.delete(t.id));
    } else {
      visibleTracks.forEach((t) => state.selectedTrackIds.add(t.id));
    }
    renderSelectionBar();
    renderFolderAndTrackLists();
  });

  els.btnExitSelectMode.addEventListener('click', () => exitSelectionMode(true));

  els.btnBatchMoveTracks.addEventListener('click', () => {
    pruneSelectedTracksToVisible();
    const ids = getVisibleDirectTracks()
      .filter((t) => state.selectedTrackIds.has(t.id))
      .map((t) => t.id);
    if (ids.length === 0) return;
    openMovePicker({
      type: 'tracks',
      trackIds: ids,
      sourceFolderId: state.currentFolderId || db.ROOT_FOLDER_ID,
    });
  });

  els.btnBatchDeleteTracks.addEventListener('click', () => {
    if (state.isDeleting) return;
    pruneSelectedTracksToVisible();
    const ids = getVisibleDirectTracks()
      .filter((t) => state.selectedTrackIds.has(t.id))
      .map((t) => t.id);
    if (ids.length === 0) return;
    if (!window.confirm(`選択した ${ids.length}曲 を端末から削除しますか？`)) return;
    state.isDeleting = true;
    runSafeAction('トラック削除', async () => {
      try {
        const deletingCurrent = player.currentTrack && ids.includes(player.currentTrack.id);
        await db.deleteTracks(ids);
        if (deletingCurrent) {
          player.stopAndClear();
        }
        exitSelectionMode(false);
        await refreshLibrary(state.currentFolderId);
        renderPlayerFull();
        showToast(`${ids.length}曲を削除しました`);
      } finally {
        state.isDeleting = false;
      }
    });
  });

  els.menuMovePlaylist.addEventListener('click', () => {
    const targetId = state.menuTargetFolderId;
    closeAllSheets();
    if (targetId && targetId !== db.ROOT_FOLDER_ID) {
      openMovePicker({ type: 'folder', folderId: targetId });
    }
  });

  els.menuMoveAllFolderTracks.addEventListener('click', () =>
    runSafeAction('移動先の準備', async () => {
      const targetId = state.menuTargetFolderId;
      closeAllSheets();
      if (!targetId) return;
      const tracks = await db.listTracksByPlaylist(targetId);
      if (tracks.length === 0) return;
      openMovePicker({
        type: 'tracks',
        trackIds: tracks.map((t) => t.id),
        sourceFolderId: targetId,
      });
    })
  );

  els.menuRenamePlaylist.addEventListener('click', () => {
    const targetId = state.menuTargetFolderId;
    closeAllSheets();
    if (targetId && targetId !== db.ROOT_FOLDER_ID) {
      openFolderModal('rename', targetId);
    }
  });

  els.menuSortPlaylist.addEventListener('click', () =>
    runSafeAction('並べ替え', async () => {
      const targetId = state.menuTargetFolderId;
      closeAllSheets();
      if (!targetId) return;
      await db.sortPlaylistTracksByName(targetId);
      await refreshLibrary(state.currentFolderId);
      showToast('ファイル名順（自然順）に並べ替えました');
    })
  );

  els.menuDeletePlaylist.addEventListener('click', () => {
    if (state.isDeleting) return;
    const targetId = state.menuTargetFolderId;
    closeAllSheets();
    if (!targetId) return;
    const folder = state.allFolders.find((f) => f.id === targetId);
    if (!folder) return;

    const stats = getFolderStats(targetId);
    const detail =
      stats.subfolderCount > 0 || stats.trackCount > 0
        ? `（中の ${stats.subfolderCount > 0 ? `${stats.subfolderCount}フォルダ・` : ''}${stats.trackCount}曲 も削除されます）`
        : '';

    if (!window.confirm(`フォルダ「${folder.name}」を削除しますか？${detail}`)) {
      return;
    }

    state.isDeleting = true;
    runSafeAction('フォルダ削除', async () => {
      try {
        const parentId = folder.parentId ?? null;
        const { deletedFolderIds, deletedTrackIds } = await db.deletePlaylistRecursive(targetId);
        if (player.currentTrack && deletedTrackIds.has(player.currentTrack.id)) {
          player.stopAndClear();
        }

        const nextFolder =
          state.currentFolderId && deletedFolderIds.has(state.currentFolderId)
            ? parentId
            : state.currentFolderId;

        await refreshLibrary(nextFolder);
        renderPlayerFull();
        showToast(`「${folder.name}」を削除しました`);
      } finally {
        state.isDeleting = false;
      }
    });
  });

  // Track Menu actions
  els.menuMoveTrack.addEventListener('click', () => {
    const trackId = state.menuTargetTrackId;
    closeAllSheets();
    if (!trackId) return;
    const track = state.allTracks.find((t) => t.id === trackId);
    if (!track) return;
    openMovePicker({
      type: 'tracks',
      trackIds: [trackId],
      sourceFolderId: track.playlistId || db.ROOT_FOLDER_ID,
    });
  });

  els.menuRenameTrack.addEventListener('click', () => {
    const trackId = state.menuTargetTrackId;
    closeAllSheets();
    if (trackId) openFolderModal('rename-track', trackId);
  });

  els.menuDeleteTrack.addEventListener('click', () => {
    if (state.isDeleting) return;
    const trackId = state.menuTargetTrackId;
    closeAllSheets();
    if (!trackId) return;
    const track = state.allTracks.find((t) => t.id === trackId);
    if (!track) return;
    if (!window.confirm(`「${track.title}」を端末から削除しますか？`)) return;
    state.isDeleting = true;
    runSafeAction('トラック削除', async () => {
      try {
        const deletingCurrent = player.currentTrack?.id === track.id;
        await db.deleteTrack(track.id);
        if (deletingCurrent) {
          player.stopAndClear();
        }
        await refreshLibrary(state.currentFolderId);
        renderPlayerFull();
        showToast('トラックを削除しました');
      } finally {
        state.isDeleting = false;
      }
    });
  });

  // Inline "Create new folder & move here" inside Move Picker
  els.moveNewFolderForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.isSubmittingModal) return;
    const name = els.moveNewFolderInput.value.trim();
    if (!name || !state.moveContext) return;
    state.isSubmittingModal = true;
    try {
      els.uninstallDoneBox.hidden = true;
      const newFolder = await db.createPlaylist(name, null);
      state.allFolders = await db.listPlaylists();
      await executeMove(newFolder.id, { fromLock: true });
    } catch (err) {
      console.error('Move-to-new-folder failed:', err);
      showToast(`フォルダ作成エラー：${formatErrorMessage(err)}`, 4000);
    } finally {
      state.isSubmittingModal = false;
    }
  });

  els.playlistForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.isSubmittingModal) return;
    const name = els.playlistNameInput.value.trim();
    if (!name) return;

    state.isSubmittingModal = true;
    try {
      if (state.modalMode === 'rename' && state.modalTargetFolderId) {
        await db.renamePlaylist(state.modalTargetFolderId, name);
        closeAllSheets();
        await refreshLibrary(state.currentFolderId);
        if (player.playlist?.id === state.modalTargetFolderId) {
          player.playlist = getFolderPlaylistObject(state.modalTargetFolderId);
        }
        renderPlayerFull();
        showToast('フォルダ名を変更しました');
      } else if (state.modalMode === 'rename-track' && state.modalTargetTrackId) {
        const updated = await db.renameTrack(state.modalTargetTrackId, name);
        closeAllSheets();
        if (updated && player.currentTrack?.id === updated.id) {
          player.currentTrack = { ...player.currentTrack, title: updated.title };
        }
        await refreshLibrary(state.currentFolderId);
        renderPlayerFull();
        showToast('トラック名を変更しました');
      } else {
        els.uninstallDoneBox.hidden = true;
        const folder = await db.createPlaylist(name, state.currentFolderId);
        closeAllSheets();
        // Open the newly created folder right away so user can upload directly into it!
        await navigateToFolder(folder.id, { slideFrom: 'right' });
        showToast(`「${folder.name}」を作成して開きました`);
      }
    } catch (err) {
      console.error('Folder/track save failed:', err);
      showToast(`保存エラー：${formatErrorMessage(err)}`, 4000);
    } finally {
      state.isSubmittingModal = false;
    }
  });

  // Search filter (clear text first, or close search box when already empty)
  els.trackSearchInput.addEventListener('input', () => {
    state.searchQuery = els.trackSearchInput.value;
    if (state.selectionMode) renderSelectionBar();
    renderFolderAndTrackLists();
  });
  els.trackSearchClear.addEventListener('click', () => {
    if (state.searchQuery) {
      state.searchQuery = '';
      els.trackSearchInput.value = '';
      els.trackSearchInput.focus();
      if (state.selectionMode) renderSelectionBar();
      renderFolderAndTrackLists();
    } else {
      state.searchOpen = false;
      renderFolderHeader();
    }
  });

  // Settings segmented controls
  document.querySelectorAll('[data-skip]').forEach((btn) => {
    btn.addEventListener('click', () =>
      runSafeAction('スキップ秒数の保存', async () => {
        const secs = Number(btn.dataset.skip);
        await player.setSkipSeconds(secs);
        showToast(`スキップ秒数を ${secs}秒 に変更しました`);
      })
    );
  });

  document.querySelectorAll('[data-lockmode]').forEach((btn) => {
    btn.addEventListener('click', () =>
      runSafeAction('ロック画面設定の保存', async () => {
        const mode = btn.dataset.lockmode;
        await player.setLockScreenMode(mode);
        showToast(
          mode === 'skip'
            ? 'ロック画面を「秒スキップ」に設定しました'
            : 'ロック画面を「曲送り / 戻し」に設定しました'
        );
      })
    );
  });

  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.addEventListener('click', () =>
      runSafeAction('テーマ設定の保存', async () => {
        const theme = btn.dataset.themeOpt;
        await db.saveSettings({ theme });
        applyTheme(theme);
      })
    );
  });

  // STEP 1 Uninstall cleanup: delete all IndexedDB data + Cache Storage + unregister SW
  els.btnClearAllData.addEventListener('click', async () => {
    if (state.isDeleting) return;
    if (
      !window.confirm(
        '端末内に保存されたすべてのフォルダ・音声データ・オフラインキャッシュを削除します。よろしいですか？'
      )
    ) {
      return;
    }
    state.isDeleting = true;
    try {
      const freshSettings = { ...db.DEFAULT_SETTINGS };
      activeSwRegistration = null;
      player.stopAndClear();
      player.applySettings(freshSettings);
      await player.flushPendingSettings();
      await db.clearAllDataAndCaches();

      // Reset in-memory UI state directly without immediately reopening IndexedDB
      state.allFolders = [];
      state.allTracks = [];
      state.favorites = [];
      state.history = [];
      state.currentFolderId = null;
      state.childFolders = [];
      state.directTracks = [];
      state.searchQuery = '';
      state.searchOpen = false;
      els.trackSearchInput.value = '';
      exitSelectionMode(false);
      exitReorderMode(false);

      applyTheme(freshSettings.theme);

      els.favCountBadge.hidden = true;
      els.historyCountBadge.hidden = true;
      els.statPlaylists.textContent = '0';
      els.statTracks.textContent = '0';
      els.statSize.textContent = '0 B';

      renderBreadcrumbs();
      renderFolderHeader();
      renderFolderAndTrackLists();
      renderFavoritesList();
      renderHistoryList();
      renderPlayerFull();
      els.uninstallDoneBox.hidden = false;
      showToast('データとキャッシュをすべて削除しました', 3600);
    } catch (err) {
      console.error('Uninstall cleanup failed:', err);
      showToast(`削除エラー：${formatErrorMessage(err)}`, 4000);
    } finally {
      state.isDeleting = false;
    }
  });

  // Sheet close buttons & backdrop clicks (smooth fade + slide-down close)
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => closeAllSheets({ animate: true }));
  });
  ALL_SHEETS().forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeAllSheets({ animate: true });
    });
  });

  // Player controller events
  player.addEventListener('trackchange', () => {
    renderPlayerFull();
    renderFolderAndTrackLists();
    renderFavoritesList();
    renderHistoryList();
  });
  player.addEventListener('state', (e) => {
    const snap = e.detail;
    if (!snap?.currentTrack) {
      renderPlayerFull();
    } else {
      els.deckPlaylistPill.textContent = snap.playlist?.name || 'ライブラリ';
      els.deckTrackPos.textContent = `${snap.currentIndex + 1} / ${snap.tracks.length}`;
      els.nowTitle.textContent = snap.currentTrack.title;
      els.miniTitle.textContent = snap.currentTrack.title;
      renderFavoriteButton(snap);
      renderPlayState(snap);
    }
    renderFolderAndTrackLists();
    renderFavoritesList();
    renderHistoryList();
    updateMiniPlayerVisibility();
  });
  player.addEventListener('historychange', () => {
    refreshFavoritesAndHistory().catch(() => {});
  });
  player.addEventListener('time', (e) => {
    renderTimeAndScrubber(e.detail);
    if (e.detail?.ab?.a !== null && e.detail.duration > 0 && els.scrubberPinA.hidden) {
      renderABControls(e.detail);
    }
  });
  player.addEventListener('trackmeta', () => {
    const snap = player.getSnapshot();
    if (snap.ab.a !== null) {
      renderABControls(snap);
    }
    renderFolderAndTrackLists();
    renderFavoritesList();
    renderHistoryList();
  });
  player.addEventListener('settings', () => {
    renderUtilityControls(player.getSnapshot());
  });
  player.addEventListener('ab', () => {
    const snap = player.getSnapshot();
    renderABControls(snap);
    renderStatusBadges(snap);
  });
  player.addEventListener('sleep', () => {
    const snap = player.getSnapshot();
    renderSleepState(snap.sleep);
    renderStatusBadges(snap);
  });
  player.addEventListener('notice', (e) => {
    if (e.detail?.message) showToast(e.detail.message);
  });
  player.addEventListener('error', (e) => {
    if (e.detail?.message) showToast(e.detail.message, 4000);
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!els.importProgressModal.hidden) return;

    if (e.key === 'Escape') {
      closeAllSheets({ animate: true });
      return;
    }
    if (!player.currentTrack) return;

    if (e.code === 'Space') {
      e.preventDefault();
      runSafeAction('再生切替', () => player.togglePlayPause());
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (e.shiftKey) runSafeAction('前の曲へ移動', () => player.prevTrack());
      else {
        triggerAnimation(els.btnSkipBack, 'is-kick-back');
        player.skipBackward();
      }
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (e.shiftKey) runSafeAction('次の曲へ移動', () => player.nextTrack());
      else {
        triggerAnimation(els.btnSkipFwd, 'is-kick-fwd');
        player.skipForward();
      }
    } else if (e.key === '[') {
      stepPlaybackRate(-0.1);
    } else if (e.key === ']') {
      stepPlaybackRate(0.1);
    }
  });

  // Persistent history guard: catches any iOS left-bezel back gesture that slips past
  // touchstart, re-arms the guard so the app never reloads/jumps to Player, debounces
  // against our custom swipe (500ms) so double-back is impossible, and steps up 1 folder.
  window.addEventListener('popstate', (e) => {
    if (e.state?.epGuard) {
      try {
        window.history.pushState({ epApp: true, epFolder: state.currentFolderId }, '');
      } catch {
        // ignore
      }
    }

    if (state.isImporting || !els.importProgressModal.hidden) {
      return;
    }

    if (isAnyModalOpen()) {
      closeAllSheets({ animate: true });
      return;
    }

    if (Date.now() - lastFolderBackAt < 500) {
      return;
    }
    if (
      state.activeTab === 'library' &&
      state.libraryMode === 'folders' &&
      state.currentFolderId
    ) {
      goToParentFolder();
    }
  });

  bindScrubber();
  bindLibrarySwipes();
  bindPlayerSwipeDown();
  bindMiniPlayerSwipeUp();
}

// ============================================================================
// Service Worker Registration & Startup
// ============================================================================

let activeSwRegistration = null;

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    activeSwRegistration = await navigator.serviceWorker.register('./sw.js', {
      scope: './',
      updateViaCache: 'none',
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && activeSwRegistration) {
        activeSwRegistration.update().catch(() => {});
      }
    });
  } catch (err) {
    console.warn('ServiceWorker registration failed:', err);
  }
}

async function init() {
  updateNetworkChip();
  bindEvents();

  registerServiceWorker();
  db.requestPersistentStorage().catch(() => {});

  const settings = await db.getSettings();
  player.applySettings(settings);
  applyTheme(settings.theme);

  if (isIosNonStandalone() && !settings.iosBannerDismissed) {
    els.iosBanner.hidden = false;
  }

  const last = await db.getLastPlayback();
  const initialFolderId =
    last?.playlistId && last.playlistId !== db.ROOT_FOLDER_ID && !last.playlistId.startsWith('nested:')
      ? last.playlistId
      : null;

  await refreshLibrary(initialFolderId);
  armHistoryGuard(state.currentFolderId);

  let restored = false;
  if (last?.trackId) {
    const savedTrack = await db.getTrack(last.trackId);
    if (savedTrack) {
      const folderKey = savedTrack.playlistId || db.ROOT_FOLDER_ID;
      const tracks = await db.listTracksByPlaylist(folderKey);
      if (tracks.some((t) => t.id === savedTrack.id)) {
        await player.loadTrack(getFolderPlaylistObject(folderKey), tracks, savedTrack.id, {
          autoplay: false,
          startAt: last.position ?? null,
        });
        restored = true;
      }
    }
  }
  if (!restored && state.allTracks.length > 0) {
    const first = state.allTracks[0];
    const folderKey = first.playlistId || db.ROOT_FOLDER_ID;
    const tracks = await db.listTracksByPlaylist(folderKey);
    if (tracks.length > 0) {
      await player.loadTrack(getFolderPlaylistObject(folderKey), tracks, tracks[0].id, {
        autoplay: false,
      });
    }
  }

  renderPlayerFull();
  setActiveTab(desktopMedia.matches ? 'library' : 'player', { animate: false });
}

init().catch((err) => {
  console.error('Initialization failed:', err);
  showToast(`アプリの初期化中にエラーが発生しました（${err?.message || '再読み込みしてください'}）`, 5000);
});
