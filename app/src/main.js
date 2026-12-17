// Hatly OTP bridge - server build.
// Same HTTP contract as the laptop bridge; no ngrok, no Windows launcher.
import { isAbsolute, join } from 'node:path';
import { mkdirSync, statSync } from 'node:fs';
import { openAuth } from './auth.js';
import { startSender } from './sender.js';
import { openStore } from './store.js';
import { createApi } from './api.js';

const env = process.env;
const at = () => new Date().toISOString();
const log = (outcome, extra = {}) => console.log(JSON.stringify({ at: at(), outcome, ...extra }));

function privateDir(dir) {
  if (!isAbsolute(dir)) throw new Error('state_dir_must_be_absolute');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((statSync(dir).mode & 0o077) !== 0) throw new Error('state_dir_not_private');
}

const HEX64 = /^[0-9a-f]{64}$/;

function main() {
  const dir = env.STATE_DIR || '/data';
  privateDir(dir);

  const port = Number(env.PORT || 8787);
  const host = env.HOST || '0.0.0.0';
  const mode = env.OTP_MODE === 'live' ? 'live' : 'test';
  const runtime = env.OTP_RUNTIME_MODE === 'pilot' ? 'pilot' : 'live';
  const pair = env.PAIR === '1';
  const testPhones = new Set((env.TEST_PHONES || '').split(',').map((x) => x.trim()).filter(Boolean));

  const secret = env.OTP_SHARED_SECRET ?? '';
  if (!HEX64.test(secret)) throw new Error('configure_shared_secret');
  for (const key of ['OTP_SIGNING_KEY', 'OTP_STATE_KEY']) {
    const value = env[key];
    if (value && !HEX64.test(value)) throw new Error('configure_shared_secret');
  }

  const primaryFile = join(dir, env.SESSION_FILE_PRIMARY || 'whatsapp.sqlite');
  const standbyFile = join(dir, env.SESSION_FILE_STANDBY || 'whatsapp-polish.sqlite');

  const authPrimary = openAuth(primaryFile);
  const authStandby = openAuth(standbyFile);
  const store = openStore(join(dir, 'otp.sqlite'));

  const primary = startSender({ label: 'saudi', auth: authPrimary, pair, log });
  const standby = startSender({ label: 'polish', auth: authStandby, pair, log });

  const usable = (s) => s.isConnected() && !s.isStopped();
  const service = {
    health() {
      const saudi = usable(primary), polish = usable(standby);
      const ok = saudi || (runtime !== 'pilot' && polish);
      return { ok, detail: { saudi, polish, mode, runtime } };
    },
    available() { return this.health().ok; },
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

  const { server, close } = createApi({ service, store, config: { secret }, log });
  const maintenance = setInterval(() => { try { store.cleanup(Date.now()); } catch { log('store_cleanup_failed'); } }, 60_000);
  maintenance.unref();

  server.on('error', (error) => { log('http_server_failed', { reason: String(error?.message ?? error).slice(0, 80) }); process.exit(1); });
  server.listen(port, host, () => log('http_listening', { port, host, mode, runtime }));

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
  const safe = new Set(['state_dir_must_be_absolute', 'state_dir_not_private', 'configure_shared_secret']);
  log(safe.has(error.message) ? error.message : 'startup_failed', safe.has(error.message) ? {} : { reason: String(error?.message ?? error).slice(0, 80) });
  process.exitCode = 1;
}
