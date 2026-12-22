// HTTP surface the phone-verify function expects:
//   GET  /health  -> 200 when a sender can send, 503 when not
//   POST /send    -> 200 {ok:true,message_id} | 504 {error:"still_sending"} | 429 | 503 | 401
//   POST /pair    -> 200 {ok:true,code} : WhatsApp pairing code for a slot
//   GET  /pair?token=&slot=&phone= -> the same, for a browser (token is
//        printed in the deploy log at boot, so no secret has to be typed)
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

    if (req.method === 'GET' && path === '/pair') {
      const url = new URL(req.url, 'http://local');
      const token = url.searchParams.get('token') ?? '';
      if (!config.pairToken || token !== config.pairToken) return reply(401, { ok: false, error: 'unauthorized' });
      const slot = url.searchParams.get('slot') === 'polish' ? 'polish' : 'saudi';
      const phone = (url.searchParams.get('phone') ?? config.pairPhones?.[slot] ?? '').trim();
      if (!PHONE.test(phone)) return reply(400, { ok: false, error: 'invalid_input', detail: 'add ?phone=+966...' });
      try {
        const code = await service.pair(slot, phone);
        log('pairing_code_returned', { slot });
        const pretty = String(code).replace('-', ' ');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hatly pairing</title>
<body style="font-family:system-ui;margin:0;padding:24px;background:#0b0b0c;color:#f5f5f5">
<h1 style="font-size:20px;margin:0 0 8px">كود الربط / Pairing code</h1>
<p style="opacity:.75;margin:0 0 20px">واتساب على الموبايل: الإعدادات ← الأجهزة المرتبطة ← ربط جهاز ← الربط برقم الهاتف، وبعدين اكتب الكود ده. الكود صالح دقيقة واحدة.</p>
<div style="font:700 44px/1.2 ui-monospace,monospace;letter-spacing:4px;background:#17181a;padding:20px;border-radius:14px;text-align:center">${pretty}</div>
<p style="opacity:.6;margin-top:18px">slot: ${slot} · ${phone} · ينتهي بعد 60 ثانية</p>
</body>`);
      } catch (error) {
        const reason = String(error?.message ?? 'pairing_failed');
        log('pairing_failed', { slot, reason: reason.slice(0, 40) });
        return reply(reason === 'already_paired' ? 409 : 502, { ok: false, error: reason });
      }
    }

    if (req.method === 'POST' && path === '/pair') {
      const suppliedPair = req.headers['x-bridge-secret']
        ?? (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
          ? req.headers.authorization.slice(7) : '');
      if (typeof suppliedPair !== 'string' || !equalSecret(sha(suppliedPair), secretHash)) {
        return reply(401, { ok: false, error: 'unauthorized' });
      }
      let body;
      try { body = await readJson(req); } catch { return reply(400, { ok: false, error: 'invalid_json' }); }
      const slot = body.slot === 'polish' ? 'polish' : body.slot === 'saudi' ? 'saudi' : null;
      const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
      if (!slot || !PHONE.test(phone)) return reply(400, { ok: false, error: 'invalid_input' });
      try {
        const code = await service.pair(slot, phone);
        log('pairing_code_returned', { slot });
        return reply(200, { ok: true, slot, code, expires_in_seconds: 60 });
      } catch (error) {
        const reason = String(error?.message ?? 'pairing_failed');
        log('pairing_failed', { slot, reason: reason.slice(0, 40) });
        return reply(reason === 'already_paired' ? 409 : 502, { ok: false, error: reason });
      }
    }

    // Inbound check for "تحقق بواتساب": did this number send anything to the
    // linked WhatsApp after `since`? The bridge only reports what WhatsApp
    // delivered; it holds no Supabase credentials and writes nothing.
    if (req.method === 'GET' && path === '/inbound') {
      const suppliedInbound = req.headers['x-bridge-secret']
        ?? (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
          ? req.headers.authorization.slice(7) : '');
      if (typeof suppliedInbound !== 'string' || !equalSecret(sha(suppliedInbound), secretHash)) {
        log('unauthorized');
        return reply(401, { ok: false, error: 'unauthorized' });
      }
      const url = new URL(req.url, 'http://local');
      const phone = (url.searchParams.get('phone') ?? '').trim();
      const sinceRaw = Number(url.searchParams.get('since') ?? '0');
      if (!PHONE.test(phone)) return reply(400, { ok: false, error: 'invalid_input' });
      const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
      const hits = service.inbound(phone, since);
      return reply(200, {
        ok: true,
        count: hits.length,
        last_at: hits[0]?.at ?? null,
        from: hits[0]?.from ?? null,
      });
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
