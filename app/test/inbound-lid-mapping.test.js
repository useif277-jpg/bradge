import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSender } from '../src/sender.js';

function makeSocket(mappedPN) {
  const handlers = new Map();
  return {
    ev: {
      on(name, fn) {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(fn);
      },
    },
    signalRepository: {
      lidMapping: { getPNForLID: async () => mappedPN },
    },
    end() {},
    async emit(name, payload) {
      await Promise.all((handlers.get(name) ?? []).map((fn) => fn(payload)));
    },
  };
}

function start(socket, { logs, inbound }) {
  return startSender({
    label: 'saudi',
    auth: { state: { creds: { registered: true }, keys: {} }, save() {} },
    log: (event, fields = {}) => logs.push({ event, ...fields }),
    onInbound: (message) => inbound.push(message),
    socketFactory: () => socket,
  });
}

const lidMessage = {
  type: 'notify',
  messages: [{
    key: { remoteJid: 'opaque-user@lid', remoteJidAlt: 'opaque-user@lid', id: 'MSG1' },
    message: { conversation: '123456' },
  }],
};

test('resolves a LID sender through Baileys when no PN alternate is present', async () => {
  const socket = makeSocket('966555123456:1@s.whatsapp.net');
  const logs = [];
  const inbound = [];
  const sender = start(socket, { logs, inbound });

  await socket.emit('messages.upsert', lidMessage);

  assert.deepEqual(inbound, [{ from: '966555123456', text: '123456', id: 'MSG1', sender: 'saudi' }]);
  assert.deepEqual(logs, []);
  assert.equal(JSON.stringify(logs).includes('966555123456'), false);
  sender.stop();
});

test('logs a missing LID mapping separately without logging an identifier', async () => {
  const socket = makeSocket(null);
  const logs = [];
  const inbound = [];
  const sender = start(socket, { logs, inbound });

  await socket.emit('messages.upsert', lidMessage);

  assert.deepEqual(inbound, []);
  assert.deepEqual(logs, [{ event: 'inbound_skip', reason: 'lid_mapping_missing', jid_suffix: '@lid', alt_suffix: '@lid' }]);
  assert.equal(JSON.stringify(logs).includes('opaque-user'), false);
  sender.stop();
});
