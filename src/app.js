/**
 * EchoPocket — Main Application UI Controller
 */

import * as db from './db.js';
import { buildDemoTracks } from './demo-audio.js';
import { AudioPlayerController } from './player.js';
import {
  cleanPlaylistName,
  cleanTrackTitle,
  clamp,
  compareNatural,
  formatBytes,
  formatTime,
  inferAudioMimeType,
  isIosNonStandalone,
  isSupportedAudioFile,
  isZipFile,
} from './utils.js';
import { extractZipEntryBlob, listZipAudioEntries } from './zip.js';

const DIAL_CIRCUMFERENCE = 2 * Math.PI * 74; // r=74 in index.html SVG

const state = {
  activeTab: 'player', // 'player' | 'library' | 'settings'
  playlists: [],
  playlistCounts: new Map(),
  selectedPlaylistId: null,
  selectedTracks: [],
  searchQuery: '',
  reorderMode: false,
  playlistModalMode: 'create', // 'create' | 'rename'
  isScrubbing: false,
  scrubPreviewTime: 0,
  toastTimer: null,
};

const player = new AudioPlayerController();
const desktopMedia = window.matchMedia('(min-width: 900px)');

// --- DOM References ---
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
  emptyImportBtn: $('emptyImportBtn'),
  emptyZipBtn: $('emptyZipBtn'),
  emptyDemoBtn: $('emptyDemoBtn'),
  emptyCloudGuideBtn: $('emptyCloudGuideBtn'),
  deckPlaylistPill: $('deckPlaylistPill'),
  deckTrackPos: $('deckTrackPos'),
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
  btnSpeed: $('btnSpeed'),
  speedVal: $('speedVal'),
  btnAB: $('btnAB'),
  abVal: $('abVal'),
  btnRepeat: $('btnRepeat'),
  repeatVal: $('repeatVal'),
  btnSleep: $('btnSleep'),
  sleepVal: $('sleepVal'),
  btnLockMode: $('btnLockMode'),
  lockModeVal: $('lockModeVal'),

  // Library
  playlistBar: $('playlistBar'),
  btnImportAudio: $('btnImportAudio'),
  btnImportZip: $('btnImportZip'),
  playlistHeaderCard: $('playlistHeaderCard'),
  playlistHeading: $('playlistHeading'),
  playlistSubmeta: $('playlistSubmeta'),
  btnSortNatural: $('btnSortNatural'),
  btnToggleReorder: $('btnToggleReorder'),
  btnPlaylistMenu: $('btnPlaylistMenu'),
  searchWrap: $('searchWrap'),
  trackSearchInput: $('trackSearchInput'),
  trackSearchClear: $('trackSearchClear'),
  trackList: $('trackList'),
  libraryEmpty: $('libraryEmpty'),
  libEmptyDemoBtn: $('libEmptyDemoBtn'),
  libCloudGuideBtn: $('libCloudGuideBtn'),

  // Settings
  statPlaylists: $('statPlaylists'),
  statTracks: $('statTracks'),
  statSize: $('statSize'),
  persistBadge: $('persistBadge'),
  btnSettingsDemo: $('btnSettingsDemo'),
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
  speedSheet: $('speedSheet'),
  speedDecBtn: $('speedDecBtn'),
  speedIncBtn: $('speedIncBtn'),
  fineSpeedVal: $('fineSpeedVal'),
  sleepSheet: $('sleepSheet'),
  playlistModal: $('playlistModal'),
  playlistModalTitle: $('playlistModalTitle'),
  playlistForm: $('playlistForm'),
  playlistNameInput: $('playlistNameInput'),
  playlistMenuSheet: $('playlistMenuSheet'),
  menuRenamePlaylist: $('menuRenamePlaylist'),
  menuSortPlaylist: $('menuSortPlaylist'),
  menuDeletePlaylist: $('menuDeletePlaylist'),
  cloudGuideSheet: $('cloudGuideSheet'),
  importProgressModal: $('importProgressModal'),
  importProgressTitle: $('importProgressTitle'),
  importProgressFill: $('importProgressFill'),
  importProgressDetail: $('importProgressDetail'),
  toast: $('toast'),
};

// ============================================================================
// Toast & Modals
// ============================================================================

function showToast(message, durationMs = 2600) {
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, durationMs);
}

function openSheet(sheetEl) {
  sheetEl.hidden = false;
}

function closeAllSheets() {
  [
    els.speedSheet,
    els.sleepSheet,
    els.playlistModal,
    els.playlistMenuSheet,
    els.cloudGuideSheet,
  ].forEach((s) => {
    s.hidden = true;
  });
}

// ============================================================================
// Navigation & Layout
// ============================================================================

function setActiveTab(tab) {
  if (desktopMedia.matches && tab === 'player') {
    tab = 'library';
  }
  state.activeTab = tab;

  els.viewPlayer.classList.toggle('is-active', tab === 'player');
  els.viewLibrary.classList.toggle('is-active', tab === 'library');
  els.viewSettings.classList.toggle('is-active', tab === 'settings');

  els.tabBar.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === tab);
  });

  if (tab === 'settings') {
    refreshStorageSummary();
  }
  updateMiniPlayerVisibility();
}

function updateMiniPlayerVisibility() {
  const showMini =
    !desktopMedia.matches &&
    Boolean(player.currentTrack) &&
    state.activeTab !== 'player';

  els.miniPlayer.hidden = !showMini;
  els.viewsContainer.classList.toggle('has-miniplayer', showMini);
}

function applyTheme(theme) {
  const valid = theme === 'light' || theme === 'dark' ? theme : 'auto';
  document.documentElement.dataset.theme = valid;
  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.themeOpt === valid);
  });
}

function updateNetworkChip() {
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  els.offlineChip.classList.toggle('is-offline', isOffline);
  els.offlineLabel.textContent = isOffline ? 'オフライン再生中' : 'オフライン保存OK';
}

// ============================================================================
// Library Data & Rendering
// ============================================================================

async function refreshLibrary(selectPlaylistId = state.selectedPlaylistId) {
  const [playlists, allTracks] = await Promise.all([
    db.listPlaylists(),
    db.listAllTracks(),
  ]);

  const counts = new Map();
  for (const t of allTracks) {
    counts.set(t.playlistId, (counts.get(t.playlistId) || 0) + 1);
  }

  state.playlists = playlists;
  state.playlistCounts = counts;

  if (playlists.length === 0) {
    state.selectedPlaylistId = null;
    state.selectedTracks = [];
  } else if (selectPlaylistId && playlists.some((p) => p.id === selectPlaylistId)) {
    state.selectedPlaylistId = selectPlaylistId;
    state.selectedTracks = await db.listTracksByPlaylist(selectPlaylistId);
  } else {
    state.selectedPlaylistId = playlists[0].id;
    state.selectedTracks = await db.listTracksByPlaylist(playlists[0].id);
  }

  // Keep active playback queue synced if it points to the selected playlist
  const activePl = playlists.find((p) => p.id === state.selectedPlaylistId) || null;
  if (activePl && player.playlist?.id === activePl.id) {
    player.syncPlaylistTracks(activePl, state.selectedTracks);
  }

  renderPlaylistBar();
  renderTrackList();
  refreshStorageSummary();
}

function renderPlaylistBar() {
  els.playlistBar.innerHTML = '';

  for (const pl of state.playlists) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'playlist-chip';
    btn.setAttribute('role', 'tab');
    const selected = pl.id === state.selectedPlaylistId;
    btn.classList.toggle('is-selected', selected);
    btn.setAttribute('aria-selected', String(selected));

    const nameSpan = document.createElement('span');
    nameSpan.textContent = pl.name;
    const countSpan = document.createElement('span');
    countSpan.className = 'playlist-chip-count tabular';
    countSpan.textContent = String(state.playlistCounts.get(pl.id) || 0);

    btn.append(nameSpan, countSpan);
    btn.addEventListener('click', async () => {
      state.searchQuery = '';
      els.trackSearchInput.value = '';
      els.trackSearchClear.hidden = true;
      state.reorderMode = false;
      els.btnToggleReorder.classList.remove('is-active');
      els.btnToggleReorder.setAttribute('aria-pressed', 'false');
      await refreshLibrary(pl.id);
    });

    els.playlistBar.appendChild(btn);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'playlist-add-chip';
  addBtn.textContent = '+ 新規';
  addBtn.addEventListener('click', () => openPlaylistModal('create'));
  els.playlistBar.appendChild(addBtn);
}

function renderTrackList() {
  const activePl = state.playlists.find((p) => p.id === state.selectedPlaylistId);

  if (!activePl) {
    els.playlistHeaderCard.hidden = true;
    els.trackList.innerHTML = '';
    els.libraryEmpty.hidden = false;
    return;
  }

  els.playlistHeaderCard.hidden = false;
  els.playlistHeading.textContent = activePl.name;

  const totalBytes = state.selectedTracks.reduce((sum, t) => sum + (t.size || 0), 0);
  els.playlistSubmeta.textContent = `${state.selectedTracks.length}曲 ・ ${formatBytes(totalBytes)}`;

  els.searchWrap.hidden = state.selectedTracks.length < 4 && !state.searchQuery;
  els.libraryEmpty.hidden = state.selectedTracks.length > 0;

  const q = state.searchQuery.trim().toLowerCase();
  const visible = q
    ? state.selectedTracks.filter((t) => t.title.toLowerCase().includes(q))
    : state.selectedTracks;

  els.trackList.innerHTML = '';

  if (state.selectedTracks.length > 0 && visible.length === 0) {
    const emptyLi = document.createElement('li');
    emptyLi.className = 'library-empty';
    emptyLi.innerHTML = `<p>「${escapeHtml(state.searchQuery)}」に一致するトラックがありません。</p>`;
    els.trackList.appendChild(emptyLi);
    return;
  }

  visible.forEach((track, visIdx) => {
    const fullIdx = state.selectedTracks.findIndex((t) => t.id === track.id);
    const isCurrent = player.currentTrack?.id === track.id;

    const li = document.createElement('li');
    li.className = 'track-item';
    if (isCurrent) li.classList.add('is-current');

    // Main play button area
    const playArea = document.createElement('button');
    playArea.type = 'button';
    playArea.className = 'track-play-area';

    const badge = document.createElement('span');
    badge.className = 'track-index-badge tabular';
    badge.textContent = isCurrent && !player.audio.paused ? '▶' : String(fullIdx + 1);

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

    playArea.append(badge, info);
    playArea.addEventListener('click', async () => {
      if (isCurrent) {
        await player.togglePlayPause();
      } else {
        await player.loadTrack(activePl, state.selectedTracks, track.id, {
          autoplay: true,
        });
      }
      if (!desktopMedia.matches) {
        setActiveTab('player');
      }
    });

    // Right actions (reorder arrows or delete)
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
      downBtn.disabled = visIdx === visible.length - 1;
      downBtn.style.opacity = visIdx === visible.length - 1 ? '0.3' : '1';
      downBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>`;
      downBtn.addEventListener('click', () => moveTrack(fullIdx, 1));

      actions.append(upBtn, downBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'track-action-btn is-danger';
    delBtn.setAttribute('aria-label', `${track.title} を削除`);
    delBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>`;
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`「${track.title}」を端末から削除しますか？`)) return;
      const deletingCurrent = player.currentTrack?.id === track.id;
      await db.deleteTrack(track.id);
      if (deletingCurrent) {
        player.stopAndClear();
      }
      await refreshLibrary(activePl.id);
      renderPlayerFull();
      showToast('トラックを削除しました');
    });
    actions.appendChild(delBtn);

    li.append(playArea, actions);
    els.trackList.appendChild(li);
  });
}

async function moveTrack(index, direction) {
  const targetIdx = index + direction;
  if (targetIdx < 0 || targetIdx >= state.selectedTracks.length) return;
  const copy = [...state.selectedTracks];
  const [item] = copy.splice(index, 1);
  copy.splice(targetIdx, 0, item);
  await db.reorderTracks(
    state.selectedPlaylistId,
    copy.map((t) => t.id)
  );
  await refreshLibrary(state.selectedPlaylistId);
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

  els.deckPlaylistPill.textContent = snap.playlist?.name || 'プレイリスト';
  els.deckTrackPos.textContent = `${snap.currentIndex + 1} / ${snap.tracks.length}`;
  els.nowTitle.textContent = snap.currentTrack.title;
  els.miniTitle.textContent = snap.currentTrack.title;

  renderPlayState(snap);
  renderTimeAndScrubber(snap);
  renderUtilityControls(snap);
  renderABControls(snap);
  renderStatusBadges(snap);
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

  // Speed
  const rateStr = `${Number(s.playbackRate).toFixed(s.playbackRate % 0.1 === 0 ? 1 : 2)}x`;
  els.speedVal.textContent = rateStr;
  els.dialSpeedReadout.textContent = rateStr;
  els.btnSpeed.classList.toggle('is-active', Math.abs(s.playbackRate - 1.0) > 0.01);
  els.fineSpeedVal.textContent = `${Number(s.playbackRate).toFixed(2)}x`;
  els.speedSheet.querySelectorAll('[data-rate]').forEach((btn) => {
    const val = Number(btn.dataset.rate);
    btn.classList.toggle('is-active', Math.abs(val - s.playbackRate) < 0.01);
  });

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

  // Timeline A/B visual markers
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
    e.preventDefault();
    state.isScrubbing = true;
    els.scrubberWrap.classList.add('is-dragging');
    els.scrubberWrap.setPointerCapture(e.pointerId);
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
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      player.skipBackward();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      player.skipForward();
    }
  });
}

// ============================================================================
// File & ZIP Importing (Google Drive / OneDrive / pCloud / Local)
// ============================================================================

function setImportProgress(visible, { title = '', percent = 0, detail = '' } = {}) {
  els.importProgressModal.hidden = !visible;
  if (!visible) return;
  if (title) els.importProgressTitle.textContent = title;
  els.importProgressFill.style.width = `${clamp(percent, 0, 100)}%`;
  els.importProgressDetail.textContent = detail;
}

async function handleSelectedFiles(fileList) {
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

  let totalAdded = 0;
  let lastCreatedPlaylistId = state.selectedPlaylistId;
  let firstImportedTrack = null;
  let firstImportedPlaylistId = null;

  try {
    // 1. Handle direct audio files
    if (audioFiles.length > 0) {
      audioFiles.sort((a, b) => compareNatural(a.name, b.name));

      let targetPlaylistId = state.selectedPlaylistId;
      if (!targetPlaylistId) {
        const pl = await db.createPlaylist('マイ英語音声');
        targetPlaylistId = pl.id;
      }
      const existing = await db.listTracksByPlaylist(targetPlaylistId);
      let nextOrder = existing.length;

      setImportProgress(true, {
        title: '音声を端末に保存中...',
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
          playlistId: targetPlaylistId,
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
          firstImportedPlaylistId = targetPlaylistId;
        }
      }
      lastCreatedPlaylistId = targetPlaylistId;
    }

    // 2. Handle ZIP archives (each ZIP becomes its own neatly named playlist!)
    for (const zipFile of zipFiles) {
      setImportProgress(true, {
        title: `ZIPを解析中：${zipFile.name}`,
        percent: 8,
        detail: 'ファイル一覧を読み込んでいます...',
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

      const plName = cleanPlaylistName(zipFile.name);
      const pl = await db.createPlaylist(plName);
      lastCreatedPlaylistId = pl.id;

      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const title = cleanTrackTitle(entry.fileName);

        setImportProgress(true, {
          title: `ZIP展開中：${plName}`,
          percent: Math.round(((i + 0.5) / entries.length) * 100),
          detail: `${i + 1} / ${entries.length} 曲：${title}`,
        });

        const audioBlob = await extractZipEntryBlob(zipFile, entry);
        const track = await db.addTrackWithBlob({
          playlistId: pl.id,
          title,
          fileName: entry.fileName,
          mimeType: entry.mimeType,
          blob: audioBlob,
          order: i,
        });
        totalAdded += 1;

        if (!firstImportedTrack) {
          firstImportedTrack = track;
          firstImportedPlaylistId = pl.id;
        }
      }
    }
  } catch (err) {
    console.error('Import error:', err);
    showToast(`取り込みエラー：${err?.message || 'ファイルを確認してください'}`, 4000);
  } finally {
    setImportProgress(false);
  }

  if (totalAdded > 0) {
    await refreshLibrary(lastCreatedPlaylistId);

    // If nothing was loaded yet, immediately prepare the first imported track in the player
    if (!player.currentTrack && firstImportedTrack && firstImportedPlaylistId) {
      const pl = state.playlists.find((p) => p.id === firstImportedPlaylistId);
      const tracks = await db.listTracksByPlaylist(firstImportedPlaylistId);
      if (pl && tracks.length > 0) {
        await player.loadTrack(pl, tracks, firstImportedTrack.id, { autoplay: false });
      }
    }

    renderPlayerFull();
    const skipNote = skippedUnsupported > 0 ? `（対応外${skippedUnsupported}件をスキップ）` : '';
    showToast(`${totalAdded}曲を端末に保存しました${skipNote}`, 3200);
  }
}

async function importDemoPlaylist() {
  setImportProgress(true, {
    title: 'テスト音声を生成中...',
    percent: 45,
    detail: 'オフライン用サンプル音声を作成しています',
  });

  try {
    const pl = await db.createPlaylist('テスト英語トレーニング');
    const demos = buildDemoTracks();
    let firstTrack = null;

    for (let i = 0; i < demos.length; i += 1) {
      const d = demos[i];
      const saved = await db.addTrackWithBlob({
        playlistId: pl.id,
        title: d.title,
        fileName: d.fileName,
        mimeType: d.mimeType,
        blob: d.blob,
        duration: d.duration,
        order: i,
      });
      if (!firstTrack) firstTrack = saved;
    }

    await refreshLibrary(pl.id);
    const tracks = await db.listTracksByPlaylist(pl.id);
    if (firstTrack) {
      await player.loadTrack(pl, tracks, firstTrack.id, { autoplay: false });
    }
    renderPlayerFull();
    if (!desktopMedia.matches) {
      setActiveTab('player');
    }
    showToast('テスト音声を3曲追加しました（再生して5秒戻しやA-Bを試せます）', 3200);
  } finally {
    setImportProgress(false);
  }
}

// ============================================================================
// Playlist Create / Rename / Delete
// ============================================================================

function openPlaylistModal(mode) {
  state.playlistModalMode = mode;
  if (mode === 'rename') {
    const activePl = state.playlists.find((p) => p.id === state.selectedPlaylistId);
    if (!activePl) return;
    els.playlistModalTitle.textContent = 'プレイリスト名を変更';
    els.playlistNameInput.value = activePl.name;
  } else {
    els.playlistModalTitle.textContent = '新しいプレイリスト';
    els.playlistNameInput.value = '';
  }
  openSheet(els.playlistModal);
  setTimeout(() => els.playlistNameInput.focus(), 60);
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
// Event Wiring
// ============================================================================

function bindEvents() {
  // Service worker / online status
  window.addEventListener('online', updateNetworkChip);
  window.addEventListener('offline', updateNetworkChip);

  // Desktop / Mobile layout switch
  desktopMedia.addEventListener('change', () => {
    if (desktopMedia.matches && state.activeTab === 'player') {
      setActiveTab('library');
    } else {
      updateMiniPlayerVisibility();
    }
  });

  // iOS Banner dismiss
  els.iosBannerClose.addEventListener('click', async () => {
    els.iosBanner.hidden = true;
    await db.saveSettings({ iosBannerDismissed: true });
  });

  // Bottom tab bar
  els.tabBar.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  // File picker triggers
  const triggerAudioPicker = () => {
    els.audioFileInput.value = '';
    els.audioFileInput.click();
  };
  const triggerZipPicker = () => {
    els.zipFileInput.value = '';
    els.zipFileInput.click();
  };

  els.emptyImportBtn.addEventListener('click', triggerAudioPicker);
  els.btnImportAudio.addEventListener('click', triggerAudioPicker);
  els.emptyZipBtn.addEventListener('click', triggerZipPicker);
  els.btnImportZip.addEventListener('click', triggerZipPicker);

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

  // Player transport controls
  els.btnPlayPause.addEventListener('click', () => player.togglePlayPause());
  els.btnSkipBack.addEventListener('click', () => player.skipBackward());
  els.btnSkipFwd.addEventListener('click', () => player.skipForward());
  els.btnPrevTrack.addEventListener('click', () => player.prevTrack());
  els.btnNextTrack.addEventListener('click', () => player.nextTrack());

  // Mini player
  els.miniInfoBtn.addEventListener('click', () => setActiveTab('player'));
  els.miniSkipBack.addEventListener('click', () => player.skipBackward());
  els.miniPlayPause.addEventListener('click', () => player.togglePlayPause());

  // Utility strip
  els.btnSpeed.addEventListener('click', () => openSheet(els.speedSheet));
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

  els.btnRepeat.addEventListener('click', async () => {
    const mode = await player.cycleRepeatMode();
    const names = {
      sequential: '連続再生（末尾で停止）',
      all: '全曲リピート',
      one: '1曲リピート',
    };
    showToast(`リピート：${names[mode]}`);
  });

  els.btnLockMode.addEventListener('click', async () => {
    const next = player.settings.lockScreenMode === 'skip' ? 'track' : 'skip';
    await player.setLockScreenMode(next);
    const skip = player.settings.skipSeconds || 5;
    showToast(
      next === 'skip'
        ? `ロック画面ボタン：${skip}秒戻し / 進み`
        : 'ロック画面ボタン：前の曲 / 次の曲'
    );
  });

  // Speed sheet controls
  els.speedSheet.querySelectorAll('[data-rate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await player.setPlaybackRate(Number(btn.dataset.rate));
      closeAllSheets();
    });
  });
  els.speedDecBtn.addEventListener('click', () => {
    player.setPlaybackRate((player.settings.playbackRate || 1.0) - 0.05);
  });
  els.speedIncBtn.addEventListener('click', () => {
    player.setPlaybackRate((player.settings.playbackRate || 1.0) + 0.05);
  });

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

  // Library toolbar
  els.btnSortNatural.addEventListener('click', async () => {
    if (!state.selectedPlaylistId) return;
    await db.sortPlaylistTracksByName(state.selectedPlaylistId);
    await refreshLibrary(state.selectedPlaylistId);
    showToast('ファイル名順（自然順）に並べ替えました');
  });

  els.btnToggleReorder.addEventListener('click', () => {
    state.reorderMode = !state.reorderMode;
    els.btnToggleReorder.classList.toggle('is-active', state.reorderMode);
    els.btnToggleReorder.setAttribute('aria-pressed', String(state.reorderMode));
    renderTrackList();
  });

  els.btnPlaylistMenu.addEventListener('click', () => {
    if (!state.selectedPlaylistId) return;
    openSheet(els.playlistMenuSheet);
  });

  els.menuRenamePlaylist.addEventListener('click', () => {
    closeAllSheets();
    openPlaylistModal('rename');
  });

  els.menuSortPlaylist.addEventListener('click', async () => {
    closeAllSheets();
    if (!state.selectedPlaylistId) return;
    await db.sortPlaylistTracksByName(state.selectedPlaylistId);
    await refreshLibrary(state.selectedPlaylistId);
    showToast('ファイル名順（自然順）に並べ替えました');
  });

  els.menuDeletePlaylist.addEventListener('click', async () => {
    closeAllSheets();
    const activePl = state.playlists.find((p) => p.id === state.selectedPlaylistId);
    if (!activePl) return;
    if (!window.confirm(`プレイリスト「${activePl.name}」と中の音声データをすべて削除しますか？`)) {
      return;
    }
    const deletingPlaying = player.playlist?.id === activePl.id;
    await db.deletePlaylist(activePl.id);
    if (deletingPlaying) {
      player.stopAndClear();
    }
    await refreshLibrary(null);
    renderPlayerFull();
    showToast(`「${activePl.name}」を削除しました`);
  });

  els.playlistForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = els.playlistNameInput.value.trim();
    if (!name) return;
    if (state.playlistModalMode === 'rename' && state.selectedPlaylistId) {
      await db.renamePlaylist(state.selectedPlaylistId, name);
      closeAllSheets();
      await refreshLibrary(state.selectedPlaylistId);
      renderPlayerFull();
      showToast('プレイリスト名を変更しました');
    } else {
      const pl = await db.createPlaylist(name);
      closeAllSheets();
      await refreshLibrary(pl.id);
      showToast(`「${pl.name}」を作成しました`);
    }
  });

  // Search filter
  els.trackSearchInput.addEventListener('input', () => {
    state.searchQuery = els.trackSearchInput.value;
    els.trackSearchClear.hidden = !state.searchQuery;
    renderTrackList();
  });
  els.trackSearchClear.addEventListener('click', () => {
    state.searchQuery = '';
    els.trackSearchInput.value = '';
    els.trackSearchClear.hidden = true;
    renderTrackList();
  });

  // Settings segmented controls
  document.querySelectorAll('[data-skip]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const secs = Number(btn.dataset.skip);
      await player.setSkipSeconds(secs);
      showToast(`スキップ秒数を ${secs}秒 に変更しました`);
    });
  });

  document.querySelectorAll('[data-lockmode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.lockmode;
      await player.setLockScreenMode(mode);
      showToast(
        mode === 'skip'
          ? 'ロック画面を「秒スキップ」に設定しました'
          : 'ロック画面を「曲送り / 曲戻し」に設定しました'
      );
    });
  });

  document.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const theme = btn.dataset.themeOpt;
      await db.saveSettings({ theme });
      applyTheme(theme);
    });
  });

  els.btnClearAllData.addEventListener('click', async () => {
    if (!window.confirm('端末内に保存されたすべてのプレイリストと音声データを削除します。よろしいですか？')) {
      return;
    }
    player.stopAndClear();
    await db.clearAllData();
    const freshSettings = await db.getSettings();
    player.applySettings(freshSettings);
    applyTheme(freshSettings.theme);
    await refreshLibrary(null);
    renderPlayerFull();
    showToast('すべての保存データを削除しました');
  });

  // Sheet close buttons & backdrop clicks
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', closeAllSheets);
  });
  [
    els.speedSheet,
    els.sleepSheet,
    els.playlistModal,
    els.playlistMenuSheet,
    els.cloudGuideSheet,
  ].forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeAllSheets();
    });
  });

  // Player controller events
  player.addEventListener('trackchange', () => {
    renderPlayerFull();
    renderTrackList();
  });
  player.addEventListener('state', (e) => {
    renderPlayState(e.detail);
    renderTrackList();
    updateMiniPlayerVisibility();
  });
  player.addEventListener('time', (e) => {
    renderTimeAndScrubber(e.detail);
  });
  player.addEventListener('trackmeta', () => {
    renderTrackList();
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

  // Keyboard shortcuts (iPad external keyboard / desktop)
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!els.importProgressModal.hidden) return;

    if (e.key === 'Escape') {
      closeAllSheets();
      return;
    }
    if (!player.currentTrack) return;

    if (e.code === 'Space') {
      e.preventDefault();
      player.togglePlayPause();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (e.shiftKey) player.prevTrack();
      else player.skipBackward();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (e.shiftKey) player.nextTrack();
      else player.skipForward();
    }
  });

  bindScrubber();
}

// ============================================================================
// Service Worker Registration & Startup
// ============================================================================

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('./sw.js', { scope: './' });
  } catch (err) {
    console.warn('ServiceWorker registration failed:', err);
  }
}

async function init() {
  updateNetworkChip();
  bindEvents();

  // Register SW and ask browser for persistent storage protection
  registerServiceWorker();
  db.requestPersistentStorage().catch(() => {});

  const settings = await db.getSettings();
  player.applySettings(settings);
  applyTheme(settings.theme);

  if (isIosNonStandalone() && !settings.iosBannerDismissed) {
    els.iosBanner.hidden = false;
  }

  // Restore playlists and last playback position
  const last = await db.getLastPlayback();
  await refreshLibrary(last?.playlistId || null);

  if (last?.playlistId && last?.trackId) {
    const pl = state.playlists.find((p) => p.id === last.playlistId);
    if (pl) {
      const tracks = await db.listTracksByPlaylist(pl.id);
      if (tracks.some((t) => t.id === last.trackId)) {
        await player.loadTrack(pl, tracks, last.trackId, {
          autoplay: false,
          startAt: last.position ?? null,
        });
      }
    }
  } else if (state.playlists.length > 0 && state.selectedTracks.length > 0) {
    const pl = state.playlists.find((p) => p.id === state.selectedPlaylistId);
    if (pl) {
      await player.loadTrack(pl, state.selectedTracks, state.selectedTracks[0].id, {
        autoplay: false,
      });
    }
  }

  renderPlayerFull();
  setActiveTab(desktopMedia.matches ? 'library' : 'player');
}

init().catch((err) => {
  console.error('Initialization failed:', err);
  showToast('アプリの初期化中にエラーが発生しました', 4000);
});
