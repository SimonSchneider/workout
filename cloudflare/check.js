// Checks the built Worker by running it here, with Cloudflare's own runtime:
// signing up and in with a passkey, syncing, and keeping the data over a
// restart. Needs `npm run build` first. The rest is covered by the Go tests, as
// it is the same code.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dirname;
const data = mkdtempSync(join(tmpdir(), 'workout-check-'));

const freePort = () =>
  new Promise((ok) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });
const port = await freePort();
const oidcPort = await freePort();
const origin = `http://localhost:${port}`;

// ---- processes ---------------------------------------------------------

const running = new Set();
function run(command, args, options) {
  // A group of its own, as wrangler starts other processes.
  const child = spawn(command, args, { cwd: here, stdio: ['ignore', 'pipe', 'pipe'], detached: true, ...options });
  child.log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (child.log += d));
  running.add(child);
  child.ended = new Promise((ok) => child.on('exit', ok));
  child.stop = async () => {
    if (!running.delete(child)) return;
    if (child.exitCode === null) process.kill(-child.pid, 'SIGTERM');
    await child.ended;
  };
  return child;
}

async function startWorker(vars) {
  const worker = run('node_modules/.bin/wrangler', [
    'dev', '--port', port, '--inspector-port', '0', '--persist-to', data, '--show-interactive-dev-session=false',
    ...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`]),
  ]);
  for (let i = 0; i < 300; i++) {
    if (worker.exitCode !== null) break;
    const res = await fetch(origin).catch(() => null);
    if (res?.ok) return worker;
    await new Promise((ok) => setTimeout(ok, 200));
  }
  throw new Error(`The Worker didn't start:\n${worker.log}`);
}

// ---- a browser with a passkey ------------------------------------------

const sha256 = (d) => createHash('sha256').update(d).digest();

function browser() {
  const cookies = new Map();
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = randomBytes(16);
  const b64 = (d) => Buffer.from(d).toString('base64url');
  const clientData = (type, challenge) => JSON.stringify({ type, challenge, origin, crossOrigin: false });
  const header = (flags) => Buffer.concat([sha256('localhost'), Buffer.from([flags, 0, 0, 0, 0])]);

  const self = {
    async request(method, path, body) {
      const res = await fetch(new URL(path, origin), {
        method,
        redirect: 'manual',
        headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
        body: body && JSON.stringify(body),
      });
      for (const line of res.headers.getSetCookie()) {
        const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
        if (value) cookies.set(name, value);
        else cookies.delete(name);
      }
      const text = await res.text();
      return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
    },
    async create(by) {
      const asked = await self.request('POST', '/auth/passkeys/challenge', by);
      if (asked.status !== 200) return asked;
      const length = Buffer.from([0, id.length]);
      return self.request('POST', '/auth/passkeys', {
        id: b64(id),
        clientData: b64(clientData('webauthn.create', asked.json().challenge)),
        authenticatorData: b64(Buffer.concat([header(1 | 4 | 64), Buffer.alloc(16), length, id])),
        publicKey: b64(publicKey.export({ type: 'spki', format: 'der' })),
        name: 'Test',
      });
    },
    async signIn() {
      const { challenge } = (await self.request('POST', '/auth/signin/challenge', {})).json();
      const client = clientData('webauthn.get', challenge);
      const auth = header(1 | 4);
      return self.request('POST', '/auth/signin', {
        id: b64(id),
        clientData: b64(client),
        authenticatorData: b64(auth),
        signature: b64(sign('sha256', Buffer.concat([auth, sha256(client)]), privateKey)),
        user: '',
      });
    },
    sync: (scope, cursor, records = []) => self.request('POST', '/api/sync', { scope, cursor, records }),
  };
  return self;
}

// ---- the checks --------------------------------------------------------

const set = (id, weight, updatedAt = Date.now() + 0.5) => ({ id, type: 'set', updatedAt, deleted: false, weight });

try {
  let worker = await startWorker({});
  const sam = browser();

  const index = await sam.request('GET', '/');
  assert.match(index.text, /src\/app\.js/);
  const icon = await fetch(`${origin}/icon-192.png`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const again = await fetch(origin, { headers: { 'if-none-match': index.headers.get('etag') } });
  assert.equal(again.status, 304);
  assert.equal((await sam.request('GET', '/worker.js')).status, 404);
  assert.equal((await sam.sync('', 0)).status, 401);
  console.log('ok  serves the app');

  assert.equal((await sam.create({ signUp: true, name: 'Sam' })).status, 200);
  console.log('ok  creates an account');

  const asked = await sam.sync('', 0);
  assert.equal(asked.status, 409);
  const { scope } = asked.json();
  const many = Array.from({ length: 1200 }, (_, i) => set(`s${i}`, i / 2));
  let got = await sam.sync(scope, 0, many);
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json().records.length, 1000);
  assert.equal(got.json().more, true);
  got = await sam.sync(scope, got.json().cursor);
  assert.deepEqual(got.json().records.at(-1), many.at(-1));
  // An older change is ignored, and a transaction leaves nothing half done.
  await sam.sync(scope, 1200, [set('s0', 999, 1)]);
  assert.equal((await sam.sync(scope, 0)).json().records[0].weight, 0);
  const both = await Promise.all([sam.sync(scope, 1200, [set('a', 1)]), sam.sync(scope, 1200, [set('b', 2)])]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  console.log('ok  syncs');

  const kim = browser();
  assert.equal((await kim.create({ signUp: true, name: 'Kim' })).status, 200);
  const kims = (await kim.sync('', 0)).json().scope;
  assert.deepEqual((await kim.sync(kims, 0)).json().records, []);
  assert.equal((await kim.sync(scope, 0)).status, 409);
  console.log('ok  keeps the workouts of a second account apart');

  const { token } = (await sam.request('POST', '/auth/backup-tokens')).json();
  const backup = await fetch(`${origin}/api/backup`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(backup.status, 200);
  assert.equal((await backup.json()).records.length, 1202);
  assert.equal((await fetch(`${origin}/api/backup`)).status, 401);
  console.log('ok  hands out a backup');

  await worker.stop();
  worker = await startWorker({ WORKOUT_RECOVER: 'Sam', WORKOUT_SIGNUP: 'invite' });
  assert.equal((await browser().create({ signUp: true, name: 'Eve' })).status, 422, 'sign-up is closed');
  assert.equal((await sam.sync(scope, 1200)).json().records.length, 2, 'the session and data are kept');
  await sam.request('POST', '/auth/logout');
  assert.equal((await sam.sync(scope, 0)).status, 401);
  assert.equal((await sam.signIn()).status, 200);
  assert.equal((await sam.sync(scope, 1200)).status, 200);
  assert.match(worker.log, /auth\/link#\S+/, 'the recovery link is in the logs');
  const phone = browser();
  assert.equal((await phone.create({ link: worker.log.match(/auth\/link#(\S+)/)[1] })).status, 200);
  assert.equal((await phone.sync(scope, 1200)).status, 200);
  console.log('ok  keeps everything over a restart, signs in again and recovers');

  await worker.stop();
  run('node', ['../tools/fake-oidc.js'], { env: { ...process.env, PORT: oidcPort } });
  worker = await startWorker({ WORKOUT_OIDC_ISSUER: `http://localhost:${oidcPort}`, WORKOUT_OIDC_CLIENT_ID: 'workout' });
  const dev = browser();
  const login = await dev.request('GET', '/auth/login');
  assert.equal(login.status, 302, login.text);
  const approved = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const callback = await dev.request('GET', approved.headers.get('location'));
  assert.equal(callback.status, 302, callback.text);
  assert.equal((await dev.sync('', 0)).status, 409);
  console.log('ok  signs in through a provider');
} finally {
  await Promise.all([...running].map((child) => child.stop()));
  rmSync(data, { recursive: true, force: true });
}
