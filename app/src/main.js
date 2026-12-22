// Hatly OTP bridge - server build.
// Same HTTP contract as the laptop bridge; no ngrok, no Windows launcher.
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openAuth } from './auth.js';
import { prepareStateDir } from './state.js';
import { startSender } from './sender.js';
import { openStore } from './store.js';
import { createApi } from './api.js';

const env = process.env;
const at = () => new Date().toISOString();
const log = (outcome, extra = {}) => console.log(JSON.stringify({ at: at(), outcome, ...extra }));

function main() {
  const dir = env.STATE_DIR || '/data';
  prepareStateDir(dir, log);

  const port = Number(env.PORT || 8787);
  const host = env.HOST || '0.0.0.0';
  const mode = env.OTP_MODE === 'live' ? 'live' : 'test';
  const runtime = env.OTP_RUNTIME_MODE === 'pilot' ? 'pilot' : 'live';
  const pair = env.PAIR === '1';
  const testPhones = new Set((env.TEST_PHONES || '').split(',').map((x) => x.trim()).filter(Boolean));

  // The shared secret is compared byte for byte against what Supabase holds,
  // so it is opaque: no length or format rule. The other two keys are not used
  // by this build; if they are set, only a sane minimum length is enforced.
  const secret = env.OTP_SHARED_SECRET ?? '';
  if (secret.length < 8) throw new Error('configure_shared_secret');
  for (const key of ['OTP_SIGNING_KEY', 'OTP_STATE_KEY']) {
    const value = env[key];
    if (value && value.length < 32) throw new Error('configure_shared_secret');
  }

  const primaryFile = join(dir, env.SESSION_FILE_PRIMARY || 'whatsapp.sqlite');
  const standbyFile = join(dir, env.SESSION_FILE_STANDBY || 'whatsapp-polish.sqlite');

  const authPrimary = openAuth(primaryFile);
  const authStandby = openAuth(standbyFile);
  const store = openStore(join(dir, 'otp.sqlite'));

  // --- inbound verification -------------------------------------------------
  // "تحقق بواتساب": a person sends a message containing their attempt token to
  // the linked number. This bridge only remembers that the message arrived and
  // from which number; it holds no Supabase credentials and writes nothing.
  // Supabase asks (GET /inbound) when the app polls, and decides.
  const inbound = [];
  const INBOUND_MAX = 200;
  function onInbound({ from, text, sender }) {
    inbound.push({ from, text: String(text || '').slice(0, 200), at: Date.now(), sender });
    while (inbound.length > INBOUND_MAX) inbound.shift();
    log('inbound_seen', { sender });
  }

  const primary = startSender({ label: 'saudi', auth: authPrimary, pair, log, onInbound });
  const standby = startSender({ label: 'polish', auth: authStandby, pair, log, onInbound });

  const usable = (s) => s.isConnected() && !s.isStopped();
  const service = {
    health() {
      const saudi = usable(primary), polish = usable(standby);
      const ok = saudi || (runtime !== 'pilot' && polish);
      return { ok, detail: { saudi, polish, mode, runtime } };
    },
    // Newest first. A number matches on its last 9 digits so a leading 0 or a
    // country code in either direction does not lose the message.
    inbound(phone, sinceMs) {
      const digits = String(phone).replace(/\D/g, '').slice(-9);
      return inbound
        .filter((m) => m.at >= (sinceMs || 0) && String(m.from).replace(/\D/g, '').endsWith(digits))
        .sort((a, b) => b.at - a.at);
    },
    available() { return this.health().ok; },
    async pair(slot, phone) {
      const sender = slot === 'polish' ? standby : primary;
      const code = await sender.beginPairing(phone);
      return code;
    },
    async send(to, text) {
      if (mode === 'test' && !testPhones.has(to)) {
        const error = new Error('not_allowed');
        error.status = 403;
        throw error;
      }
      const order = [];
      if (usable(primary)) order.push(primary);
      if (runtime !== 'pilot' && usable(standby)) order.push(standby);
      if (!order.length) throw new Error('not_connected');
      let lastError;
      for (const sender of order) {
        try {
          const result = await sender.send(to, text);
          return { ...result, sender: sender.label };
        } catch (error) {
          lastError = error;
          log('sender_failed', { sender: sender.label, reason: String(error?.message ?? error).slice(0, 60) });
          if (String(error?.message) === 'send_not_submitted') throw error;
        }
      }
      throw lastError ?? new Error('not_connected');
    },
  };

  // A short token printed once per boot lets a browser open the pairing page
  // without anyone typing the shared secret into a phone.
  const pairToken = randomBytes(4).toString('hex');
  const pairPhones = { saudi: env.PAIR_PHONE_SAUDI || '', polish: env.PAIR_PHONE_POLISH || '' };
  const { server, close } = createApi({ service, store, config: { secret, pairToken, pairPhones }, log });
  const maintenance = setInterval(() => { try { store.cleanup(Date.now()); } catch { log('store_cleanup_failed'); } }, 60_000);
  maintenance.unref();

  server.on('error', (error) => { log('http_server_failed', { reason: String(error?.message ?? error).slice(0, 80) }); process.exit(1); });
  server.listen(port, host, () => {
    log('http_listening', { port, host, mode, runtime });
    const page = '/pair?token=' + pairToken + '&slot=saudi' + (pairPhones.saudi ? '&phone=' + encodeURIComponent(pairPhones.saudi) : '');
    log('pair_token', { token: pairToken, page });
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(maintenance);
    const deadline = setTimeout(() => process.exit(1), 20_000);
    deadline.unref();
    primary.stop(); standby.stop();
    await close();
    store.close(); authPrimary.close(); authStandby.close();
    log('stopped');
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  main();
} catch (error) {
  const safe = new Set(['state_dir_must_be_absolute', 'configure_shared_secret']);
  log(safe.has(error.message) ? error.message : 'startup_failed', safe.has(error.message) ? {} : { reason: String(error?.message ?? error).slice(0, 80) });
  process.exitCode = 1;
}
