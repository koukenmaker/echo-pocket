/**
 * Lightweight, W3C-faithful in-memory IndexedDB mock for unit testing src/db.js and sw.js
 * without adding external npm dependencies.
 */

function makeDomError(name, message) {
  const err = new Error(message || name);
  err.name = name;
  return err;
}

class FakeIndex {
  constructor(tx, storeName, indexDef) {
    this._tx = tx;
    this._storeName = storeName;
    this._indexDef = indexDef;
  }

  getAll(query) {
    return this._tx._enqueueRequest(() => {
      const storeMap = this._tx._getStoreMap(this._storeName);
      const out = [];
      for (const val of storeMap.values()) {
        if (query === undefined || val?.[this._indexDef.keyPath] === query) {
          out.push(val);
        }
      }
      return out;
    });
  }
}

class FakeObjectStore {
  constructor(tx, storeName) {
    this._tx = tx;
    this._storeName = storeName;
  }

  _requireReadWrite() {
    if (this._tx.mode !== 'readwrite') {
      throw makeDomError('ReadOnlyError', 'Transaction is readonly');
    }
  }

  get(key) {
    return this._tx._enqueueRequest((hooks) => {
      if (hooks?.onRequest) hooks.onRequest({ op: 'get', store: this._storeName, key, tx: this._tx });
      const storeMap = this._tx._getStoreMap(this._storeName);
      return storeMap.get(key);
    });
  }

  getAll() {
    return this._tx._enqueueRequest((hooks) => {
      if (hooks?.onRequest) hooks.onRequest({ op: 'getAll', store: this._storeName, tx: this._tx });
      const storeMap = this._tx._getStoreMap(this._storeName);
      return Array.from(storeMap.values());
    });
  }

  put(value) {
    this._requireReadWrite();
    return this._tx._enqueueRequest((hooks) => {
      if (hooks?.onRequest) hooks.onRequest({ op: 'put', store: this._storeName, value, tx: this._tx });
      const def = this._tx._db._schema.get(this._storeName);
      const key = value?.[def.keyPath];
      if (key === undefined || key === null) {
        throw makeDomError('DataError', 'Missing key');
      }
      const storeMap = this._tx._getStoreMap(this._storeName);
      storeMap.set(key, value);
      return key;
    });
  }

  delete(key) {
    this._requireReadWrite();
    return this._tx._enqueueRequest((hooks) => {
      if (hooks?.onRequest) hooks.onRequest({ op: 'delete', store: this._storeName, key, tx: this._tx });
      const storeMap = this._tx._getStoreMap(this._storeName);
      storeMap.delete(key);
      return undefined;
    });
  }

  clear() {
    this._requireReadWrite();
    return this._tx._enqueueRequest((hooks) => {
      if (hooks?.onRequest) hooks.onRequest({ op: 'clear', store: this._storeName, tx: this._tx });
      const storeMap = this._tx._getStoreMap(this._storeName);
      storeMap.clear();
      return undefined;
    });
  }

  index(indexName) {
    const def = this._tx._db._schema.get(this._storeName);
    const indexDef = def?.indexes.get(indexName);
    if (!indexDef) {
      throw makeDomError('NotFoundError', `Index not found: ${indexName}`);
    }
    return new FakeIndex(this._tx, this._storeName, indexDef);
  }
}

class FakeTransaction {
  constructor(db, storeNames, mode) {
    this._db = db;
    this.storeNames = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
    this.mode = mode;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;

    this._aborted = false;
    this._finished = false;
    this._started = false;
    this._queue = [];
    this._processing = false;
    this._workingStores = new Map();

    for (const name of this.storeNames) {
      if (!db._stores.has(name)) {
        throw makeDomError('NotFoundError', `Object store not found: ${name}`);
      }
    }

    db._dbRecord.txQueue.push(this);
    this._tryStart();
  }

  _overlaps(other) {
    for (const name of this.storeNames) {
      if (other.storeNames.includes(name)) return true;
    }
    return false;
  }

  _canStart() {
    const queue = this._db._dbRecord.txQueue;
    for (const earlier of queue) {
      if (earlier === this) return true;
      if (earlier._finished) continue;
      if ((earlier.mode === 'readwrite' || this.mode === 'readwrite') && this._overlaps(earlier)) {
        return false;
      }
    }
    return true;
  }

  _tryStart() {
    if (this._started || this._finished || this._aborted) return;
    if (!this._canStart()) return;
    this._started = true;
    if (this.mode === 'readwrite') {
      for (const name of this.storeNames) {
        this._workingStores.set(name, new Map(this._db._stores.get(name)));
      }
    }
    queueMicrotask(() => {
      if (this._finished || this._aborted) return;
      if (this._queue.length > 0 && !this._processing) {
        this._processing = true;
        this._drain();
      } else if (!this._processing && this._queue.length === 0) {
        this._commit();
      }
    });
  }

  _release() {
    const queue = this._db._dbRecord.txQueue;
    const idx = queue.indexOf(this);
    if (idx >= 0) queue.splice(idx, 1);
    for (const pending of [...queue]) {
      pending._tryStart();
    }
  }

  _getStoreMap(name) {
    if (!this.storeNames.includes(name)) {
      throw makeDomError('NotFoundError', `Store ${name} not in transaction scope`);
    }
    if (this.mode === 'readwrite') {
      return this._workingStores.get(name);
    }
    return this._db._stores.get(name);
  }

  objectStore(name) {
    if (!this.storeNames.includes(name)) {
      throw makeDomError('NotFoundError', `Store ${name} not in transaction scope`);
    }
    return new FakeObjectStore(this, name);
  }

  abort() {
    if (this._finished || this._aborted) return;
    this._aborted = true;
    this._finished = true;
    const err = this.error || makeDomError('AbortError', 'Transaction aborted');
    this.error = err;
    this._release();
    queueMicrotask(() => {
      this.onabort?.({ target: this });
    });
  }

  _enqueueRequest(fn) {
    if (this._finished || this._aborted) {
      throw makeDomError('TransactionInactiveError', 'Transaction already finished');
    }
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    this._queue.push({ req, fn });
    if (this._started && !this._processing) {
      this._processing = true;
      queueMicrotask(() => this._drain());
    }
    return req;
  }

  _drain() {
    if (this._aborted || this._finished) return;
    const item = this._queue.shift();
    if (!item) {
      this._processing = false;
      this._commit();
      return;
    }

    const { req, fn } = item;
    try {
      const value = fn(this._db._factory.hooks);
      req.result = value;
      req.onsuccess?.({ target: req });
      if (!this._aborted && !this._finished) {
        queueMicrotask(() => this._drain());
      }
    } catch (err) {
      // W3C IndexedDB spec: req.error is set, req.onerror and tx.onerror fire while
      // tx.error is STILL null; then transaction aborts and tx.error is populated for tx.onabort.
      req.error = err;
      req.onerror?.({ target: req });
      this.onerror?.({ target: req });
      if (!this._aborted && !this._finished) {
        this._aborted = true;
        this._finished = true;
        this.error = err;
        this._release();
        queueMicrotask(() => {
          this.onabort?.({ target: this });
        });
      }
    }
  }

  _commit() {
    if (this._aborted || this._finished) return;
    try {
      if (this._db._factory.hooks?.onCommit) {
        this._db._factory.hooks.onCommit({ tx: this, db: this._db });
      }
      if (this.mode === 'readwrite') {
        for (const [name, map] of this._workingStores.entries()) {
          this._db._stores.set(name, map);
        }
      }
      this._finished = true;
      this._release();
      this.oncomplete?.({ target: this });
    } catch (err) {
      this._aborted = true;
      this._finished = true;
      this.error = err;
      this._release();
      queueMicrotask(() => {
        this.onabort?.({ target: this });
      });
    }
  }
}

class FakeIDBDatabase {
  constructor(factory, name, version, dbRecord) {
    this._factory = factory;
    this._dbRecord = dbRecord;
    this.name = name;
    this.version = version;
    this._schema = dbRecord.schema;
    this._stores = dbRecord.stores;
    this._closed = false;
    this.onversionchange = null;
    this.onclose = null;

    this.objectStoreNames = {
      contains: (storeName) => this._schema.has(storeName),
    };
  }

  createObjectStore(name, options = {}) {
    if (!this._schema.has(name)) {
      this._schema.set(name, {
        keyPath: options.keyPath || 'id',
        indexes: new Map(),
      });
      this._stores.set(name, new Map());
    }
    const schemaEntry = this._schema.get(name);
    return {
      createIndex: (idxName, keyPath, idxOptions = {}) => {
        schemaEntry.indexes.set(idxName, { keyPath, unique: Boolean(idxOptions.unique) });
      },
    };
  }

  transaction(storeNames, mode = 'readonly') {
    if (this._closed) {
      throw makeDomError('InvalidStateError', 'The database connection is closing.');
    }
    if (this._factory.hooks?.onTransaction) {
      this._factory.hooks.onTransaction({ db: this, storeNames, mode });
    }
    return new FakeTransaction(this, storeNames, mode);
  }

  close() {
    if (!this._closed) {
      this._closed = true;
      this._factory.closedConnections.push(this);
    }
  }
}

export class FakeIndexedDBFactory {
  constructor() {
    this._dbs = new Map();
    this.openedConnections = [];
    this.closedConnections = [];
    this.deletedDatabases = [];
    this.hooks = {};
  }

  open(name, version = 1) {
    if (this.hooks.onOpenSync) {
      this.hooks.onOpenSync({ name, version });
    }

    const req = {
      result: null,
      error: null,
      onupgradeneeded: null,
      onsuccess: null,
      onerror: null,
      onblocked: null,
    };

    queueMicrotask(() => {
      if (this.hooks.onOpenAsync) {
        const action = this.hooks.onOpenAsync({ name, version, req });
        if (action === 'handled') return;
      }

      let rec = this._dbs.get(name);
      const needsUpgrade = !rec || rec.version < version;
      if (!rec) {
        rec = { version, schema: new Map(), stores: new Map(), txQueue: [] };
        this._dbs.set(name, rec);
      }
      const db = new FakeIDBDatabase(this, name, version, rec);
      this.openedConnections.push(db);
      req.result = db;

      if (needsUpgrade) {
        rec.version = version;
        req.onupgradeneeded?.({ target: req });
      }
      req.onsuccess?.({ target: req });
    });

    return req;
  }

  deleteDatabase(name) {
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      if (this.hooks.onDeleteDatabase) {
        const action = this.hooks.onDeleteDatabase({ name, req });
        if (action === 'handled') return;
      }
      this._dbs.delete(name);
      this.deletedDatabases.push(name);
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  getRawStore(dbName, storeName) {
    return this._dbs.get(dbName)?.stores.get(storeName) || null;
  }
}

export function installFakeIndexedDB() {
  const factory = new FakeIndexedDBFactory();
  globalThis.indexedDB = factory;
  return factory;
}

export { makeDomError };
