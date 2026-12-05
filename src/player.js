/**
 * EchoPocket Audio Player Controller
 *
 * Manages:
 * - Single reusable HTML5 <audio> element (keeps iOS background session alive)
 * - Service Worker 206 Range streaming URL + automatic Blob URL fallback
 * - 5-second (configurable) skip & prev/next track controls
 * - Playback speed (with pitch preservation & iOS reload persistence)
 * - Auto-resume per track + global last-played state
 * - A-B Repeat with high-precision rAF loop and ±0.5s fine-tuning
 * - Sleep timer (timed countdown with fade-out + end-of-track mode)
 * - iOS Lock Screen Media Session API with toggleable button mode ('skip' vs 'track')
 */

import * as db from './db.js';
import { clamp, compareNatural, getFileExtension } from './utils.js';

export class AudioPlayerController extends EventTarget {
  constructor() {
    super();

    this.audio = document.createElement('audio');
    this.audio.preload = 'metadata';
    this.audio.setAttribute('playsinline', '');
    this.audio.preservesPitch = true;
    if ('webkitPreservesPitch' in this.audio) {
      this.audio.webkitPreservesPitch = true;
    }

    this.settings = { ...db.DEFAULT_SETTINGS };
    this._settingVersions = Object.create(null);
    this._pendingSettingCounts = Object.create(null);
    this._applyEpoch = 0;
    this._settingsSaveChain = Promise.resolve();
    this.playlist = null;
    this.tracks = [];
    this.currentIndex = -1;
    this.currentTrack = null;

    this.objectUrl = null;
    this.usedSwUrl = false;
    this.fallbackTried = false;
    this.pendingSeekTime = null;
    this._pendingSeekAttempts = 0;
    this.lastPersistTs = 0;
    this._loadToken = 0;
    this._sourceTrackId = null;
    this._wantAutoplay = false;
    this._swappingSource = false;

    // A-B Repeat state
    this.ab = { a: null, b: null, active: false };
    this._abRafId = null;

    // Sleep Timer state
    this.sleep = {
      mode: 'off', // 'off' | 'timed' | 'end-of-track'
      endTime: null,
      remainingMs: 0,
      minutes: 0,
    };
    this._sleepIntervalId = null;

    this._bindAudioEvents();
    this._bindLifecycleEvents();
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _applyPendingSeek() {
    if (
      this.pendingSeekTime === null ||
      !this.currentTrack ||
      this._sourceTrackId !== this.currentTrack.id
    ) {
      return false;
    }
    const a = this.audio;
    const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : this.getDuration();
    const target =
      dur > 0
        ? clamp(this.pendingSeekTime, 0, Math.max(0, dur - 0.25))
        : Math.max(0, this.pendingSeekTime);
    this.pendingSeekTime = target;
    try {
      a.currentTime = target;
      if (target <= 1.5 || Math.abs(a.currentTime - target) <= 1.5) {
        this.pendingSeekTime = null;
        this._pendingSeekAttempts = 0;
        return true;
      }
    } catch {
      // Keep pendingSeekTime so we can retry once media becomes seekable
    }
    return false;
  }

  _bindAudioEvents() {
    const a = this.audio;

    a.addEventListener('loadedmetadata', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      const dur = Number.isFinite(a.duration) ? a.duration : 0;

      // Apply pending resume position cleanly after metadata loads (critical for iOS Safari)
      this._applyPendingSeek();

      this._applyPlaybackRateToElement();

      // Persist newly discovered duration back to IndexedDB
      if (this.currentTrack && dur > 0 && Math.abs((this.currentTrack.duration || 0) - dur) > 0.5) {
        this.currentTrack = { ...this.currentTrack, duration: dur };
        if (this.currentIndex >= 0 && this.tracks[this.currentIndex]?.id === this.currentTrack.id) {
          this.tracks[this.currentIndex] = this.currentTrack;
        }
        db.updateTrackMeta(this.currentTrack.id, { duration: dur }).catch(() => {});
        this._emit('trackmeta', { track: this.currentTrack });
      }

      this._updateMediaSessionPosition();
      this._emit('time', this.getSnapshot());
    });

    a.addEventListener('durationchange', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      this._updateMediaSessionPosition();
      this._emit('time', this.getSnapshot());
    });

    a.addEventListener('playing', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      if (this.pendingSeekTime !== null && this._pendingSeekAttempts < 3) {
        this._pendingSeekAttempts += 1;
        this._applyPendingSeek();
      }
    });

    a.addEventListener('timeupdate', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      if (this._checkTimedSleepExpiry()) return;
      if (!a.paused && this.pendingSeekTime !== null) {
        const target = this.pendingSeekTime;
        if (target <= 1.5 || Math.abs(a.currentTime - target) <= 1.5) {
          this.pendingSeekTime = null;
          this._pendingSeekAttempts = 0;
        } else if (this._pendingSeekAttempts < 3) {
          this._pendingSeekAttempts += 1;
          this._applyPendingSeek();
        } else {
          // Stop retrying on streams that refuse seeking so time display recovers
          this.pendingSeekTime = null;
          this._pendingSeekAttempts = 0;
        }
      }
      this._checkABLoop();
      this._emit('time', this.getSnapshot());

      const now = Date.now();
      if (now - this.lastPersistTs >= 2000) {
        this.lastPersistTs = now;
        this.persistCurrentPosition();
      }
    });

    a.addEventListener('play', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      this._wantAutoplay = false;
      this._applyPlaybackRateToElement();
      this._startABWatcher();
      this._updateMediaSessionPlaybackState('playing');
      this._updateMediaSessionPosition();
      const trackId = this.currentTrack.id;
      db.recordPlayHistory(trackId)
        .then(() => {
          if (this.currentTrack?.id === trackId) {
            this._emit('historychange', { trackId });
          }
        })
        .catch(() => {});
      this._emit('state', this.getSnapshot());
    });

    a.addEventListener('pause', () => {
      this._stopABWatcher();
      if (!this._swappingSource && a.readyState >= 1) {
        this._wantAutoplay = false;
      }
      if (!this.currentTrack) {
        this._updateMediaSessionPlaybackState('none');
        return;
      }
      if (this._sourceTrackId !== this.currentTrack.id) {
        return;
      }
      this.persistCurrentPosition();
      this._updateMediaSessionPlaybackState('paused');
      this._updateMediaSessionPosition();
      this._emit('state', this.getSnapshot());
    });

    a.addEventListener('seeked', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      if (
        this.pendingSeekTime !== null &&
        Math.abs(a.currentTime - this.pendingSeekTime) <= 1.5
      ) {
        this.pendingSeekTime = null;
        this._pendingSeekAttempts = 0;
      }
      this.persistCurrentPosition();
      this._updateMediaSessionPosition();
      this._emit('time', this.getSnapshot());
    });

    a.addEventListener('ended', () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) return;
      this._stopABWatcher();
      this._handleTrackEnded();
    });

    a.addEventListener('error', async () => {
      if (!this.currentTrack || this._sourceTrackId !== this.currentTrack.id) {
        return;
      }
      const token = this._loadToken;
      // If SW streaming failed for any reason, transparently retry once with direct Blob URL
      if (this.usedSwUrl && !this.fallbackTried) {
        this.fallbackTried = true;
        const wasPlaying = !a.paused || this._wantAutoplay;
        const resumePos = this.getCurrentTime();
        try {
          await this._loadAudioSource(this.currentTrack, {
            forceBlobFallback: true,
            seekTime: resumePos,
            autoplay: wasPlaying,
            loadToken: token,
          });
        } catch {
          if (token === this._loadToken) {
            this._emit('error', {
              message: 'この音声ファイルを再生できませんでした。形式が非対応かファイルが破損している可能性があります。',
            });
          }
        }
        return;
      }
      this._emit('error', {
        message: 'この音声ファイルを再生できませんでした。形式が非対応かファイルが破損している可能性があります。',
      });
    });
  }

  _bindLifecycleEvents() {
    const saveNow = () => {
      this.persistCurrentPosition();
    };
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        saveNow();
      }
    });
  }

  // --- Settings ---

  applySettings(settings) {
    this._applyEpoch += 1;
    this.settings = { ...db.DEFAULT_SETTINGS, ...settings };
    for (const key of Object.keys(this.settings)) {
      this._settingVersions[key] = (this._settingVersions[key] || 0) + 1;
    }
    this._applyPlaybackRateToElement();
    this._registerMediaSessionHandlers();
    this._updateMediaSessionPosition();
    this._emit('settings', { settings: this.settings });
  }

  async flushPendingSettings() {
    try {
      await this._settingsSaveChain;
    } catch {
      // ignore
    }
  }

  _applyPlaybackRateToElement() {
    const rate = clamp(Number(this.settings.playbackRate) || 1.0, 0.5, 2.0);
    this.audio.defaultPlaybackRate = rate;
    this.audio.playbackRate = rate;
  }

  async _commitSettingPatch(patch, afterApply) {
    const epoch = this._applyEpoch;
    const keys = Object.keys(patch);
    const tokens = Object.create(null);
    const prev = Object.create(null);

    for (const key of keys) {
      prev[key] = this.settings[key];
      const nextVer = (this._settingVersions[key] || 0) + 1;
      this._settingVersions[key] = nextVer;
      this._pendingSettingCounts[key] = (this._pendingSettingCounts[key] || 0) + 1;
      tokens[key] = nextVer;
    }

    this.settings = { ...this.settings, ...patch };
    afterApply?.();
    this._emit('settings', { settings: this.settings });

    try {
      const savePromise = this._settingsSaveChain
        .catch(() => {})
        .then(() => {
          if (epoch !== this._applyEpoch) return null;
          const activePatch = {};
          for (const key of keys) {
            if (this._settingVersions[key] === tokens[key]) {
              activePatch[key] = patch[key];
            }
          }
          if (Object.keys(activePatch).length === 0) return null;
          return db.saveSettings(activePatch);
        });
      this._settingsSaveChain = savePromise.catch(() => {});

      const saved = await savePromise;
      if (!saved || epoch !== this._applyEpoch) return;
      const merged = { ...saved };
      for (const key of Object.keys(this._settingVersions)) {
        if (tokens[key] !== undefined) {
          if (this._settingVersions[key] !== tokens[key]) {
            merged[key] = this.settings[key];
          }
        } else if ((this._pendingSettingCounts[key] || 0) > 0) {
          merged[key] = this.settings[key];
        }
      }
      this.settings = merged;
    } catch (err) {
      if (epoch === this._applyEpoch) {
        let reverted = false;
        const rolledBack = { ...this.settings };
        for (const key of keys) {
          if (this._settingVersions[key] === tokens[key]) {
            rolledBack[key] = prev[key];
            reverted = true;
          }
        }
        if (reverted) {
          this.settings = rolledBack;
          afterApply?.();
          this._emit('settings', { settings: this.settings });
        }
      }
      throw err;
    } finally {
      for (const key of keys) {
        this._pendingSettingCounts[key] = Math.max(0, (this._pendingSettingCounts[key] || 1) - 1);
      }
    }
  }

  async setPlaybackRate(rate) {
    const rounded = Math.round(clamp(Number(rate) || 1.0, 0.5, 2.0) * 100) / 100;
    await this._commitSettingPatch({ playbackRate: rounded }, () => {
      this._applyPlaybackRateToElement();
      this._updateMediaSessionPosition();
    });
    return rounded;
  }

  async setSkipSeconds(seconds) {
    const valid = clamp(Math.round(Number(seconds) || 5), 1, 60);
    await this._commitSettingPatch({ skipSeconds: valid }, () => {
      this._registerMediaSessionHandlers();
    });
    return valid;
  }

  async setLockScreenMode(mode) {
    const valid = mode === 'track' ? 'track' : 'skip';
    await this._commitSettingPatch({ lockScreenMode: valid }, () => {
      this._registerMediaSessionHandlers();
    });
    return valid;
  }

  async cycleRepeatMode() {
    const order = ['sequential', 'all', 'one'];
    const idx = order.indexOf(this.settings.repeatMode);
    const next = order[(idx + 1) % order.length];
    await this._commitSettingPatch({ repeatMode: next });
    return next;
  }

  // --- Queue & Track Loading ---

  /**
   * Sync updated playlist/tracks list (e.g. after reorder, rename, or deletion)
   * without interrupting active playback when the current track still exists.
   */
  syncPlaylistTracks(playlist, tracks) {
    if (!this.playlist || !playlist || this.playlist.id !== playlist.id) return;
    this.playlist = playlist;
    this.tracks = tracks;

    if (this.currentTrack) {
      const idx = tracks.findIndex((t) => t.id === this.currentTrack.id);
      if (idx >= 0) {
        this.currentIndex = idx;
        this.currentTrack = {
          ...tracks[idx],
          duration: this.currentTrack.duration || tracks[idx].duration,
        };
      } else {
        this.stopAndClear();
      }
    }
    this._updateMediaSessionMetadata();
    this._emit('state', this.getSnapshot());
  }

  /**
   * Synchronize active playback queue (regular folder, nested:<id>, or __favorites__)
   * against the latest library snapshot after any move, rename, reorder, or deletion
   * without interrupting active playback when the current track still exists.
   */
  syncFromLibrary({ allFolders = [], allTracks = [], favorites = [] } = {}) {
    if (!this.playlist || !this.currentTrack) return;

    const freshCurrent = allTracks.find((t) => t.id === this.currentTrack.id);
    if (!freshCurrent) {
      this.stopAndClear();
      return;
    }

    const sortTracks = (list) =>
      [...list].sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        return compareNatural(a.title, b.title);
      });

    const getDisplayPath = (folderId) => {
      if (!folderId || folderId === db.ROOT_FOLDER_ID) return 'ライブラリ';
      const crumbs = db.buildFolderBreadcrumbs(allFolders, folderId);
      if (crumbs.length === 0) return 'ライブラリ';
      return crumbs.map((c) => c.name).join(' / ');
    };

    const makeFolderPlaylist = (folderId) => {
      const key = !folderId || folderId === db.ROOT_FOLDER_ID ? db.ROOT_FOLDER_ID : folderId;
      if (key === db.ROOT_FOLDER_ID) {
        return { id: db.ROOT_FOLDER_ID, name: 'ライブラリ' };
      }
      const found = allFolders.find((f) => f.id === key);
      return found
        ? { ...found, name: getDisplayPath(found.id) }
        : { id: key, name: 'ライブラリ' };
    };

    const preserveCurrentMeta = (track) => ({
      ...track,
      duration: this.currentTrack.duration || track.duration,
      position: this.currentTrack.position ?? track.position,
    });

    let nextPlaylist = this.playlist;
    let nextTracks = [];

    if (this.playlist.id === '__favorites__') {
      nextPlaylist = { id: '__favorites__', name: 'お気に入り' };
      nextTracks = [...favorites];
      if (!nextTracks.some((t) => t.id === freshCurrent.id)) {
        const insertAt = clamp(this.currentIndex, 0, nextTracks.length);
        nextTracks.splice(insertAt, 0, freshCurrent);
      }
    } else if (String(this.playlist.id).startsWith('nested:')) {
      const baseId = String(this.playlist.id).slice('nested:'.length) || db.ROOT_FOLDER_ID;
      const baseExists =
        baseId === db.ROOT_FOLDER_ID || allFolders.some((f) => f.id === baseId);

      if (baseExists) {
        const byFolder = new Map();
        for (const t of allTracks) {
          const k = t.playlistId || db.ROOT_FOLDER_ID;
          const list = byFolder.get(k) || [];
          list.push(t);
          byFolder.set(k, list);
        }
        const ordered = [];
        const visited = new Set();
        const visit = (fid) => {
          if (visited.has(fid)) return;
          visited.add(fid);
          ordered.push(...sortTracks(byFolder.get(fid) || []));
          const parentMatch = fid === db.ROOT_FOLDER_ID ? null : fid;
          const children = allFolders
            .filter((f) => (f.parentId ?? null) === parentMatch)
            .sort((a, b) => compareNatural(a.name, b.name));
          for (const child of children) {
            visit(child.id);
          }
        };
        visit(baseId);

        if (ordered.some((t) => t.id === freshCurrent.id)) {
          nextPlaylist = {
            id: `nested:${baseId}`,
            name: `${getDisplayPath(baseId)}（配下すべて）`,
          };
          nextTracks = ordered;
        } else {
          const destKey = freshCurrent.playlistId || db.ROOT_FOLDER_ID;
          nextPlaylist = makeFolderPlaylist(destKey);
          nextTracks = sortTracks(
            allTracks.filter((t) => (t.playlistId || db.ROOT_FOLDER_ID) === destKey)
          );
        }
      } else {
        const destKey = freshCurrent.playlistId || db.ROOT_FOLDER_ID;
        nextPlaylist = makeFolderPlaylist(destKey);
        nextTracks = sortTracks(
          allTracks.filter((t) => (t.playlistId || db.ROOT_FOLDER_ID) === destKey)
        );
      }
    } else {
      const destKey = freshCurrent.playlistId || db.ROOT_FOLDER_ID;
      nextPlaylist = makeFolderPlaylist(destKey);
      nextTracks = sortTracks(
        allTracks.filter((t) => (t.playlistId || db.ROOT_FOLDER_ID) === destKey)
      );
    }

    const nextIdx = nextTracks.findIndex((t) => t.id === freshCurrent.id);
    if (nextIdx === -1) {
      this.stopAndClear();
      return;
    }

    this.playlist = nextPlaylist;
    this.tracks = nextTracks;
    this.currentIndex = nextIdx;
    this.currentTrack = preserveCurrentMeta(nextTracks[nextIdx]);
    this.tracks[nextIdx] = this.currentTrack;

    this._updateMediaSessionMetadata();
    this._emit('state', this.getSnapshot());
  }

  stopAndClear() {
    this._loadToken += 1;
    this._sourceTrackId = null;
    this._wantAutoplay = false;
    this.pendingSeekTime = null;
    this._pendingSeekAttempts = 0;
    this.usedSwUrl = false;
    this.fallbackTried = false;
    this.playlist = null;
    this.tracks = [];
    this.currentIndex = -1;
    this.currentTrack = null;
    this.clearAB();
    this.cancelSleepTimer();
    this._swappingSource = true;
    try {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
      this._revokeObjectUrl();
    } finally {
      this._swappingSource = false;
    }
    this._updateMediaSessionMetadata();
    this._updateMediaSessionPlaybackState('none');
    this._emit('state', this.getSnapshot());
  }

  async loadTrack(playlist, tracks, trackId, { autoplay = false, startAt = null } = {}) {
    if (!playlist || !tracks || tracks.length === 0) return false;
    const idx = tracks.findIndex((t) => t.id === trackId);
    if (idx === -1) return false;

    const token = ++this._loadToken;

    // Snapshot previous track position synchronously only if its audio was actually loaded
    let prevPersistPromise = null;
    if (
      this.currentTrack &&
      this.currentTrack.id !== trackId &&
      this._sourceTrackId === this.currentTrack.id
    ) {
      const prevTrack = this.currentTrack;
      const prevPos = this.getCurrentTime();
      const prevDur = this.getDuration();
      const storedPos = prevDur > 5 && prevDur - prevPos < 1.5 ? 0 : prevPos;
      if (this.currentIndex >= 0 && this.tracks[this.currentIndex]?.id === prevTrack.id) {
        this.tracks[this.currentIndex] = { ...prevTrack, position: storedPos };
      }
      prevPersistPromise = db
        .updateTrackMeta(prevTrack.id, { position: storedPos })
        .catch(() => {});
    }

    const nextTrack = tracks[idx];
    const seekTime =
      startAt !== null && Number.isFinite(startAt)
        ? Math.max(0, startAt)
        : Math.max(0, nextTrack.position || 0);

    this.playlist = playlist;
    this.tracks = tracks;
    this.currentIndex = idx;
    this.currentTrack = nextTrack;
    this.pendingSeekTime = seekTime;
    this._pendingSeekAttempts = 0;
    this.clearAB();

    if (prevPersistPromise) {
      await prevPersistPromise;
      if (token !== this._loadToken) return false;
    }

    const loaded = await this._loadAudioSource(nextTrack, {
      forceBlobFallback: false,
      seekTime,
      autoplay,
      loadToken: token,
    });
    if (!loaded || token !== this._loadToken) return false;

    await db.saveLastPlayback({
      playlistId: playlist.id,
      trackId: nextTrack.id,
      position: seekTime,
    });
    if (token !== this._loadToken) return false;

    this._updateMediaSessionMetadata();
    this._registerMediaSessionHandlers();
    this._emit('trackchange', this.getSnapshot());
    return true;
  }

  async _loadAudioSource(
    track,
    { forceBlobFallback = false, seekTime = 0, autoplay = false, loadToken = this._loadToken }
  ) {
    if (loadToken !== this._loadToken) return false;
    this.pendingSeekTime = seekTime;
    this._pendingSeekAttempts = 0;
    this.fallbackTried = forceBlobFallback;
    this._wantAutoplay = Boolean(autoplay);

    const canUseSw =
      !forceBlobFallback &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      Boolean(navigator.serviceWorker.controller);

    if (canUseSw) {
      this.usedSwUrl = true;
      const ext = getFileExtension(track.fileName) || '.mp3';
      const url = new URL(`./__offline_audio__/${encodeURIComponent(track.id)}${ext}`, window.location.href).href;
      const oldObjectUrl = this.objectUrl;
      this.objectUrl = null;
      this._sourceTrackId = track.id;
      this._swappingSource = true;
      try {
        this.audio.src = url;
        this.audio.load();
      } finally {
        this._swappingSource = false;
      }
      if (oldObjectUrl) {
        URL.revokeObjectURL(oldObjectUrl);
      }
    } else {
      this.usedSwUrl = false;
      const rec = await db.getAudioBlobRecord(track.id);
      if (loadToken !== this._loadToken) return false;
      if (!rec || !rec.blob) {
        this._swappingSource = true;
        this._sourceTrackId = null;
        this._wantAutoplay = false;
        this.pendingSeekTime = null;
        this._pendingSeekAttempts = 0;
        try {
          this.audio.pause();
          this.audio.removeAttribute('src');
          this.audio.load();
          this._revokeObjectUrl();
        } finally {
          this._swappingSource = false;
        }
        this._updateMediaSessionPlaybackState('paused');
        this._emit('state', this.getSnapshot());
        this._emit('error', { message: '音声データが見つかりませんでした。' });
        return false;
      }
      const typedBlob = rec.blob.type
        ? rec.blob
        : rec.blob.slice(0, rec.blob.size, rec.mimeType || track.mimeType || 'audio/mpeg');
      const nextUrl = URL.createObjectURL(typedBlob);
      if (loadToken !== this._loadToken) {
        URL.revokeObjectURL(nextUrl);
        return false;
      }
      const oldObjectUrl = this.objectUrl;
      this.objectUrl = nextUrl;
      this._sourceTrackId = track.id;
      this._swappingSource = true;
      try {
        this.audio.src = nextUrl;
        this.audio.load();
      } finally {
        this._swappingSource = false;
      }
      if (oldObjectUrl && oldObjectUrl !== nextUrl) {
        URL.revokeObjectURL(oldObjectUrl);
      }
    }

    this._applyPlaybackRateToElement();

    if (autoplay) {
      if (this.audio.readyState >= 1) {
        this._applyPendingSeek();
      }
      try {
        await this.audio.play();
      } catch (err) {
        if (loadToken !== this._loadToken) return false;
        // Autoplay may be blocked by browser policy until user gesture
        if (err?.name !== 'AbortError') {
          this._emit('state', this.getSnapshot());
        }
      }
    }
    return loadToken === this._loadToken;
  }

  _revokeObjectUrl() {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  // --- Playback Controls ---

  async play() {
    if (!this.currentTrack) return;
    if (this.audio.readyState >= 1) {
      this._applyPendingSeek();
    }
    this._applyPlaybackRateToElement();
    try {
      await this.audio.play();
    } catch (err) {
      if (err?.name !== 'AbortError') {
        this._emit('error', { message: '再生を開始できませんでした。もう一度タップしてください。' });
      }
    }
  }

  pause() {
    this._wantAutoplay = false;
    this.audio.pause();
  }

  async togglePlayPause() {
    if (!this.currentTrack) return;
    if (this.audio.paused) {
      await this.play();
    } else {
      this.pause();
    }
  }

  seekTo(seconds) {
    if (!this.currentTrack) return;
    const dur = this.getDuration();
    const target = dur > 0 ? clamp(seconds, 0, dur) : Math.max(0, seconds);
    this._pendingSeekAttempts = 0;
    if (this.audio.readyState >= 1 && this._sourceTrackId === this.currentTrack.id) {
      try {
        this.audio.currentTime = target;
        if (target <= 1.5 || Math.abs(this.audio.currentTime - target) <= 1.5) {
          this.pendingSeekTime = null;
        } else {
          this.pendingSeekTime = target;
        }
      } catch {
        this.pendingSeekTime = target;
      }
    } else {
      this.pendingSeekTime = target;
    }
    this._updateMediaSessionPosition();
    this._emit('time', this.getSnapshot());
  }

  skip(deltaSeconds) {
    if (!this.currentTrack) return;
    const base = this.getCurrentTime();
    this.seekTo(base + deltaSeconds);
  }

  skipBackward() {
    this.skip(-(this.settings.skipSeconds || 5));
  }

  skipForward() {
    this.skip(this.settings.skipSeconds || 5);
  }

  async prevTrack({ forcePrevious = false } = {}) {
    if (!this.currentTrack || this.tracks.length === 0) return;
    const wasPlaying = !this.audio.paused || this._wantAutoplay;

    // Standard iOS audio UX: if > 3s into track, first tap restarts current track
    if (!forcePrevious && this.getCurrentTime() > 3) {
      this.seekTo(0);
      if (wasPlaying) await this.play();
      return;
    }

    let prevIdx = this.currentIndex - 1;
    if (prevIdx < 0) {
      if (this.settings.repeatMode === 'all' && this.tracks.length > 1) {
        prevIdx = this.tracks.length - 1;
      } else {
        this.seekTo(0);
        if (wasPlaying) await this.play();
        return;
      }
    }

    const target = this.tracks[prevIdx];
    await this.loadTrack(this.playlist, this.tracks, target.id, {
      autoplay: wasPlaying,
      startAt: 0,
    });
  }

  async nextTrack({ autoAdvance = false } = {}) {
    if (!this.currentTrack || this.tracks.length === 0) return false;
    const wasPlaying = autoAdvance || !this.audio.paused || this._wantAutoplay;

    let nextIdx = this.currentIndex + 1;
    if (nextIdx >= this.tracks.length) {
      if (this.settings.repeatMode === 'all') {
        nextIdx = 0;
      } else {
        if (!autoAdvance) {
          this._emit('notice', { message: '最後のトラックです' });
        }
        return false;
      }
    }

    const target = this.tracks[nextIdx];
    await this.loadTrack(this.playlist, this.tracks, target.id, {
      autoplay: wasPlaying,
      startAt: 0,
    });
    return true;
  }

  async _handleTrackEnded() {
    const token = this._loadToken;

    if (this._checkTimedSleepExpiry()) {
      return;
    }

    // Sleep timer: "End of current track"
    if (this.sleep.mode === 'end-of-track') {
      if (this.currentTrack) {
        const finishedTrack = this.currentTrack;
        this.currentTrack = { ...finishedTrack, position: 0 };
        if (this.currentIndex >= 0 && this.tracks[this.currentIndex]?.id === finishedTrack.id) {
          this.tracks[this.currentIndex] = this.currentTrack;
        }
        await db.updateTrackMeta(finishedTrack.id, { position: 0 }).catch(() => {});
        await db
          .saveLastPlayback({
            playlistId: this.playlist?.id,
            trackId: finishedTrack.id,
            position: 0,
          })
          .catch(() => {});
        if (token !== this._loadToken || !this.currentTrack) return;
      }
      this.cancelSleepTimer();
      this._updateMediaSessionPlaybackState('paused');
      this._emit('notice', { message: 'スリープタイマーにより再生を停止しました' });
      this._emit('state', this.getSnapshot());
      return;
    }

    // Active A-B Repeat: loop back to A point even if B is at/near track end or rAF was paused in background
    if (
      this.ab.active &&
      this.ab.a !== null &&
      this.ab.b !== null &&
      this.ab.b > this.ab.a &&
      this.currentTrack
    ) {
      this.seekTo(this.ab.a);
      await this.play();
      return;
    }

    // Reset finished track's resume position to 0
    if (this.currentTrack) {
      const finishedTrack = this.currentTrack;
      this.currentTrack = { ...finishedTrack, position: 0 };
      if (this.currentIndex >= 0 && this.tracks[this.currentIndex]?.id === finishedTrack.id) {
        this.tracks[this.currentIndex] = this.currentTrack;
      }
      await db.updateTrackMeta(finishedTrack.id, { position: 0 }).catch(() => {});
      if (token !== this._loadToken || !this.currentTrack) return;
    }

    // Repeat One
    if (this.settings.repeatMode === 'one') {
      this.seekTo(0);
      await this.play();
      return;
    }

    // Advance to next track if available
    const advanced = await this.nextTrack({ autoAdvance: true });
    if (token !== this._loadToken) return;
    if (!advanced) {
      await db.saveLastPlayback({
        playlistId: this.playlist?.id,
        trackId: this.currentTrack?.id,
        position: 0,
      }).catch(() => {});
      if (token !== this._loadToken) return;
      this._updateMediaSessionPlaybackState('paused');
      this._emit('state', this.getSnapshot());
    }
  }

  // --- Auto-Resume Persistence ---

  async persistCurrentPosition() {
    if (!this.currentTrack || !this.playlist || this._sourceTrackId !== this.currentTrack.id) return;
    const trackId = this.currentTrack.id;
    const playlistId = this.playlist.id;
    const pos = this.getCurrentTime();
    const dur = this.getDuration();
    // If within 1.5s of the very end, store 0 so resuming doesn't instantly end
    const storedPos = dur > 5 && dur - pos < 1.5 ? 0 : pos;

    this.currentTrack = { ...this.currentTrack, position: storedPos };
    if (this.currentIndex >= 0 && this.tracks[this.currentIndex]?.id === trackId) {
      this.tracks[this.currentIndex] = this.currentTrack;
    }

    await Promise.all([
      db.updateTrackMeta(trackId, { position: storedPos }).catch(() => {}),
      db.saveLastPlayback({
        playlistId,
        trackId,
        position: storedPos,
      }).catch(() => {}),
    ]);
  }

  // --- A-B Repeat ---

  toggleAB() {
    if (!this.currentTrack) return this.ab;
    const now = this.getCurrentTime();
    const dur = this.getDuration();
    const minSpan = dur > 0 ? Math.min(0.3, dur) : 0.3;

    if (this.ab.a === null) {
      this.ab = { a: now, b: null, active: false };
    } else if (this.ab.b === null) {
      let a = this.ab.a;
      let b = now;
      if (b < a) {
        [a, b] = [b, a];
      }
      if (b - a < minSpan) {
        b = dur > 0 ? Math.min(dur, a + 1.0) : a + 1.0;
        if (b - a < minSpan) {
          a = Math.max(0, b - Math.max(minSpan, dur > 0 ? Math.min(1.0, dur) : 1.0));
        }
      }
      this.ab = { a, b, active: b > a };
      if (now >= b || now < a) {
        this.seekTo(a);
      }
      if (!this.audio.paused && this.ab.active) {
        this._startABWatcher();
      }
    } else {
      this.clearAB();
      return this.ab;
    }

    this._emit('ab', { ab: { ...this.ab } });
    return this.ab;
  }

  nudgeA(deltaSec) {
    if (this.ab.a === null) return;
    const dur = this.getDuration();
    const minSpan = dur > 0 ? Math.min(0.3, dur) : 0.3;
    const maxA =
      this.ab.b !== null
        ? Math.max(0, this.ab.b - minSpan)
        : dur > 0
          ? Math.max(0, dur - minSpan)
          : Infinity;
    this.ab = { ...this.ab, a: clamp(this.ab.a + deltaSec, 0, maxA) };
    this._emit('ab', { ab: { ...this.ab } });
  }

  nudgeB(deltaSec) {
    if (this.ab.b === null) return;
    const dur = this.getDuration();
    const minSpan = dur > 0 ? Math.min(0.3, dur) : 0.3;
    const maxB = dur > 0 ? dur : Infinity;
    const minB = Math.min(maxB, (this.ab.a ?? 0) + minSpan);
    this.ab = { ...this.ab, b: clamp(this.ab.b + deltaSec, minB, maxB) };
    this._emit('ab', { ab: { ...this.ab } });
  }

  clearAB() {
    this._stopABWatcher();
    if (this.ab.a === null && this.ab.b === null && !this.ab.active) return;
    this.ab = { a: null, b: null, active: false };
    this._emit('ab', { ab: { ...this.ab } });
  }

  _checkABLoop() {
    if (
      !this.ab.active ||
      this.ab.a === null ||
      this.ab.b === null ||
      this.ab.b <= this.ab.a ||
      this.audio.seeking
    ) {
      return;
    }
    if (this.audio.currentTime >= this.ab.b) {
      try {
        this.audio.currentTime = this.ab.a;
      } catch {
        // ignore
      }
    }
  }

  _startABWatcher() {
    this._stopABWatcher();
    if (!this.ab.active || this.audio.paused) return;
    const tick = () => {
      if (!this.ab.active || this.audio.paused) {
        this._abRafId = null;
        return;
      }
      this._checkABLoop();
      this._abRafId = requestAnimationFrame(tick);
    };
    this._abRafId = requestAnimationFrame(tick);
  }

  _stopABWatcher() {
    if (this._abRafId !== null) {
      cancelAnimationFrame(this._abRafId);
      this._abRafId = null;
    }
  }

  // --- Sleep Timer ---

  _checkTimedSleepExpiry() {
    if (this.sleep.mode !== 'timed' || !Number.isFinite(this.sleep.endTime)) {
      return false;
    }
    const rem = this.sleep.endTime - Date.now();
    if (rem <= 0) {
      this.audio.pause();
      try {
        this.audio.volume = 1;
      } catch {
        // ignore
      }
      this.cancelSleepTimer();
      this._emit('notice', { message: 'スリープタイマーで再生を停止しました' });
      return true;
    }
    return false;
  }

  setSleepTimer(option) {
    this.cancelSleepTimer(false);

    if (!option || option === 'off') {
      this._emit('sleep', { sleep: { ...this.sleep } });
      return;
    }

    if (option === 'end-of-track') {
      this.sleep = { mode: 'end-of-track', endTime: null, remainingMs: 0, minutes: 0 };
      this._emit('sleep', { sleep: { ...this.sleep } });
      return;
    }

    const minutes = Number(option);
    if (!Number.isFinite(minutes) || minutes <= 0) return;

    const durationMs = minutes * 60_000;
    const endTime = Date.now() + durationMs;
    this.sleep = {
      mode: 'timed',
      endTime,
      remainingMs: durationMs,
      minutes,
    };

    this._sleepIntervalId = window.setInterval(() => {
      if (this._checkTimedSleepExpiry()) {
        return;
      }
      const rem = this.sleep.endTime - Date.now();
      // Smooth 3-second fade-out before pausing (supported on desktop/Android; gracefully ignored on iOS)
      if (rem <= 3000 && !this.audio.paused) {
        try {
          this.audio.volume = clamp(rem / 3000, 0.05, 1);
        } catch {
          // ignore
        }
      }
      this.sleep = { ...this.sleep, remainingMs: rem };
      this._emit('sleep', { sleep: { ...this.sleep } });
    }, 500);

    this._emit('sleep', { sleep: { ...this.sleep } });
  }

  cancelSleepTimer(emit = true) {
    if (this._sleepIntervalId !== null) {
      clearInterval(this._sleepIntervalId);
      this._sleepIntervalId = null;
    }
    try {
      this.audio.volume = 1;
    } catch {
      // ignore
    }
    this.sleep = { mode: 'off', endTime: null, remainingMs: 0, minutes: 0 };
    if (emit) {
      this._emit('sleep', { sleep: { ...this.sleep } });
    }
  }

  // --- Media Session API (iPhone Lock Screen & AirPods) ---

  _updateMediaSessionMetadata() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') {
      return;
    }
    if (!this.currentTrack) {
      navigator.mediaSession.metadata = null;
      return;
    }
    const icon192 = new URL('./icons/icon-192.png', window.location.href).href;
    const icon512 = new URL('./icons/icon-512.png', window.location.href).href;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: this.currentTrack.title,
      artist: this.playlist?.name || 'EchoPocket',
      album: 'EchoPocket',
      artwork: [
        { src: icon192, sizes: '192x192', type: 'image/png' },
        { src: icon512, sizes: '512x512', type: 'image/png' },
      ],
    });
  }

  _updateMediaSessionPlaybackState(state) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // ignore
    }
  }

  _updateMediaSessionPosition() {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof navigator.mediaSession.setPositionState !== 'function'
    ) {
      return;
    }
    const duration = this.getDuration();
    if (!Number.isFinite(duration) || duration <= 0) return;
    const position = clamp(this.getCurrentTime(), 0, duration);
    const playbackRate = clamp(this.audio.playbackRate || 1.0, 0.5, 2.0);
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate,
        position,
      });
    } catch {
      // ignore invalid states on some browsers
    }
  }

  _safeSetAction(action, handler) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported action in this browser
    }
  }

  _registerMediaSessionHandlers() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;

    this._safeSetAction('play', () => this.play());
    this._safeSetAction('pause', () => this.pause());
    this._safeSetAction('seekto', (details) => {
      if (details && Number.isFinite(details.seekTime)) {
        this.seekTo(details.seekTime);
      }
    });

    if (this.settings.lockScreenMode === 'track') {
      // Track switching mode on iOS Lock Screen
      this._safeSetAction('seekbackward', null);
      this._safeSetAction('seekforward', null);
      this._safeSetAction('previoustrack', () => this.prevTrack());
      this._safeSetAction('nexttrack', () => this.nextTrack());
    } else {
      // 5-second (or configured) skip mode on iOS Lock Screen
      this._safeSetAction('previoustrack', null);
      this._safeSetAction('nexttrack', null);
      this._safeSetAction('seekbackward', (details) => {
        const offset = this.settings.skipSeconds || details?.seekOffset || 5;
        this.skip(-offset);
      });
      this._safeSetAction('seekforward', (details) => {
        const offset = this.settings.skipSeconds || details?.seekOffset || 5;
        this.skip(offset);
      });
    }
  }

  // --- Read Helpers ---

  getCurrentTime() {
    if (this.pendingSeekTime !== null) {
      return this.pendingSeekTime;
    }
    return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
  }

  getDuration() {
    if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      return this.audio.duration;
    }
    return this.currentTrack?.duration || 0;
  }

  getSnapshot() {
    return {
      playlist: this.playlist,
      tracks: this.tracks,
      currentIndex: this.currentIndex,
      currentTrack: this.currentTrack,
      isPlaying: Boolean(this.currentTrack && !this.audio.paused),
      currentTime: this.getCurrentTime(),
      duration: this.getDuration(),
      settings: { ...this.settings },
      ab: { ...this.ab },
      sleep: { ...this.sleep },
    };
  }
}
