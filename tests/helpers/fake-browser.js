/**
 * Minimal browser DOM / HTMLAudioElement / MediaSession / ObjectURL mock
 * for unit testing src/player.js in Node without external dependencies.
 */

export class FakeAudioElement extends EventTarget {
  constructor() {
    super();
    this.src = '';
    this.preload = '';
    this.preservesPitch = true;
    this.webkitPreservesPitch = true;
    this.paused = true;
    this.currentTime = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.seeking = false;
    this.volume = 1;
    this.playbackRate = 1;
    this.defaultPlaybackRate = 1;
    this.attributes = new Map();
    this.loadCount = 0;
    this.playCount = 0;
    this.pauseCount = 0;
    this.srcHistory = [];
    this.onBeforeSetSrc = null;
    this.playImpl = null;
    this.throwOnCurrentTimeSet = false;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'src') {
      this.src = '';
      this.readyState = 0;
      this.duration = NaN;
      this.currentTime = 0;
    }
  }

  load() {
    this.loadCount += 1;
    this.readyState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    if (this.src) {
      this.srcHistory.push(this.src);
    }
  }

  async play() {
    this.playCount += 1;
    if (this.playImpl) {
      return this.playImpl(this);
    }
    this.paused = false;
    this.dispatchEvent(new Event('play'));
  }

  pause() {
    this.pauseCount += 1;
    const wasPlaying = !this.paused;
    this.paused = true;
    if (wasPlaying) {
      // Real HTMLMediaElement queues 'pause' asynchronously
      queueMicrotask(() => {
        this.dispatchEvent(new Event('pause'));
      });
    }
  }

  emitLoadedMetadata(durationSec) {
    this.duration = durationSec;
    this.readyState = 1;
    this.dispatchEvent(new Event('durationchange'));
    this.dispatchEvent(new Event('loadedmetadata'));
  }

  emitTimeUpdate(timeSec) {
    this.currentTime = timeSec;
    this.dispatchEvent(new Event('timeupdate'));
  }

  emitEnded() {
    this.paused = true;
    this.dispatchEvent(new Event('ended'));
  }

  emitError() {
    this.dispatchEvent(new Event('error'));
  }
}

export function installFakeBrowserEnv({ swControlled = false } = {}) {
  const createdAudioElements = [];
  const createdObjectUrls = [];
  const revokedObjectUrls = [];
  const activeObjectUrls = new Set();
  const revokeAuditEvents = [];
  let urlCounter = 0;

  const docTarget = new EventTarget();
  globalThis.document = {
    visibilityState: 'visible',
    createElement: (tag) => {
      if (tag === 'audio') {
        const el = new FakeAudioElement();
        createdAudioElements.push(el);
        return el;
      }
      return {};
    },
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  };

  const winTarget = new EventTarget();
  globalThis.window = {
    location: { href: 'https://koukenmaker.github.io/echo-pocket/' },
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };

  const mediaActionHandlers = new Map();
  const positionStates = [];
  const mediaSession = {
    metadata: null,
    playbackState: 'none',
    setActionHandler: (action, handler) => {
      mediaActionHandlers.set(action, handler);
    },
    setPositionState: (state) => {
      positionStates.push(state);
    },
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      serviceWorker: {
        controller: swControlled ? { state: 'activated' } : null,
      },
      mediaSession,
    },
  });

  globalThis.MediaMetadata = class MediaMetadata {
    constructor(init) {
      Object.assign(this, init);
    }
  };

  let rafId = 0;
  const rafCallbacks = new Map();
  globalThis.requestAnimationFrame = (cb) => {
    rafId += 1;
    rafCallbacks.set(rafId, cb);
    return rafId;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafCallbacks.delete(id);
  };

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    urlCounter += 1;
    const u = `blob:mock/${urlCounter}`;
    createdObjectUrls.push({ url: u, blob });
    activeObjectUrls.add(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    revokedObjectUrls.push(u);
    activeObjectUrls.delete(u);
    const activeAudio = createdAudioElements[createdAudioElements.length - 1];
    revokeAuditEvents.push({
      url: u,
      wasStillAudioSrc: Boolean(activeAudio && activeAudio.src === u),
    });
  };

  return {
    createdAudioElements,
    createdObjectUrls,
    revokedObjectUrls,
    activeObjectUrls,
    revokeAuditEvents,
    mediaSession,
    mediaActionHandlers,
    positionStates,
    rafCallbacks,
    flushRafOnce: () => {
      const entries = Array.from(rafCallbacks.entries());
      rafCallbacks.clear();
      for (const [, cb] of entries) cb(Date.now());
    },
    restoreUrlMethods: () => {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    },
  };
}
