// Record store: everything lives in memory and is written through to a
// persistence adapter ({ loadAll(), put(records) }).
//
// The record shape is what makes later server sync cheap:
//   { id, type, updatedAt, deleted, dirty, ...fields }
// - ids are globally unique, so records created offline never collide
// - deletes are tombstones (deleted: true), so they can propagate
// - dirty marks "changed locally, not yet pushed"
// - conflicts resolve per record, last write (updatedAt) wins
//
// A sync client (src/sync.js) needs pending() / markSynced() / merge(), plus
// saved() to know its work reached storage and markAllDirty() to start over.

export function randomId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  // randomUUID needs a secure context; fall back for plain-http LAN testing.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function createStore(adapter, { now = Date.now, uuid = randomId } = {}) {
  const records = new Map();
  const listeners = new Set();
  let byType = new Map();
  let writes = Promise.resolve(true); // false once a write has failed

  const store = {
    onError: (err) => console.error('workout: failed to persist', err),
    onSaved: () => {},

    async load() {
      const saved = await adapter.loadAll();
      records.clear();
      for (const r of saved) records.set(r.id, r);
      changed();
    },

    /** Live (non-deleted) records of a type. Treat the result as read-only. */
    all(type) {
      if (!byType.has(type)) {
        byType.set(type, [...records.values()].filter((r) => r.type === type && !r.deleted));
      }
      return byType.get(type);
    },

    /** A live record by id, or undefined. */
    get(id) {
      const r = records.get(id);
      return r && !r.deleted ? r : undefined;
    },

    /** Create (no id, or an unknown id) or update (existing id) a record. */
    put(type, fields) {
      return store.putAll([{ ...fields, type }])[0];
    },

    /** Like put, for several records in one write. Each carries its type. */
    putAll(list) {
      const out = list.map((fields) => {
        const prev = fields.id ? records.get(fields.id) : undefined;
        return {
          ...(prev && !prev.deleted ? prev : {}),
          ...fields,
          id: fields.id ?? uuid(),
          updatedAt: stamp(prev),
          deleted: false,
          dirty: true,
        };
      });
      if (out.length) commit(out);
      return out;
    },

    /** Tombstone one or more records. */
    remove(ids) {
      const out = [];
      for (const id of [].concat(ids)) {
        const prev = records.get(id);
        if (prev && !prev.deleted) {
          out.push({ ...prev, updatedAt: stamp(prev), deleted: true, dirty: true });
        }
      }
      if (out.length) commit(out);
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    // ---- sync surface -------------------------------------------------

    /** Records (including tombstones) changed locally and not yet pushed. */
    pending() {
      return [...records.values()].filter((r) => r.dirty);
    },

    /** Call after a successful push with the records that were sent. */
    markSynced(pushed) {
      const out = [];
      for (const p of pushed) {
        const cur = records.get(p.id);
        // Skip anything edited again while the push was in flight.
        if (cur?.dirty && cur.updatedAt === p.updatedAt) out.push({ ...cur, dirty: false });
      }
      // Nothing a view shows has changed, so subscribers are not told.
      if (out.length) commit(out, { quiet: true });
    },

    /** Queue every record for pushing again, e.g. to fill a new server. */
    markAllDirty() {
      const out = [...records.values()].filter((r) => !r.dirty).map((r) => ({ ...r, dirty: true }));
      if (out.length) commit(out, { quiet: true });
    },

    /**
     * Resolves once every change made so far has been handed to storage:
     * true if all writes since the store was created succeeded.
     */
    saved() {
      return writes;
    },

    /**
     * Merge records from elsewhere (a server pull, or a backup file).
     * Last write wins per record; on a tie a delete wins.
     * Pass { dirty: true } when the source is not the server (e.g. import),
     * so the merged records still get pushed later.
     */
    merge(incoming, { dirty = false } = {}) {
      const out = [];
      for (const r of incoming) {
        if (!r || typeof r.id !== 'string' || typeof r.type !== 'string') continue;
        const cur = records.get(r.id);
        const newer =
          !cur ||
          r.updatedAt > cur.updatedAt ||
          (r.updatedAt === cur.updatedAt && !!r.deleted && !cur.deleted);
        if (newer) out.push({ ...r, deleted: !!r.deleted, dirty });
      }
      if (out.length) commit(out);
      return out.length;
    },

    /** Everything, tombstones included, for backup. */
    dump() {
      return [...records.values()].map(({ dirty, ...r }) => r);
    },
  };

  // Always moves forward, even if the device clock jumps backwards.
  function stamp(prev) {
    return Math.max(now(), (prev?.updatedAt ?? 0) + 1);
  }

  function changed() {
    byType = new Map();
    for (const fn of listeners) fn();
  }

  function commit(list, { quiet = false } = {}) {
    for (const r of list) records.set(r.id, r);
    writes = writes.then(async (ok) => {
      try {
        await adapter.put(list);
        store.onSaved(list);
        return ok;
      } catch (err) {
        store.onError(err);
        return false;
      }
    });
    if (quiet) byType = new Map();
    else changed();
  }

  return store;
}

/** Adapter that keeps nothing. Used by tests. */
export function memoryAdapter(initial = []) {
  const saved = new Map(initial.map((r) => [r.id, r]));
  return {
    saved,
    async loadAll() {
      return [...saved.values()];
    },
    async put(list) {
      for (const r of list) saved.set(r.id, r);
    },
  };
}
