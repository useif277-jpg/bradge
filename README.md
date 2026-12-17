# hatly-otp-bridge

The WhatsApp sender behind Hatly's phone verification. One Node process, one
HTTP server, two WhatsApp numbers (Saudi primary, Polish standby).

Supabase's `phone-verify` edge function is the only caller. The Flutter app
never talks to this service.

## Contract expected by `phone-verify`

```
GET  {BASE}/health
     header: x-bridge-secret: <secret>
     -> 200 {"ok":true,"bridge":"up","detail":{...}}   sender can send
     -> 503 {"ok":false,"bridge":"down","detail":{...}} nothing can send

POST {BASE}/send
     headers: x-bridge-secret: <secret>
              authorization: Bearer <secret>
     body:    {"to":"+201012345678","code":"123456","text":"..."}
     -> 200 {"ok":true,"message_id":"..."}          submitted and acknowledged
     -> 504 {"ok":false,"error":"still_sending"}    submitted, no ACK yet; do NOT issue a second code
     -> 429 {"ok":false,"error":"rate_limited"}     spacing / daily cap / per-number limit, see retry-after
     -> 503 {"ok":false,"error":"bridge_unavailable"} no WhatsApp session connected
     -> 401 / 400                                    bad secret / bad input
```

The function maps 504 to `still_sending`, 429 to `rate_limited`, and anything
else non-2xx to `bridge_unavailable`.

## Environment

| variable | required | meaning |
|---|---|---|
| `STATE_DIR` | yes | absolute path holding the session + bookkeeping SQLite files (Railway volume, `/data`) |
| `PORT` | no | HTTP port, default 8787; listens on 0.0.0.0 |
| `OTP_MODE` | no | `live` sends to any number; anything else (`test`) only sends to `TEST_PHONES` |
| `OTP_RUNTIME_MODE` | no | `pilot` uses the Saudi number only; `live` adds the Polish standby |
| `TEST_PHONES` | no | comma-separated E.164 numbers allowed in test mode |
| `OTP_SHARED_SECRET` | yes | opaque string, any length; must equal the function's `WHATSAPP_BRIDGE_SECRET` byte for byte |
| `OTP_SIGNING_KEY`, `OTP_STATE_KEY` | no | accepted for compatibility with the old laptop build; unused here, minimum 32 chars if set |
| `SESSION_FILE_PRIMARY` | no | default `whatsapp.sqlite` |
| `SESSION_FILE_STANDBY` | no | default `whatsapp-polish.sqlite` |
| `PAIR` | no | `1` allows pairing a new number (prints a QR in the log) |

## Pairing a number (no files needed)

`POST /pair` with the shared secret and `{"slot":"saudi"|"polish","phone":"+966..."}`
returns an 8-character pairing code from WhatsApp. A browser page does the same
with a short token that the service prints once per boot:

```
GET /pair?token=<pair_token from the log>&slot=saudi&phone=%2B966570785872
```

Then on that handset: WhatsApp > Settings > Linked devices > Link a device >
Link with phone number, and type the code within 60 seconds.

Pairing logs one line per step so a failure says where it stopped:
`pair_start`, `pair_socket_open` (the handshake finished), `pair_code_requested`,
or `pair_failed` with `reason` carrying WhatsApp's own error text, `connect_failed`
or `timeout`. The code is only requested after the handshake: asking earlier fails
with "Connection Closed". The number is sent as digits, no leading `+`. A sender with no session re-arms on a pair request; it never
answers `sender_stopped` from a fresh slot. The session is
written to STATE_DIR and survives restarts. Set `PAIR_PHONE_SAUDI` /
`PAIR_PHONE_POLISH` to prefill the number in the log line.

## Session files

One SQLite file per number, schema `wa(kind,id,data)`, written by
`src/auth.js`. Copy them into `STATE_DIR` with the bridge stopped (SQLite keeps
recent writes in a `-wal` side file). If a session is missing the process still
starts and `/health` reports `down`, rather than crashing.

## Sending rules

Spacing 8 s between sends, 60 sends per day, 1 per number per minute, 5 per
number per hour, and a 2-minute duplicate window keyed on number + code so a
retried request cannot send twice.

## Local check

```
npm ci
npm test          # contract tests against a stub sender, no WhatsApp needed
STATE_DIR=/tmp/st OTP_MODE=live OTP_SHARED_SECRET=$(printf 'a%.0s' $(seq 64)) PORT=8080 node src/main.js
```
