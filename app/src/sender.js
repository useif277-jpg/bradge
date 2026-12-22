// One WhatsApp connection (one number) with reconnect, pairing by phone
// number, and ACK tracking. The bridge runs two of these.
import baileys, { DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const makeWASocketDefault = baileys?.default ?? baileys;
const logger = pino({ level: 'silent' });
const TERMINAL = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.connectionReplaced,
  DisconnectReason.badSession,
  DisconnectReason.multideviceMismatch,
]);

export function startSender({ label, auth, pair = false, log, ackMs = 3000, onInbound = null, socketFactory = makeWASocketDefault }) {
  let sock, timer, connected = false, stopped = false, retries = 0, pairPhone = null;
  const acks = new Map(); // message id -> resolve()
  let pairing = null; // pending pairing: { resolve, reject }

  function schedule(ms) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => connect(), ms);
  }

  const isRegistered = () => auth.state.creds?.registered === true;

  function connect({ phone = null } = {}) {
    if (stopped) return;
    if (phone) pairPhone = phone;
    // Nothing to run and nothing to pair: wait for a pair request.
    if (!pairPhone && !pair && !isRegistered()) {
      log('pairing_required', { sender: label });
      return;
    }
    // One socket at a time: never open a second writer on the same session file.
    try { sock?.end(undefined); } catch { /* already closed */ }

    let current;
    try {
      current = socketFactory({
        auth: auth.state,
        logger,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        emitOwnEvents: false,
        connectTimeoutMs: 20_000,
        defaultQueryTimeoutMs: 20_000,
        getMessage: async () => undefined,
      });
    } catch {
      log('pair_failed', { sender: label, reason: 'connect_failed' });
      if (pairing) { pairing.reject(new Error('pairing_code_failed')); pairing = null; return; }
      schedule(30_000);
      return;
    }
    sock = current;

    // Pairing by phone number. The code can only be requested once the noise
    // handshake is done and the server is offering a link, which is what the
    // qr event signals - calling it earlier fails with "Connection Closed".
    let codeRequested = false;
    const requestCode = () => {
      if (codeRequested) return;
      codeRequested = true;
      const pending = pairing;
      log('pair_socket_open', { sender: label });
      current.requestPairingCode(String(pairPhone).replace(/\D/g, '')).then((code) => {
        if (pairing === pending) pairing = null;
        log('pair_code_requested', { sender: label });
        pending?.resolve(code);
      }).catch((error) => {
        if (pairing === pending) pairing = null;
        const reason = String(error?.message ?? error).slice(0, 80);
        log('pair_failed', { sender: label, reason });
        pending?.reject(new Error('pairing_code_failed'));
      });
    };

    current.ev.on('creds.update', () => {
      if (sock !== current || stopped) return;
      try { auth.save(); } catch { log('session_save_failed', { sender: label }); }
    });

    current.ev.on('messages.update', (updates) => {
      for (const u of updates) {
        const id = u?.key?.id;
        const status = u?.update?.status;
        if (!id || status == null) continue;
        if (status >= 2 && acks.has(id)) { acks.get(id)(); acks.delete(id); }
      }
    });

    // Inbound messages: the only thing this bridge reads. Used by
    // "تحقق بواتساب" — the sender's number in the payload is what verifies the
    // account, so the text and the remote JID are handed over untouched.
    current.ev.on('messages.upsert', async (payload) => {
      const jidSuffix = (jid) => {
        if (typeof jid !== 'string') return '';
        const at = jid.lastIndexOf('@');
        return at < 0 ? '' : jid.slice(at);
      };
      for (const m of payload?.messages ?? []) {
        const remote = typeof m?.key?.remoteJid === 'string' ? m.key.remoteJid : '';
        const remoteAlt = typeof m?.key?.remoteJidAlt === 'string' ? m.key.remoteJidAlt : '';
        const suffix = jidSuffix(remote);
        const altSuffix = jidSuffix(remoteAlt);
        const skip = (reason) => log('inbound_skip', { reason, jid_suffix: suffix, alt_suffix: altSuffix });

        if (sock !== current || stopped) { skip('stale_socket'); continue; }
        if (payload?.type !== 'notify') { skip('not_notify'); continue; }
        if (m?.key?.fromMe) { skip('from_me'); continue; }
        if (!remote.endsWith('@s.whatsapp.net') && !remote.endsWith('@lid')) {
          skip('unsupported_jid');
          continue;
        }

        // Baileys may address a message by LID and put its phone JID in remoteJidAlt.
        // A PN message can have a LID alternate, so only use the alternate when it is PN.
        let phoneJid = remoteAlt.endsWith('@s.whatsapp.net')
          ? remoteAlt
          : remote.endsWith('@s.whatsapp.net') ? remote : '';
        if (!phoneJid && remote.endsWith('@lid')) {
          let mappedPN;
          try {
            mappedPN = await current.signalRepository?.lidMapping?.getPNForLID?.(remote);
          } catch {
            skip('lid_mapping_lookup_failed');
            continue;
          }
          if (!mappedPN) { skip('lid_mapping_missing'); continue; }
          if (!mappedPN.endsWith('@s.whatsapp.net')) { skip('lid_mapping_invalid'); continue; }
          phoneJid = mappedPN;
        }
        if (!phoneJid) { skip('missing_phone_jid'); continue; }

        try {
          const msg = m?.message ?? {};
          const text = msg.conversation ?? msg.extendedTextMessage?.text ?? msg.buttonsResponseMessage?.selectedButtonId ?? '';
          if (!text) { skip('no_text'); continue; }
          const from = phoneJid.split('@')[0].split(':')[0];
          Promise.resolve(onInbound?.({ from, text, id: m.key.id, sender: label }))
            .catch(() => skip('handler_rejected'));
        } catch {
          skip('parse_error'); // Never include message text or full JIDs in logs.
        }
      }
    });

    current.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
      if (sock !== current || stopped) return;
      if (qr) {
        // The handshake is done: this is the moment to ask for a pairing code.
        if (pairPhone) { requestCode(); return; }
        if (!pair) { log('pairing_required', { sender: label }); stop(); return; }
        console.log(`[${label}] scan in WhatsApp > Settings > Linked devices > Link a device:`);
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') {
        connected = true;
        codeRequested = true;
        retries = 0;
        pairPhone = null;
        log('whatsapp_connected', { sender: label });
        try { auth.save(); } catch { /* retried on next creds.update */ }
      }
      if (connection === 'close') {
        connected = false;
        const status = lastDisconnect?.error?.output?.statusCode;
        if (TERMINAL.has(status)) {
          log('session_stopped', { sender: label, status: status ?? null });
          stop();
          return;
        }
        log('disconnected', { sender: label, status: status ?? null });
        schedule(status === DisconnectReason.restartRequired ? 300 : Math.min(60_000, 1000 * 2 ** Math.min(retries++, 6)));
      }
    });
  }

  function stop() {
    stopped = true;
    connected = false;
    clearTimeout(timer);
    const current = sock;
    sock = undefined;
    try { current?.end(undefined); } catch { /* already closed */ }
    for (const resolve of acks.values()) resolve();
    acks.clear();
  }

  connect();

  return {
    label,
    beginPairing(phone) {
      if (connected) return Promise.reject(new Error('already_paired'));
      // An impatient reload supersedes the earlier attempt: the old socket is
      // closed in connect() before the new one opens.
      if (pairing) { pairing.reject(new Error('pairing_superseded')); pairing = null; }
      // A sender that gave up because it had no session must be re-armable:
      // a fresh slot has nothing to stop, only something to start.
      stopped = false;
      log('pair_start', { sender: label });
      return new Promise((resolve, reject) => {
        pairing = { resolve, reject };
        const guard = setTimeout(() => {
          if (pairing) { log('pair_failed', { sender: label, reason: 'timeout' }); pairing.reject(new Error('pairing_timeout')); pairing = null; }
        }, 60_000);
        guard.unref?.();
        connect({ phone });
      });
    },
    isConnected: () => connected && !stopped,
    isStopped: () => stopped,
    async send(phone, text) {
      const current = sock;
      if (!connected || !current) throw new Error('not_connected');
      const jid = `${phone.replace(/^\+/, '')}@s.whatsapp.net`;
      const result = await current.sendMessage(jid, { text });
      const id = result?.key?.id;
      if (!id) throw new Error('send_not_submitted');
      const acked = await new Promise((resolve) => {
        acks.set(id, () => resolve(true));
        setTimeout(() => { acks.delete(id); resolve(false); }, ackMs).unref?.();
      });
      return { id, acked };
    },
    stop,
  };
}
