// HTTP surface the phone-verify function expects:
//   GET  /health  -> 200 when a sender can send, 503 when not
//   POST /send    -> 200 {ok:true,message_id} | 504 {error:"still_sending"} | 429 | 503 | 401
// The shared secret arrives as x-bridge-secret and as Authorization: Bearer.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const PHONE = /^\+[1-9][0-9]{7,14}$/;
const sha = (s) => createHash('sha256').update(String(s)).digest();
const equalSecret = (a, b) => a.length === b.length && timingSafeEqual(a, b);

async function readJson(req, maxBytes = 4096) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('too_large');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
  return body;
}

export function createApi({ service, store, config, log, clock = Date.now }) {
  const secretHash = sha(config.secret);
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, async (req, res) => {
    const reply = (status, body, retryAfter) => {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
      if (retryAfter) headers['retry-after'] = String(retryAfter);
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    };
    const path = (req.url || '').split('?')[0];

    if ((req.method === 'GET' || req.method === 'HEAD') && path === '/health') {
      const h = service.health();
      return reply(h.ok ? 200 : 503, { ok: h.ok, bridge: h.ok ? 'up' : 'down', detail: h.detail ?? null });
    }

    if (req.method !== 'POST' || path !== '/send') return reply(404, { ok: false, error: 'not_found' });

    const supplied = req.headers['x-bridge-secret']
      ?? (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
        ? req.headers.authorization.slice(7) : '');
    if (typeof supplied !== 'string' || !equalSecret(sha(supplied), secretHash)) {
      log('unauthorized');
      return reply(401, { ok: false, error: 'unauthorized' });
    }

    let body;
    try { body = await readJson(req); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
    const to = typeof body.to === 'string' ? body.to.trim() : '';
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const text = typeof body.text === 'string' ? body.text : '';
    if (!PHONE.test(to) || !/^\d{6}$/.test(code) || text.length === 0 || text.length > 1000) {
      return reply(400, { ok: false, error: 'invalid_input' });
    }

    if (!service.available()) return reply(503, { ok: false, error: 'bridge_unavailable' });

    const now = clock();
    const id = randomUUID();
    const reserved = store.reserve({ phone: to, code, id, now });
    if (reserved.duplicate) return reply(200, { ok: true, message_id: reserved.duplicate, duplicate: true });
    if (reserved.wait) return reply(429, { ok: false, error: 'rate_limited' }, reserved.wait);

    try {
      const sent = await service.send(to, text);
      if (sent.id) store.setSender(id, sent.sender ?? null);
      if (sent.acked) { store.acked(id); return reply(200, { ok: true, message_id: sent.id, sender: sent.sender ?? null }); }
      // Submitted but WhatsApp has not acknowledged it yet: the code may still
      // land, so the caller must not issue a second one.
      return reply(504, { ok: false, error: 'still_sending', message_id: sent.id ?? null, sender: sent.sender ?? null });
    } catch (error) {
      log('send_failed', { reason: String(error?.message ?? error).slice(0, 80) });
      if (String(error?.message) === 'not_connected') return reply(503, { ok: false, error: 'bridge_unavailable' });
      return reply(502, { ok: false, error: 'send_failed' });
    }
  });
  server.maxConnections = 64;
  return { server, close: () => new Promise((r) => server.close(r)) };
}
