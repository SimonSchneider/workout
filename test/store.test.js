import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, memoryAdapter } from '../src/store.js';

function setup(initial) {
  const clock = { t: 1000 };
  let n = 0;
  const adapter = memoryAdapter(initial);
  const store = createStore(adapter, { now: () => clock.t, uuid: () => `id${++n}` });
  return { store, adapter, clock };
}

const flush = () => new Promise((resolve) => setTimeout(resolve));

test('put creates, updates and persists', async () => {
  const { store, adapter, clock } = setup();
  const a = store.put('set', { weight: 60, reps: 5 });
  assert.deepEqual(a, {
    id: 'id1',
    type: 'set',
    weight: 60,
    reps: 5,
    updatedAt: 1000,
    deleted: false,
    dirty: true,
  });

  clock.t = 2000;
  store.put('set', { id: a.id, reps: 6 });
  assert.deepEqual(store.all('set'), [{ ...a, reps: 6, updatedAt: 2000 }]);

  await flush();
  assert.equal(adapter.saved.get('id1').reps, 6);
});

test('a new store loads what the previous one saved', async () => {
  const { store, adapter } = setup();
  store.put('session', { startedAt: 1 });
  await flush();

  const next = createStore(adapter);
  await next.load();
  assert.equal(next.all('session').length, 1);
});

test('remove leaves a tombstone that is hidden but still pending', () => {
  const { store } = setup();
  const a = store.put('set', { weight: 60 });
  store.remove(a.id);
  assert.deepEqual(store.all('set'), []);
  assert.equal(store.get(a.id), undefined);
  assert.equal(store.pending().length, 1);
  assert.equal(store.pending()[0].deleted, true);
});

test('updatedAt moves forward even if the clock goes backwards', () => {
  const { store, clock } = setup();
  const a = store.put('set', { weight: 60 });
  clock.t = 500;
  assert.equal(store.put('set', { id: a.id, weight: 70 }).updatedAt, 1001);
});

test('subscribers hear about every change', () => {
  const { store } = setup();
  let calls = 0;
  const off = store.subscribe(() => calls++);
  const a = store.put('set', {});
  store.remove(a.id);
  off();
  store.put('set', {});
  assert.equal(calls, 2);
});

test('markSynced clears dirty, except for records edited mid-push', () => {
  const { store, clock } = setup();
  const a = store.put('set', { weight: 60 });
  const b = store.put('set', { weight: 70 });
  const pushed = store.pending();
  clock.t = 2000;
  store.put('set', { id: b.id, weight: 75 }); // edited while the push was in flight
  store.markSynced(pushed);
  assert.deepEqual(
    store.pending().map((r) => r.id),
    [b.id],
  );
  assert.equal(store.get(a.id).dirty, false);
});

test('markSynced and markAllDirty do not wake subscribers', () => {
  const { store } = setup();
  const a = store.put('set', { weight: 60 });
  let calls = 0;
  store.subscribe(() => calls++);

  store.markSynced([a]);
  assert.equal(store.pending().length, 0);
  store.markAllDirty();
  assert.deepEqual(store.pending(), [a]);
  assert.deepEqual(store.all('set'), [a], 'lists are rebuilt even without a notification');
  assert.equal(calls, 0);
});

test('saved resolves after the write, and reports a failed one', async () => {
  const { store, adapter } = setup();
  const a = store.put('set', { weight: 60 });
  assert.equal(adapter.saved.size, 0, 'writes are asynchronous');
  assert.equal(await store.saved(), true);
  assert.deepEqual(adapter.saved.get(a.id), a);

  const errors = [];
  store.onError = (err) => errors.push(err.message);
  adapter.put = async () => {
    throw new Error('disk full');
  };
  store.put('set', { weight: 70 });
  assert.equal(await store.saved(), false);
  assert.deepEqual(errors, ['disk full']);
});

test('merge: last write wins, deletes win ties, result is clean', () => {
  const { store } = setup();
  const a = store.put('set', { weight: 60 }); // updatedAt 1000
  const b = store.put('set', { weight: 70 });
  const c = store.put('set', { weight: 80 });

  const applied = store.merge([
    { ...a, weight: 65, updatedAt: 2000 }, // newer: wins
    { ...b, weight: 1, updatedAt: 500 }, // older: ignored
    { ...c, deleted: true }, // same time, delete: wins
    { id: 'remote1', type: 'set', weight: 90, updatedAt: 1 }, // unknown: added
    { nonsense: true }, // malformed: ignored
  ]);

  assert.equal(applied, 3);
  assert.equal(store.get(a.id).weight, 65);
  assert.equal(store.get(b.id).weight, 70);
  assert.equal(store.get(c.id), undefined);
  assert.equal(store.get('remote1').weight, 90);
  assert.deepEqual(
    store.pending().map((r) => r.id),
    [b.id],
  );
});

test('merge with dirty keeps imported records pending', () => {
  const { store } = setup();
  store.merge([{ id: 'x', type: 'set', updatedAt: 1 }], { dirty: true });
  assert.equal(store.pending().length, 1);
});

test('dump round-trips through merge into an empty store', () => {
  const { store } = setup();
  const a = store.put('set', { weight: 60 });
  store.put('set', { weight: 70 });
  store.remove(a.id);

  const other = setup().store;
  other.merge(store.dump());
  assert.equal(other.all('set').length, 1);
  assert.equal(other.dump().length, 2, 'tombstone travels too');
});

test('putAll creates and updates in one go, and brings back deleted records', () => {
  const { store } = setup();
  const a = store.put('set', { weight: 60 });
  store.remove(a.id);
  let calls = 0;
  store.subscribe(() => calls++);
  const [back, fresh] = store.putAll([a, { type: 'exercise', name: 'Squat' }]);
  assert.equal(calls, 1);
  assert.equal(store.get(a.id).weight, 60);
  assert.ok(back.updatedAt > a.updatedAt, 'newer than the delete, so it wins when synced');
  assert.equal(store.get(fresh.id).name, 'Squat');
});

test('reloading never shows an empty store in between', async () => {
  const { store } = setup();
  store.put('set', { weight: 60 });
  await store.saved();
  const loading = store.load();
  assert.equal(store.all('set').length, 1);
  await loading;
  assert.equal(store.all('set').length, 1);
});
