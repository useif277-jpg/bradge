import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../src/api.js';
import { openStore } from '../src/store.js';

const SECRET = 'a'.repeat(64);

function start(service) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
  const store = openStore(join(dir, 'otp.sqlite'));
  const { server } = createApi({ service, store, config: { secret: SECRET }, log: () => {} });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, close: () => new Promise((r) => server.close(r)).then(() => { store.close(); rmSync(dir, { recursive: true, force: true }); }) });
  }));
}

const ok = { health: () => ({ ok: true, detail: { saudi: true } }), available: () => true, send: async () => ({ id: 'MSG1', acked: true, sender: 'saudi' }) };
const post = (base, body, headers = {}) => fetch(`${base}/send`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('health up and down', async () => {
  const up = await start(ok);
  let res = await fetch(`${up.base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, bridge: 'up', detail: { saudi: true } });
  await up.close();

  const down = await start({ ...ok, health: () => ({ ok: false, detail: { saudi: false } }), available: () => false });
  res = await fetch(`${down.base}/health`);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).bridge, 'down');
  await down.close();
});

test('send requires the secret, then sends once', async () => {
  const b = await start(ok);
  const body = { to: '+201012345678', code: '123456', text: 'code 123456' };
  assert.equal((await post(b.base, body)).status, 401);
  const res = await post(b.base, body, { 'x-bridge-secret': SECRET });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).message_id, 'MSG1');
  await b.close();
});

test('bearer header works and extra headers are tolerated', async () => {
  const b = await start(ok);
  const res = await post(b.base, { to: '+201012345678', code: '123456', text: 'x' }, {
    authorization: `Bearer ${SECRET}`, apikey: 'anon-key', 'x-extra': '1',
  });
  assert.equal(res.status, 200);
  await b.close();
});

test('duplicate code is not sent twice, second number is spaced', async () => {
  const b = await start(ok);
  const h = { 'x-bridge-secret': SECRET };
  const first = await post(b.base, { to: '+201012345678', code: '123456', text: 'x' }, h);
  assert.equal(first.status, 200);
  const dup = await post(b.base, { to: '+201012345678', code: '123456', text: 'x' }, h);
  assert.equal(dup.status, 200);
  assert.equal((await dup.json()).duplicate, true);
  const other = await post(b.base, { to: '+201099999999', code: '654321', text: 'x' }, h);
  assert.equal(other.status, 429);
  assert.equal((await other.json()).error, 'rate_limited');
  await b.close();
});

test('unacked send reports still_sending with 504', async () => {
  const b = await start({ ...ok, send: async () => ({ id: 'MSG2', acked: false, sender: 'saudi' }) });
  const res = await post(b.base, { to: '+201012345678', code: '111111', text: 'x' }, { 'x-bridge-secret': SECRET });
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error, 'still_sending');
  await b.close();
});

test('no sender connected is 503, bad input is 400', async () => {
  const b = await start({ ...ok, available: () => false, send: async () => { throw new Error('not_connected'); } });
  const h = { 'x-bridge-secret': SECRET };
  assert.equal((await post(b.base, { to: '+201012345678', code: '111111', text: 'x' }, h)).status, 503);
  assert.equal((await post(b.base, { to: 'nope', code: '111111', text: 'x' }, h)).status, 400);
  assert.equal((await post(b.base, { to: '+201012345678', code: '11', text: 'x' }, h)).status, 400);
  await b.close();
});

test('state dir: widens nothing, warns instead of refusing on a root-owned volume', async () => {
  const { prepareStateDir } = await import('../src/state.js');
  const logs = [];
  const log = (outcome, extra) => logs.push({ outcome, ...extra });
  // A Railway-style volume: exists, mode 0755, chmod succeeds (container is root).
  const dir = mkdtempSync(join(tmpdir(), 'vol-'));
  const { chmodSync } = await import('node:fs');
  chmodSync(dir, 0o755);
  prepareStateDir(dir, log);
  assert.equal(logs.length, 0);
  assert.equal((await import('node:fs')).statSync(dir).mode & 0o777, 0o700);
  rmSync(dir, { recursive: true, force: true });

  // chmod refused (non-root, foreign mount): warn, do not throw.
  const logs2 = [];
  prepareStateDir('/tmp', (o, e) => logs2.push({ o, ...e }), {
    mkdir: () => {},
    stat: () => ({ mode: 0o40755 }),
    chmod: () => { throw new Error('EPERM'); },
  });
  assert.deepEqual(logs2.map((l) => l.o), ['state_dir_chmod_failed', 'state_dir_not_private']);
});

test('pair: secret required, code returned, bad input refused', async () => {
  const paired = [];
  const b = await start({ ...ok, pair: async (slot, phone) => { paired.push([slot, phone]); return 'ABCD-1234'; } });
  const url = `${b.base}/pair`;
  const post2 = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post2({ slot: 'saudi', phone: '+966570785872' })).status, 401);
  const res = await post2({ slot: 'saudi', phone: '+966570785872' }, { 'x-bridge-secret': SECRET });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.code, 'ABCD-1234');
  assert.equal(body.slot, 'saudi');
  assert.deepEqual(paired, [['saudi', '+966570785872']]);
  assert.equal((await post2({ slot: 'nope', phone: '+966570785872' }, { 'x-bridge-secret': SECRET })).status, 400);
  assert.equal((await post2({ slot: 'polish', phone: 'not-a-phone' }, { 'x-bridge-secret': SECRET })).status, 400);
  await b.close();

  const c = await start({ ...ok, pair: async () => { throw new Error('already_paired'); } });
  const res2 = await fetch(`${c.base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-secret': SECRET }, body: JSON.stringify({ slot: 'saudi', phone: '+966570785872' }) });
  assert.equal(res2.status, 409);
  await c.close();
});

test('pair page: token guards it, code rendered, missing phone refused', async () => {
  const { createApi } = await import('../src/api.js');
  const { openStore } = await import('../src/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'pair-'));
  const store = openStore(join(dir, 'o.sqlite'));
  const service = { ...ok, pair: async () => 'WXYZ-9876' };
  const { server } = createApi({ service, store, config: { secret: SECRET, pairToken: 'deadbeef', pairPhones: { saudi: '' } }, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/pair?slot=saudi&phone=%2B966570785872`)).status, 401);
  assert.equal((await fetch(`${base}/pair?token=wrong&slot=saudi&phone=%2B966570785872`)).status, 401);
  const res = await fetch(`${base}/pair?token=deadbeef&slot=saudi&phone=%2B966570785872`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /WXYZ 9876/);
  assert.equal((await fetch(`${base}/pair?token=deadbeef&slot=saudi`)).status, 400);
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
