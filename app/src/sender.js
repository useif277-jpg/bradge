// One WhatsApp connection (one number) with reconnect, pairing and ACK
// tracking. The bridge runs two of these: Saudi primary, Polish standby.
import baileys, { DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const makeWASocket = baileys?.default ?? baileys;
const logger = pino({ level: 'silent' });
const TERMINAL = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.connectionReplaced,
  DisconnectReason.badSession,
  DisconnectReason.multideviceMismatch,
]);

export function startSender({ label, auth, pair = false, log, ackMs = 3000 }) {
  let sock, timer, connected = false, stopping = false, retries = 0;
  const acks = new Map(); // message id -> resolve()

  function schedule(ms) {
    if (stopping) return;
    clearTimeout(timer);
    timer = setTimeout(connect, ms);
  }

  function connect() {
    if (stopping) return;
    if (!pair && !auth.state.creds?.me) {
      log('pairing_required', { sender: label });
      return;
    }
    let current;
    try {
      current = makeWASocket({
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
      log('connect_failed', { sender: label });
      schedule(30_000);
      return;
    }
    sock = current;

    current.ev.on('creds.update', () => {
      if (sock !== current || stopping) return;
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

    current.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
      if (sock !== current || stopping) return;
      if (qr) {
        if (!pair) { log('pairing_required', { sender: label }); stop(); return; }
        console.log(`[${label}] scan in WhatsApp > Settings > Linked devices > Link a device:`);
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') {
        connected = true;
        retries = 0;
        log('whatsapp_connected', { sender: label });
        if (pair) { try { auth.save(); } catch { /* retried on next creds.update */ } }
      }
      if (connection === 'close') {
        connected = false;
        const status = lastDisconnect?.error?.output?.statusCode;
        if (TERMINAL.has(status)) { log('session_stopped', { sender: label, status: status ?? null }); stop(); return; }
        log('disconnected', { sender: label, status: status ?? null });
        schedule(status === DisconnectReason.restartRequired ? 300 : Math.min(60_000, 1000 * 2 ** Math.min(retries++, 6)));
      }
    });
  }

  function stop() {
    if (stopping) return;
    stopping = true;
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
    isConnected: () => connected && !stopping,
    isStopped: () => stopping,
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
