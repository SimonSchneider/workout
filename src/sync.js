// Sync client: pushes local changes to the server and pulls what other
// devices changed, through the server's one call (POST api/sync).
//
// Everything it touches is passed in, so it runs in tests without a browser:
//   store  the record store (pending, markSynced, merge, markAllDirty, saved)
//   fetch  the browser's fetch, or a stand-in
//   state  { get(), set({ scope, cursor }) }: where this device remembers
//          which server and account it synced with, and how far it got
//
// sync() resolves to one of:
//   'ok'           everything is pushed and pulled
//   'signed-out'   the server wants a sign-in first
//   'offline'      the server could not be reached
//   'unavailable'  there is no sync server here (plain static hosting)
//   'error'        the server or local storage failed; try again later

const MAX_ROUNDS = 200;

export function createSync({ store, fetch, state, url = 'api/sync', batchSize = 500 }) {
  let running = null;

  async function exchange() {
    let { scope = null, cursor = 0 } = state.get() ?? {};
    let startedOver = false;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const batch = store.pending().slice(0, batchSize);
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope, cursor, records: batch.map(({ dirty, ...r }) => r) }),
        });
      } catch {
        return 'offline';
      }
      if (res.status === 401) return 'signed-out';
      if (res.status === 404 || res.status === 405) return 'unavailable';
      let body;
      try {
        body = await res.json();
      } catch {
        return res.ok ? 'unavailable' : 'error';
      }

      if (res.status === 409 && body?.scope && !startedOver) {
        // Not the server and account this device last synced with (or the
        // first sync ever): start from the beginning and send everything.
        startedOver = true;
        scope = body.scope;
        cursor = 0;
        store.markAllDirty();
        if (!(await store.saved())) return 'error';
        state.set({ scope, cursor });
        continue;
      }
      if (!res.ok || !Array.isArray(body?.records)) return 'error';

      store.markSynced(batch);
      store.merge(body.records);
      // Only move the cursor once what was pulled is safely stored.
      if (!(await store.saved())) return 'error';
      cursor = body.cursor;
      state.set({ scope, cursor });
      if (!body.more && !store.pending().length) return 'ok';
    }
    return 'error';
  }

  return {
    /** Run a sync. Calls made while one is running share its result. */
    sync() {
      running ??= exchange().finally(() => (running = null));
      return running;
    },
  };
}
