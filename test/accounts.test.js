import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, memoryAdapter } from '../src/store.js';
import { createSync } from '../src/sync.js';
import { createAccounts } from '../src/accounts.js';

// Several people signing in and out on one device.

// A stand-in for the Go server's POST /api/sync, with records per user.
function fakeServer() {
  const server = {
    instance: 'srv1',
    user: null, // null = signed out
    records: {}, // user -> Map(id -> { seq, record })
    beforeAnswer: null, // hook: runs while a request is "in flight"

    fetch: async (url, init) => {
      const req = JSON.parse(init.body);
      const { user } = server;
      const answer = (status, body) => ({ status, ok: status === 200, json: async () => body });
      if (!user) return answer(401, { error: 'signed out' });
      const [scope, account] = [`${server.instance}.${user}`, `acct-${user}`];
      await server.beforeAnswer?.();
      if (req.scope !== scope) return answer(409, { scope, account });
      const mine = (server.records[user] ??= new Map());
      for (const record of req.records) {
        if (!(mine.get(record.id)?.record.updatedAt >= record.updatedAt)) {
          mine.set(record.id, { seq: mine.size + 1, record });
        }
      }
      const news = [...mine.values()].filter((e) => e.seq > req.cursor);
      return answer(200, {
        scope,
        account,
        cursor: news.at(-1)?.seq ?? req.cursor,
        records: news.map((e) => e.record),
        more: false,
      });
    },
    weights: (user) => [...(server.records[user]?.values() ?? [])].map((e) => e.record.weight),
  };
  return server;
}

// A browser: storage outlives its pages. open() is a page load or a new tab.
function browser(server) {
  const items = new Map();
  const databases = new Map();
  let clock = 1000;
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
  };
  return {
    storage,
    async open() {
      const accounts = createAccounts(storage);
      if (!databases.has(accounts.db)) databases.set(accounts.db, memoryAdapter());
      const adapter = databases.get(accounts.db);
      const store = createStore(adapter, { now: () => ++clock });
      await store.load();
      const { sync } = createSync({ store, fetch: server.fetch, state: accounts });
      const log = (weight) => store.put('set', { weight });
      return { store, adapter, accounts, sync, log, weights: () => store.all('set').map((s) => s.weight) };
    },
    /** Sign in as user: the page loads again, and once more if it switched. */
    async signIn(user) {
      server.user = user;
      let page = await this.open();
      let result = await page.sync();
      if (result === 'switched') {
        page = await this.open();
        result = await page.sync();
      }
      assert.equal(result, 'ok');
      return page;
    },
  };
}

test('the first sign-in uploads what was logged while signed out', async () => {
  const server = fakeServer();
  const device = browser(server);
  const page = await device.open();
  page.log(60);
  assert.equal(await page.sync(), 'signed-out');

  assert.deepEqual((await device.signIn('ann')).weights(), [60]);
  assert.deepEqual(server.weights('ann'), [60]);
});

test('a second account neither gets nor sees the first one\'s workouts', async () => {
  const server = fakeServer();
  server.records.bob = new Map([['b', { seq: 1, record: { id: 'b', type: 'set', updatedAt: 1, weight: 100 } }]]);
  const device = browser(server);
  const ann = await device.signIn('ann');
  ann.log(60);
  await ann.sync();

  const bob = await device.signIn('bob');
  assert.deepEqual(bob.weights(), [100], 'only what bob has on the server');
  bob.log(110);
  assert.equal(await bob.sync(), 'ok');
  assert.deepEqual(server.weights('bob'), [100, 110]);
  assert.deepEqual(server.weights('ann'), [60]);
});

test('unsynced workouts wait for their own account to come back', async () => {
  const server = fakeServer();
  const device = browser(server);
  const ann = await device.signIn('ann');
  ann.log(60);
  await ann.sync();
  server.user = null;
  ann.log(65); // signed out, but still ann's workouts on screen
  assert.equal(await ann.sync(), 'signed-out');

  const bob = await device.signIn('bob');
  bob.log(100);
  await bob.store.saved();
  assert.deepEqual(server.weights('bob'), []);

  const back = await device.signIn('ann');
  assert.deepEqual(back.weights(), [60, 65]);
  assert.deepEqual(server.weights('ann'), [60, 65]);
  assert.deepEqual((await device.signIn('bob')).weights(), [100]);
  assert.deepEqual(server.weights('bob'), [100]);
});

test('records with the same id in two accounts stay apart', async () => {
  const server = fakeServer();
  const device = browser(server);
  const squat = (page, name) => page.store.put('exercise', { id: 'ex-squat', name });
  const ann = await device.signIn('ann');
  squat(ann, 'Squat');
  await ann.sync();
  const bob = await device.signIn('bob');
  squat(bob, 'SQUAT');
  await bob.sync();
  assert.equal((await device.signIn('ann')).store.get('ex-squat').name, 'Squat');
  assert.equal((await device.signIn('bob')).store.get('ex-squat').name, 'SQUAT');
});

test('a tab left open on the first account does not send it to the second', async () => {
  const server = fakeServer();
  const device = browser(server);
  const old = await device.signIn('ann');
  await device.signIn('bob');

  old.log(60);
  assert.equal(await old.sync(), 'switched');
  assert.deepEqual(server.weights('bob'), []);
  assert.deepEqual((await device.open()).weights(), [], 'the tab reloads into bob\'s workouts');
  await device.signIn('ann');
  assert.deepEqual(server.weights('ann'), [60]);
});

test('two tabs cannot claim the same workouts for two accounts', async () => {
  const server = fakeServer();
  const device = browser(server);
  const [one, two] = [await device.open(), await device.open()];
  one.log(60);
  await one.store.saved();
  await two.store.load();

  // While tab two waits to learn it is bob, tab one syncs everything as ann.
  server.user = 'bob';
  server.beforeAnswer = async () => {
    server.beforeAnswer = null;
    server.user = 'ann';
    assert.equal(await one.sync(), 'ok');
    server.user = 'bob';
  };
  assert.equal(await two.sync(), 'switched');
  assert.deepEqual(server.weights('ann'), [60]);
  assert.deepEqual(server.weights('bob'), []);
});

test('nothing switches until the page\'s own changes are stored', async () => {
  const server = fakeServer();
  const device = browser(server);
  const ann = await device.signIn('ann');
  ann.store.onError = () => {};
  ann.adapter.put = async () => {
    throw new Error('disk full');
  };
  ann.log(60);
  server.user = 'bob';
  assert.equal(await ann.sync(), 'error');
  assert.equal(createAccounts(device.storage).db, 'workout');
  assert.deepEqual(server.weights('bob'), []);
});

test('a server set up afresh is filled by each account with its own workouts', async () => {
  const server = fakeServer();
  const device = browser(server);
  for (const [user, weight] of [['ann', 60], ['bob', 100]]) {
    const page = await device.signIn(user);
    page.log(weight);
    await page.sync();
  }
  server.instance = 'srv2';
  server.records = {};
  await device.signIn('ann');
  await device.signIn('bob');
  assert.deepEqual(server.weights('ann'), [60]);
  assert.deepEqual(server.weights('bob'), [100]);
});

test('devices that synced before accounts were remembered', async (t) => {
  // What the previous version left behind: a scope and cursor, no account.
  async function upgraded(server) {
    const device = browser(server);
    const ann = await device.signIn('ann');
    ann.log(60);
    await ann.sync();
    const { account, ...old } = ann.accounts.get();
    ann.accounts.set(old);
    ann.log(65);
    await ann.store.saved();
    return device;
  }

  await t.test('the same account carries on, and is remembered', async () => {
    const server = fakeServer();
    const page = await (await upgraded(server)).signIn('ann');
    assert.deepEqual(server.weights('ann'), [60, 65]);
    assert.equal(page.accounts.get().account, 'acct-ann');
  });

  await t.test('another account gets nothing, and the first one gets it back', async () => {
    const server = fakeServer();
    const device = await upgraded(server);
    assert.deepEqual((await device.signIn('bob')).weights(), []);
    assert.deepEqual(server.weights('bob'), []);
    assert.deepEqual((await device.signIn('ann')).weights(), [60, 65]);
    assert.deepEqual(server.weights('ann'), [60, 65]);
  });

  await t.test('on a new server nobody can tell whose they are, so they stay put', async () => {
    const server = fakeServer();
    const device = await upgraded(server);
    server.instance = 'srv2';
    server.records = {};
    await device.signIn('bob');
    assert.deepEqual(server.weights('bob'), []);
  });
});
