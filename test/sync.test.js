import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, memoryAdapter } from '../src/store.js';
import { createSync } from '../src/sync.js';

// A stand-in for the Go server's POST /api/sync, following the same rules.
function fakeServer({ instance = 'srv1', pageSize = 1000 } = {}) {
  const server = {
    instance,
    user: 'u1', // null = signed out
    down: false,
    records: new Map(), // id -> { seq, record }
    seq: 0,
    requests: [],
    beforeAnswer: null, // hook: runs while a request is "in flight"

    fetch: async (url, init) => {
      if (server.down) throw new TypeError('network down');
      const req = JSON.parse(init.body);
      server.requests.push(req);
      const answer = (status, body) => ({ status, ok: status === 200, json: async () => body });
      if (!server.user) return answer(401, { error: 'signed out' });
      const scope = `${server.instance}.${server.user}`;
      if (req.scope !== scope) return answer(409, { scope });

      for (const r of req.records) {
        const cur = server.records.get(r.id)?.record;
        const newer =
          !cur ||
          r.updatedAt > cur.updatedAt ||
          (r.updatedAt === cur.updatedAt && r.deleted && !cur.deleted);
        if (newer) server.records.set(r.id, { seq: ++server.seq, record: r });
      }
      const after = [...server.records.values()]
        .filter((e) => e.seq > req.cursor)
        .sort((a, b) => a.seq - b.seq);
      const page = after.slice(0, pageSize);
      await server.beforeAnswer?.();
      return answer(200, {
        scope,
        cursor: page.at(-1)?.seq ?? req.cursor,
        records: page.map((e) => e.record),
        more: after.length > page.length,
      });
    },
  };
  return server;
}

function device(server, { clock = { t: 1000 }, ...options } = {}) {
  let n = 0;
  const name = `d${++device.count}`;
  const adapter = memoryAdapter();
  const store = createStore(adapter, { now: () => clock.t, uuid: () => `${name}-${++n}` });
  let saved = null;
  const state = { get: () => saved, set: (v) => (saved = v) };
  const { sync } = createSync({ store, fetch: server.fetch, state, ...options });
  return { store, adapter, state, sync, clock };
}
device.count = 0;

const weights = (store) =>
  store
    .all('set')
    .map((s) => s.weight)
    .sort((a, b) => a - b);

test('first sync sends everything, and a second device receives it', async () => {
  const server = fakeServer();
  const phone = device(server);
  phone.store.put('set', { weight: 60 });
  phone.store.put('set', { weight: 70 });

  assert.equal(await phone.sync(), 'ok');
  assert.equal(phone.store.pending().length, 0);
  assert.deepEqual(phone.state.get(), { scope: 'srv1.u1', cursor: 2 });
  assert.equal(server.records.size, 2);
  assert.ok(!('dirty' in server.requests.at(-1).records[0]), 'dirty stays on the device');

  const laptop = device(server);
  assert.equal(await laptop.sync(), 'ok');
  assert.deepEqual(weights(laptop.store), [60, 70]);
  assert.equal(laptop.store.pending().length, 0, 'pulled records are clean');
  assert.equal(laptop.adapter.saved.size, 2, 'and stored');
});

test('edits and deletes travel both ways; the later edit wins', async () => {
  const server = fakeServer();
  const phone = device(server);
  const laptop = device(server);
  const a = phone.store.put('set', { weight: 60 });
  const b = phone.store.put('set', { weight: 70 });
  await phone.sync();
  await laptop.sync();

  laptop.clock.t = 2000;
  laptop.store.put('set', { id: a.id, weight: 65 });
  laptop.store.remove(b.id);
  phone.clock.t = 3000;
  phone.store.put('set', { id: b.id, weight: 75 }); // later than the laptop's delete

  await laptop.sync();
  await phone.sync();
  await laptop.sync();
  for (const d of [phone, laptop]) {
    assert.equal(d.store.get(a.id).weight, 65);
    assert.equal(d.store.get(b.id).weight, 75);
    assert.equal(d.store.pending().length, 0);
  }
});

test('nothing to do is one cheap request', async () => {
  const server = fakeServer();
  const phone = device(server);
  phone.store.put('set', { weight: 60 });
  await phone.sync();
  server.requests.length = 0;

  assert.equal(await phone.sync(), 'ok');
  assert.deepEqual(server.requests, [{ scope: 'srv1.u1', cursor: 1, records: [] }]);
});

test('a record edited while its push is in flight is pushed again', async () => {
  const server = fakeServer();
  const phone = device(server);
  const a = phone.store.put('set', { weight: 60 });
  await phone.sync();

  phone.clock.t = 2000;
  phone.store.put('set', { id: a.id, weight: 62.5 });
  server.beforeAnswer = () => {
    server.beforeAnswer = null;
    phone.clock.t = 3000;
    phone.store.put('set', { id: a.id, weight: 65 });
  };
  assert.equal(await phone.sync(), 'ok');
  assert.equal(phone.store.get(a.id).weight, 65);
  assert.equal(server.records.get(a.id).record.weight, 65);
  assert.equal(phone.store.pending().length, 0);
});

test('signed out, offline and no server leave local changes waiting', async () => {
  const server = fakeServer();
  const phone = device(server);
  phone.store.put('set', { weight: 60 });

  server.user = null;
  assert.equal(await phone.sync(), 'signed-out');
  server.user = 'u1';
  server.down = true;
  assert.equal(await phone.sync(), 'offline');
  assert.equal(phone.store.pending().length, 1);
  assert.equal(phone.state.get(), null);

  const answers = {
    404: { status: 404, ok: false, json: async () => ({}) },
    html: { status: 200, ok: true, json: async () => JSON.parse('<!doctype html>') },
    500: { status: 500, ok: false, json: async () => ({ error: 'server error' }) },
  };
  const results = {};
  for (const [name, answer] of Object.entries(answers)) {
    const store = createStore(memoryAdapter());
    store.put('set', { weight: 60 });
    const { sync } = createSync({ store, fetch: async () => answer, state: { get: () => null, set() {} } });
    results[name] = await sync();
    assert.equal(store.pending().length, 1);
  }
  assert.deepEqual(results, { 404: 'unavailable', html: 'unavailable', 500: 'error' });

  server.down = false;
  assert.equal(await phone.sync(), 'ok');
  assert.equal(server.records.size, 1);
});

test('large amounts go in batches and come back in pages', async () => {
  const server = fakeServer({ pageSize: 4 });
  const phone = device(server, { batchSize: 3 });
  for (let i = 0; i < 10; i++) phone.store.put('set', { weight: i });
  assert.equal(await phone.sync(), 'ok');
  assert.equal(server.records.size, 10);
  assert.ok(server.requests.every((r) => r.records.length <= 3));

  const laptop = device(server, { batchSize: 3 });
  assert.equal(await laptop.sync(), 'ok');
  assert.equal(laptop.store.all('set').length, 10);
  assert.equal(laptop.state.get().cursor, 10);
});

test('a fresh server, or another account, is filled from the device', async () => {
  const server = fakeServer();
  const phone = device(server);
  phone.store.put('set', { weight: 60 });
  phone.store.put('set', { weight: 70 });
  await phone.sync();

  // The server is set up again from nothing: new database, same person.
  server.instance = 'srv2';
  server.records.clear();
  server.seq = 0;
  assert.equal(await phone.sync(), 'ok');
  assert.equal(server.records.size, 2);
  assert.deepEqual(phone.state.get(), { scope: 'srv2.u1', cursor: 2 });
  assert.equal(phone.store.pending().length, 0);

  // Someone else signs in on this device: its data goes to their account too.
  server.user = 'u2';
  server.records.clear();
  assert.equal(await phone.sync(), 'ok');
  assert.equal(server.records.size, 2);
  assert.equal(phone.state.get().scope, 'srv2.u2');
});

test('the cursor only moves once pulled records are stored', async () => {
  const server = fakeServer();
  const phone = device(server);
  phone.store.put('set', { weight: 60 });
  await phone.sync();

  const laptop = device(server);
  await laptop.sync();
  const before = laptop.state.get();
  phone.clock.t = 2000;
  phone.store.put('set', { weight: 70 });
  await phone.sync();

  laptop.store.onError = () => {};
  laptop.adapter.put = async () => {
    throw new Error('disk full');
  };
  assert.equal(await laptop.sync(), 'error');
  assert.deepEqual(laptop.state.get(), before, 'so the next sync pulls the same records again');
});

test('calls made during a sync share it', async () => {
  const server = fakeServer();
  const phone = device(server);
  phone.store.put('set', { weight: 60 });
  const [a, b] = await Promise.all([phone.sync(), phone.sync()]);
  assert.deepEqual([a, b], ['ok', 'ok']);
  assert.equal(server.requests.length, 2, 'the scope question, then one exchange');
});
