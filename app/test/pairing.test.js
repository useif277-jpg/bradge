import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSender } from '../src/sender.js';

function fakeSocket({ code = 'ABCD-1234', reject = false } = {}) {
  const handlers = new Map();
  const sock = {
    ev: { on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); } },
    end: () => { sock.ended = true; },
    sendMessage: async () => ({ key: { id: 'M1' } }),
    requestPairingCode: async () => { if (reject) throw new Error('rejected'); return code; },
    emit: (name, payload) => { for (const fn of handlers.get(name) ?? []) fn(payload); },
  };
  return sock;
}

const stubAuth = () => ({ state: { creds: {}, keys: {} }, save() {}, close() {} });

test('a fresh slot with no session can still pair, and a qr event does not kill it', async () => {
  const logs = [];
  const log = (o, e = {}) => logs.push({ o, ...e });
  const sock = fakeSocket();
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log, socketFactory: () => sock });
  assert.equal(sender.isConnected(), false);
  assert.deepEqual(logs.map((l) => l.o), ['pairing_required']);

  const code = await sender.beginPairing('+966570785872');
  assert.equal(code, 'ABCD-1234');
  assert.deepEqual(logs.map((l) => l.o), ['pairing_required', 'pair_start', 'pair_socket_open', 'pair_code_requested']);

  // The QR event Baileys emits during a phone-number pairing must be ignored,
  // not treated as "this slot has no session, stop".
  sock.emit('connection.update', { qr: 'some-qr' });
  assert.equal(sender.isStopped(), false);

  sock.emit('connection.update', { connection: 'open' });
  assert.equal(sender.isConnected(), true);
  assert.equal(logs.filter((l) => l.o === 'whatsapp_connected').length, 1);
  sender.stop();
});

test('a stopped sender re-arms for pairing instead of answering sender_stopped', async () => {
  const logs = [];
  const sock = fakeSocket({ code: 'WXYZ-9876' });
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log: (o, e = {}) => logs.push({ o, ...e }), socketFactory: () => sock });
  // Pair first, so a socket actually exists, then go live and die terminally.
  await sender.beginPairing('+966570785872');
  sock.emit('connection.update', { connection: 'open' });
  sock.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal(sender.isStopped(), true);
  const code = await sender.beginPairing('+966570785872');
  assert.equal(code, 'WXYZ-9876');
  assert.equal(sender.isStopped(), false);
  sender.stop();
});

test('a refused pairing request surfaces as pairing_code_failed, not a hang', async () => {
  const logs = [];
  const sock = fakeSocket({ reject: true });
  const sender = startSender({ label: 'saudi', auth: stubAuth(), log: (o, e = {}) => logs.push({ o, ...e }), socketFactory: () => sock });
  await assert.rejects(() => sender.beginPairing('+966570785872'), /pairing_code_failed/);
  assert.ok(logs.some((l) => l.o === 'pair_failed' && l.reason === 'request_rejected'));
  sender.stop();
});
