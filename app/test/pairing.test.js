import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSender } from '../src/sender.js';

function fakeSocket({ code = 'ABCD-1234', reject = null } = {}) {
  const handlers = new Map();
  const calls = [];
  const sock = {
    calls,
    ev: { on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); } },
    end: () => { sock.ended = true; },
    sendMessage: async () => ({ key: { id: 'M1' } }),
    requestPairingCode: async (phone) => {
      calls.push(phone);
      if (reject) throw new Error(reject);
      return code;
    },
    emit: (name, payload) => { for (const fn of handlers.get(name) ?? []) fn(payload); },
  };
  return sock;
}

const stubAuth = (creds = {}) => ({ state: { creds: { ...creds }, keys: {} }, save() {}, close() {} });

test('pairing waits for the handshake (qr) before asking for a code, and sends digits only', async () => {
  const logs = [];
  const sock = fakeSocket();
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log: (o, e = {}) => logs.push({ o, ...e }), socketFactory: () => sock });
  assert.equal(sender.isConnected(), false);
  assert.deepEqual(logs.map((l) => l.o), ['pairing_required']);

  const pending = sender.beginPairing('+966570785872');
  assert.deepEqual(sock.calls, [], 'no pairing call before the handshake');
  sock.emit('connection.update', { qr: 'qr-string' });
  const code = await pending;
  assert.equal(code, 'ABCD-1234');
  assert.deepEqual(sock.calls, ['966570785872'], 'the + must be stripped');
  assert.deepEqual(logs.map((l) => l.o), ['pairing_required', 'pair_start', 'pair_socket_open', 'pair_code_requested']);

  // A second qr event must not request a second code.
  sock.emit('connection.update', { qr: 'qr-again' });
  assert.equal(sock.calls.length, 1);

  sock.emit('connection.update', { connection: 'open' });
  assert.equal(sender.isConnected(), true);
  sender.stop();
});

test('a qr event while pairing never stops the sender', async () => {
  const sock = fakeSocket();
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log: () => {}, socketFactory: () => sock });
  const pending = sender.beginPairing('+966570785872');
  sock.emit('connection.update', { qr: 'x' });
  await pending;
  assert.equal(sender.isStopped(), false);
  sender.stop();
});

test('a terminally stopped sender re-arms on a pair request', async () => {
  const logs = [];
  const sock = fakeSocket({ code: 'WXYZ-9876' });
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log: (o, e = {}) => logs.push({ o, ...e }), socketFactory: () => sock });
  const first = sender.beginPairing('+966570785872');
  sock.emit('connection.update', { qr: 'x' });
  await first;
  sock.emit('connection.update', { connection: 'open' });
  sock.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal(sender.isStopped(), true);

  const second = sender.beginPairing('+966570785872');
  sock.emit('connection.update', { qr: 'y' });
  assert.equal(await second, 'WXYZ-9876');
  assert.equal(sender.isStopped(), false);
  sender.stop();
});

test('a refused pairing surfaces as pairing_code_failed with the real reason', async () => {
  const logs = [];
  const sock = fakeSocket({ reject: 'rate-overlimit' });
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log: (o, e = {}) => logs.push({ o, ...e }), socketFactory: () => sock });
  const pending = sender.beginPairing('+966570785872');
  sock.emit('connection.update', { qr: 'x' });
  await assert.rejects(() => pending, /pairing_code_failed/);
  assert.ok(logs.some((l) => l.o === 'pair_failed' && l.reason === 'rate-overlimit'));
  sender.stop();
});

test('a half-paired creds file (me set, not registered) does not try to log in', () => {
  const logs = [];
  const sock = fakeSocket();
  startSender({ label: 'saudi', auth: stubAuth({ me: { id: 'x@s.whatsapp.net' }, registered: false }), log: (o) => logs.push(o), socketFactory: () => sock });
  assert.deepEqual(logs, ['pairing_required']);
});
