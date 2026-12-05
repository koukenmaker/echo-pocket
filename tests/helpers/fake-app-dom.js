/**
 * Lightweight browser DOM + Window + IndexedDB harness to test src/app.js
 * directly in Node.js without external npm dependencies.
 */

import { FakeAudioElement } from './fake-browser.js';
import { installFakeIndexedDB } from './fake-idb.js';
import * as db from '../../src/db.js';

class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) {
      this._set.add(name);
      return true;
    }
    this._set.delete(name);
    return false;
  }
  contains(name) {
    return this._set.has(name);
  }
  toArray() {
    return Array.from(this._set);
  }
}

function matchesSimpleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s.startsWith('#')) return el.id === s.slice(1);
  if (s.startsWith('.')) return el.classList.contains(s.slice(1));
  const attrMatch = s.match(/^([a-z0-9_-]*)\[([^=\]]+)(?:="([^"]*)")?\]$/i);
  if (attrMatch) {
    const [, tagPart, attrName, attrVal] = attrMatch;
    if (tagPart && el.tagName.toLowerCase() !== tagPart.toLowerCase()) return false;
    if (!el.hasAttribute(attrName)) return false;
    if (attrVal !== undefined) return el.getAttribute(attrName) === attrVal;
    return true;
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

export class FakeElement {
  constructor(tagName = 'div', id = '', ownerDoc = null) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.id = id;
    this._doc = ownerDoc;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this._textContent = '';
    this._innerHTML = '';
    this.classList = new FakeClassList(this);
    this.style = {
      setProperty(k, v) {
        this[k] = v;
      },
      removeProperty(k) {
        delete this[k];
      },
    };
    this.dataset = {};
    this._attrs = new Map();
    this.children = [];
    this.parentElement = null;
    this._listeners = new Map();
    this.scrollLeft = 0;
    this.scrollWidth = 0;
    this.scrollTop = 0;
    this.offsetWidth = 320;
    this.rect = { left: 0, top: 0, width: 300, height: 40 };
    this._onTextSet = null;
  }

  get className() {
    return this.classList.toArray().join(' ');
  }
  set className(val) {
    this.classList._set.clear();
    for (const part of String(val || '').split(/\s+/)) {
      if (part) this.classList._set.add(part);
    }
  }

  get textContent() {
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = String(val ?? '');
    if (this._onTextSet) this._onTextSet(this._textContent);
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val ?? '');
    if (this._innerHTML === '') {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
    }
  }

  setAttribute(name, value) {
    this._attrs.set(name, String(value));
    if (name === 'hidden') this.hidden = true;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = String(value);
    }
  }
  getAttribute(name) {
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (camel in this.dataset) return String(this.dataset[camel]);
    }
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  hasAttribute(name) {
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (camel in this.dataset) return true;
    }
    return this._attrs.has(name);
  }
  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'hidden') this.hidden = false;
  }
  toggleAttribute(name, force) {
    const shouldAdd = force === undefined ? !this.hasAttribute(name) : Boolean(force);
    if (shouldAdd) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return shouldAdd;
  }

  appendChild(child) {
    if (!child) return child;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n && typeof n === 'object') this.appendChild(n);
    }
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selectorList) {
    return String(selectorList)
      .split(',')
      .some((sel) => matchesSimpleSelector(this, sel));
  }
  closest(selectorList) {
    let cur = this;
    while (cur) {
      if (cur.matches && cur.matches(selectorList)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selectorList) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selectorList)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selectorList) {
    return this.querySelectorAll(selectorList)[0] || null;
  }

  addEventListener(type, fn, options) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const once = typeof options === 'object' ? Boolean(options?.once) : false;
    this._listeners.get(type).push({ fn, once });
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((entry) => entry.fn === fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  listenerCount(type) {
    return (this._listeners.get(type) || []).length;
  }

  dispatchEvent(rawEvent) {
    const ev = rawEvent || { type: '' };
    if (!('target' in ev) || ev.target === null || ev.target === undefined) {
      try {
        Object.defineProperty(ev, 'target', { value: this, configurable: true });
      } catch {
        // ignore readonly Event.target
      }
    }
    let stopped = false;
    let defaultPrevented = Boolean(ev.defaultPrevented);
    const origStop = typeof ev.stopPropagation === 'function' ? ev.stopPropagation.bind(ev) : null;
    const origPrevent = typeof ev.preventDefault === 'function' ? ev.preventDefault.bind(ev) : null;
    ev.stopPropagation = () => {
      stopped = true;
      origStop?.();
    };
    ev.preventDefault = () => {
      defaultPrevented = true;
      origPrevent?.();
    };
    Object.defineProperty(ev, 'defaultPrevented', {
      get: () => defaultPrevented,
      configurable: true,
    });

    const invokeOn = (node) => {
      const list = node._listeners?.get(ev.type);
      if (!list || list.length === 0) return;
      for (const entry of [...list]) {
        if (entry.once) {
          const i = list.indexOf(entry);
          if (i >= 0) list.splice(i, 1);
        }
        entry.fn.call(node, ev);
      }
    };

    let cur = this;
    while (cur) {
      invokeOn(cur);
      if (stopped || !ev.bubbles) break;
      cur = cur.parentElement;
    }
    if (!stopped && ev.bubbles && this._doc) {
      invokeOn(this._doc);
    }
    return !defaultPrevented;
  }

  click() {
    this.dispatchEvent({ type: 'click', bubbles: true, target: this });
  }
  focus() {
    if (this._doc) this._doc.activeElement = this;
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }
  setPointerCapture() {}
  releasePointerCapture() {}
}

export async function mountAppForTest({
  desktop = false,
  reducedMotion = false,
  swControlled = false,
  confirmResult = true,
} = {}) {
  await db.closeDatabase();
  const fakeIdb = installFakeIndexedDB();

  const elementsById = new Map();
  const createdAudioElements = [];
  const toastLog = [];
  const confirmCalls = [];
  const historyCalls = [];

  const rootDocEl = new FakeElement('html', '', null);
  const docBody = new FakeElement('body', '', null);
  const docHead = new FakeElement('head', '', null);
  rootDocEl.append(docHead, docBody);

  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    documentElement: rootDocEl,
    head: docHead,
    body: docBody,
    _listeners: new Map(),
    addEventListener(type, fn, options) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      const once = typeof options === 'object' ? Boolean(options?.once) : false;
      this._listeners.get(type).push({ fn, once });
    },
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.findIndex((e) => e.fn === fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = this._listeners.get(ev.type) || [];
      for (const entry of [...list]) {
        if (entry.once) {
          const i = list.indexOf(entry);
          if (i >= 0) list.splice(i, 1);
        }
        entry.fn.call(this, ev);
      }
      return !ev.defaultPrevented;
    },
    createElement(tag) {
      if (tag === 'audio') {
        const audio = new FakeAudioElement();
        createdAudioElements.push(audio);
        return audio;
      }
      return new FakeElement(tag, '', doc);
    },
    getElementById(id) {
      if (!elementsById.has(id)) {
        const el = new FakeElement('div', id, doc);
        elementsById.set(id, el);
        docBody.appendChild(el);
      }
      return elementsById.get(id);
    },
    querySelectorAll(sel) {
      return rootDocEl.querySelectorAll(sel);
    },
    querySelector(sel) {
      return rootDocEl.querySelector(sel);
    },
  };
  rootDocEl._doc = doc;
  docBody._doc = doc;
  docHead._doc = doc;

  const ensureEl = (id, tag = 'div', parent = docBody) => {
    let el = elementsById.get(id);
    if (!el) {
      el = new FakeElement(tag, id, doc);
      elementsById.set(id, el);
    }
    if (el.parentElement && el.parentElement !== parent) el.remove();
    if (!el.parentElement) parent.appendChild(el);
    return el;
  };

  // Core layout hierarchy matching index.html
  const metaThemeLight = new FakeElement('meta', '', doc);
  metaThemeLight.setAttribute('name', 'theme-color');
  metaThemeLight.setAttribute('media', '(prefers-color-scheme: light)');
  metaThemeLight.setAttribute('content', '#FAF9F5');
  const metaThemeDark = new FakeElement('meta', '', doc);
  metaThemeDark.setAttribute('name', 'theme-color');
  metaThemeDark.setAttribute('media', '(prefers-color-scheme: dark)');
  metaThemeDark.setAttribute('content', '#141413');
  docHead.append(metaThemeLight, metaThemeDark);

  const viewsContainer = ensureEl('viewsContainer', 'main', docBody);
  const viewPlayer = ensureEl('viewPlayer', 'section', viewsContainer);
  const viewLibrary = ensureEl('viewLibrary', 'section', viewsContainer);
  const viewSettings = ensureEl('viewSettings', 'section', viewsContainer);

  const scrubberWrap = ensureEl('scrubberWrap', 'div', viewPlayer);
  ensureEl('scrubberFill', 'div', scrubberWrap);
  ensureEl('scrubberThumb', 'div', scrubberWrap);
  ensureEl('scrubberAbRange', 'div', scrubberWrap);
  ensureEl('scrubberPinA', 'div', scrubberWrap);
  ensureEl('scrubberPinB', 'div', scrubberWrap);
  ensureEl('abDock', 'div', viewPlayer).classList.add('ab-dock');
  ensureEl('playerStage', 'div', viewPlayer);
  ensureEl('playerEmpty', 'div', viewPlayer);

  ensureEl('foldersModePane', 'div', viewLibrary);
  ensureEl('favoritesModePane', 'div', viewLibrary);
  ensureEl('historyModePane', 'div', viewLibrary);
  ensureEl('breadcrumbTrail', 'nav', viewLibrary);
  ensureEl('folderList', 'ul', viewLibrary);
  ensureEl('trackList', 'ul', viewLibrary);
  ensureEl('trackSearchInput', 'input', viewLibrary);

  const tabBar = ensureEl('tabBar', 'nav', docBody);
  tabBar.classList.add('tab-bar');
  for (const tab of ['player', 'library', 'settings']) {
    const b = new FakeElement('button', '', doc);
    b.classList.add('tab-btn');
    b.dataset.tab = tab;
    tabBar.appendChild(b);
  }

  for (const mode of ['folders', 'favorites', 'history']) {
    const b = new FakeElement('button', '', doc);
    b.dataset.libmode = mode;
    viewLibrary.appendChild(b);
  }

  for (const opt of ['auto', 'light', 'dark']) {
    const b = new FakeElement('button', '', doc);
    b.dataset.themeOpt = opt;
    b.setAttribute('data-theme-opt', opt);
    viewSettings.appendChild(b);
  }
  for (const skip of ['3', '5', '10', '15']) {
    const b = new FakeElement('button', '', doc);
    b.dataset.skip = skip;
    b.setAttribute('data-skip', skip);
    viewSettings.appendChild(b);
  }
  for (const lm of ['skip', 'track']) {
    const b = new FakeElement('button', '', doc);
    b.dataset.lockmode = lm;
    b.setAttribute('data-lockmode', lm);
    viewSettings.appendChild(b);
  }

  const sleepSheet = ensureEl('sleepSheet', 'div', docBody);
  for (const val of ['off', '5', '15', 'end-of-track']) {
    const b = new FakeElement('button', '', doc);
    b.dataset.sleep = val;
    b.setAttribute('data-sleep', val);
    sleepSheet.appendChild(b);
  }

  const menuMoveAll = ensureEl('menuMoveAllFolderTracks', 'button', docBody);
  const moveAllTitle = new FakeElement('span', '', doc);
  moveAllTitle.classList.add('sheet-action-title');
  menuMoveAll.appendChild(moveAllTitle);

  const hiddenByDefault = [
    'addActionSheet',
    'sleepSheet',
    'playlistModal',
    'playlistMenuSheet',
    'trackMenuSheet',
    'movePickerSheet',
    'cloudGuideSheet',
    'importProgressModal',
    'iosBanner',
    'uninstallDoneBox',
    'toast',
    'selectionBar',
    'reorderBar',
    'searchWrap',
  ];
  for (const id of hiddenByDefault) {
    ensureEl(id, 'div', docBody).hidden = true;
  }

  const toastEl = ensureEl('toast', 'div', docBody);
  toastEl._onTextSet = (msg) => {
    toastLog.push(msg);
  };

  let desktopFlag = desktop;
  let reducedMotionFlag = reducedMotion;
  const mediaListeners = new Map();
  const makeMediaQueryList = (query) => ({
    media: query,
    get matches() {
      if (query.includes('900px')) return desktopFlag;
      if (query.includes('prefers-reduced-motion')) return reducedMotionFlag;
      return false;
    },
    addEventListener(type, fn) {
      if (!mediaListeners.has(query)) mediaListeners.set(query, []);
      mediaListeners.get(query).push(fn);
    },
    removeEventListener() {},
  });

  const winListeners = new Map();
  const winObj = {
    location: { href: 'https://koukenmaker.github.io/echo-pocket/' },
    innerWidth: desktop ? 1024 : 390,
    scrollY: 0,
    history: {
      state: null,
      replaceState(st, _title, _url) {
        this.state = st;
        historyCalls.push({ op: 'replaceState', state: st });
      },
      pushState(st, _title, _url) {
        this.state = st;
        historyCalls.push({ op: 'pushState', state: st });
      },
    },
    matchMedia: makeMediaQueryList,
    confirm(msg) {
      confirmCalls.push(msg);
      return typeof confirmResult === 'function' ? confirmResult(msg) : confirmResult;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = winListeners.get(ev.type) || [];
      for (const fn of [...list]) fn.call(winObj, ev);
      return !ev.defaultPrevented;
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  globalThis.document = doc;
  globalThis.window = winObj;
  globalThis.requestAnimationFrame = winObj.requestAnimationFrame;
  globalThis.cancelAnimationFrame = winObj.cancelAnimationFrame;

  const mediaActionHandlers = new Map();
  const mediaSession = {
    metadata: null,
    playbackState: 'none',
    setActionHandler: (action, handler) => mediaActionHandlers.set(action, handler),
    setPositionState: () => {},
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      onLine: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      standalone: true,
      storage: { persisted: async () => true, persist: async () => true },
      serviceWorker: {
        controller: swControlled ? { state: 'activated', postMessage: () => {} } : null,
        register: async () => ({ update: async () => {} }),
        getRegistrations: async () => [],
      },
      mediaSession,
    },
  });

  globalThis.MediaMetadata = class MediaMetadata {
    constructor(init) {
      Object.assign(this, init);
    }
  };

  let urlCounter = 0;
  URL.createObjectURL = () => `blob:app-mock/${++urlCounter}`;
  URL.revokeObjectURL = () => {};

  const cacheBust = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  await import(`../../src/app.js?test=${cacheBust}`);

  // Wait for async init() microtasks / FakeIDB promises to settle
  await new Promise((r) => setTimeout(r, 30));

  return {
    db,
    fakeIdb,
    doc,
    window: winObj,
    els: (id) => doc.getElementById(id),
    audio: () => createdAudioElements[createdAudioElements.length - 1],
    toastLog,
    confirmCalls,
    historyCalls,
    metaThemeLight,
    metaThemeDark,
    mediaSession,
    mediaActionHandlers,
    setDesktop: (val) => {
      desktopFlag = val;
      winObj.innerWidth = val ? 1024 : 390;
    },
    setReducedMotion: (val) => {
      reducedMotionFlag = val;
    },
    flush: (ms = 25) => new Promise((r) => setTimeout(r, ms)),
  };
}
