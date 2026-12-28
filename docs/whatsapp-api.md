# WhatsApp messaging API

Slab can lend a linked WhatsApp account to a server application without granting access to chat history, QR codes, WAHA credentials or an agent runtime. Text goes directly to WAHA. These sends have no interactive approval. Use a separate key per trusted application. The same [unofficial client limitations](whatsapp.md) apply.

## Provisioning

1. Link the intended account under **Integrations → WhatsApp**.
2. For callbacks, set `SLAB_WHATSAPP_CALLBACKS` on the agents server to a comma-separated allowlist of exact HTTPS URLs and restart. Use endpoints you operate. For example, `https://app.example.org/events`. Use canonical URLs. Omit the default HTTPS port and avoid credentials, dot segments, fragments, redirects and query parameters. The stack installer accepts the same setting. An empty list permits send-only keys.
3. In **Messaging API → Manage keys**, enter an application name and limit (1–60 per rolling minute). Optionally choose a signed callback. Configure incoming commands as comma-separated keywords, e.g. `JOIN *, STOP`. A callback also has to authorize each outbound send. To limit delivery times select an IANA zone, integer start and end hours, and optionally weekdays only. The interval includes the start and excludes the end. Use same-day hours.
4. Save the API key and, if enabled, webhook secret in the client server's secret store. The UI shows them once. The receiver must be ready before traffic begins. Revoke a key to stop its outstanding work. Unlinking or changing the sending account revokes its keys. An HTTP send already handed to WAHA cannot be withdrawn.

The operator API at `/api/integrations/whatsapp/apps` uses the workspace's normal operator authentication. GET returns available destinations, applications and 20 recent statuses. POST creates an application with `name`, `perMinute` and optional `callback`, `commands` (array), `schedule` (e.g. `{"zone":"Europe/London","start":9,"end":17,"weekdays":true}`). DELETE accepts `{"id":"<application UUID>"}`.

## Client API

Use `Authorization: Bearer <application key>` on all requests. Keys are limited to sending text, querying their own receipts and checking connectivity. Keep them out of browsers.

- `GET /api/v1/whatsapp/status` returns `{"connected":true}` when the linked account is working.
- `POST /api/v1/whatsapp/messages` accepts JSON up to 24,000 bytes with Content-Length and an `Idempotency-Key` header of 8–160 letters, digits or `:_.-`. Use an opaque unique key per logical message.
- `GET /api/v1/whatsapp/messages/<id>` returns that application's receipt.

```json
{
  "type": "text",
  "to": "+12025550123",
  "text": "Your request is ready.",
  "requireCallback": true
}
```

The destination must be an international number with a leading plus. Text must contain 1–4000 characters after trimming. The optional `expiresAt` field accepts an ISO UTC timestamp within the next 24 hours. Default lifetime is one hour. Set `requireCallback` to reject accidental use of a send-only credential. A job that cannot start before its deadline expires even if the configured schedule opens later.

POST returns HTTP 202 and `{"id":"<uuid>","status":"queued"}`. Repeating an identical request with the same key returns the existing receipt. Changed content returns 409 with `error.code` set to `IDEMPOTENCY_CONFLICT` and the original application's receipt ID in `error.details.receiptId`. Query that receipt before deciding how to recover a lost response. Other responses include 400 (invalid payload or `EXPIRED`), 401 (inactive key), 404 (unknown or inaccessible receipt) and 429 (retry later with the same key).

| Status | Meaning |
|---|---|
| queued, checking | Waiting or verifying eligibility. |
| sending | Reserved for one provider attempt. |
| sent | WAHA accepted the request. This does not confirm delivery to the handset. |
| cancelled, expired | No provider attempt. Review the current policy before creating a replacement. |
| uncertain | An attempt may have reached the provider. Check the conversation manually. Never blindly retry. |

## Signed callbacks

The server posts JSON with `X-Slab-Timestamp` (epoch milliseconds) and `X-Slab-Signature` (lowercase hexadecimal HMAC-SHA256 of the timestamp, a dot and the exact raw request body, keyed with the webhook secret as UTF-8). Compare signatures in constant time, allow at most five minutes of skew and deduplicate inbound events by ID. The timestamp is refreshed on each retry.

```json
{"event":"whatsapp.message.received","id":"<event UUID>","from":"+12025550123","text":"JOIN abc123","sentAt":1790000000000}
{"event":"whatsapp.message.authorize","id":"<message UUID>","key":"<idempotency key>","to":"+12025550123"}
```

Return **204** after durable incoming processing or to authorize dispatch. For authorization, **410** cancels the job. Other responses and transport failures defer sending. Authorization is checked on each attempt. A handler must accept repeated authorization checks for the same key.

Only direct, text-only inbound commands explicitly reserved by this application are routed. A direct sender must resolve to a phone with 7–15 digits and a nonzero first digit. Unsupported direct senders are ignored without forwarding reserved codes to conversation automations. A literal matches the complete trimmed message ignoring case. A trailing ` *` matches one code of 6–128 ASCII letters, digits, underscores or hyphens. No arbitrary conversation history is exported. A reserved command skips ordinary agent replies. Delayed commands are matched only against active applications created before the message. Compare the original `sentAt` with the current consent time. Unknown privacy IDs wait for the WAHA number mapping, with a durable cursor for large directories. Unprocessed incoming commands block only that application's outbound sends. Slab keeps the encrypted payload and retries until HTTP 204 or explicit revocation, including during outages longer than 30 days. Monitor failures and reconnect the same account promptly. Reconcile unresolved commands before revoking a key. To disconnect the account, use Unlink in WhatsApp settings.

Slab stores key hashes and encrypts webhook secrets and pending payloads with the workspace key. Terminal jobs discard their payload. Terminal jobs are purged 30 days after creation. Pending inbound commands are excluded from that purge. The worker starts with the Node server. No browser, extra cron or agent is needed.
