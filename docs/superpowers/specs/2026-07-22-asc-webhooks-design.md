# ASC Webhooks — Design

**Date:** 2026-07-22
**Status:** Approved (design), pending implementation plan
**Area:** ASC engine (`cloud/src/engine/`) + receiver route (`cloud/src/api/index.ts`) + D1
**Related:** `src/cron/scheduled.ts` (weekly sweep), `keyedAscPass` (`src/api/index.ts`), `credentialStore`, `ascWrite.ts` approve→push, `ascAnalytics.ts` honest-state pattern

## Problem

The ShipASO cloud agent is **poll-driven**: two Cloudflare cron triggers
(`0 * * * *` hourly-gated snapshot cadence and `0 8 * * *` daily snapshot, plus a
weekly Monday sweep) walk every connected app on a fixed schedule. Polling is
late (up to a week behind a state change), wasteful (sweeps apps that didn't
change), and can't react to discrete events like "version entered
PENDING_DEVELOPER_RELEASE," "build finished processing," or "review state
changed."

Apple's App Store Connect **Webhooks** deliver those events over signed HTTPS.
This spec adds the full loop: register a webhook on the user's account, receive
and verify deliveries at a public route, and turn a relevant event into the SAME
`awaiting_approval` run the cron already produces — event-driven and app-scoped,
in seconds instead of up to a week. **The cron stays as the fallback heartbeat.**

## Goals

- Register a ShipASO webhook on a connected app's ASC account (write), with a
  per-app generated secret, subscribed to the relevant event types.
- Receive deliveries at a single public `POST /webhooks/asc` route.
- **Verify** each delivery's HMAC signature (constant-time) against the app's
  stored secret; reject mismatches.
- **Dedup** by Apple's delivery id (at-least-once delivery is expected).
- **Debounce** bursts so many events for one app collapse to one keyed sweep.
- On a verified, deduped, non-debounced event: run the **existing** keyed sweep
  for that one app → threshold check → open an `awaiting_approval` run if
  warranted. Reuse `hasOpenRun` idempotency.
- **Never push.** The receiver only PREPARES a run; the irreversible step stays
  behind human approval, identical to the cron.
- Webhooks are **additive** — an app with no/failed webhook falls back to
  cron-only and loses nothing.

## Non-Goals (out of scope for this spec)

- The connect-flow **UI** change that offers/toggles webhook registration.
- Event-type-specific handling beyond "re-sweep this app" (e.g. phased-release
  automation, per-event notification copy). Deferred.
- Webhook **deliveries/pings** management endpoints (replay, delivery history UI).
- Deleting/mutating the run-approval machinery — reused as-is.

## Architecture

New pure modules mirror the `ascRead`/`ascWrite` split; the receiver is thin glue
in the existing segment router; D1 gains a dedup/debounce table. **Verification
and parsing (pure) are fully separated from the side-effecting receiver and the
registration write** — all testable logic lives in pure modules.

### `ascWebhookVerify.ts` — pure, no network

- `verifyDelivery(secret: string, rawBody: string, signatureHeader: string): Promise<boolean>`
  — constant-time HMAC-SHA256 compare of the raw body against the header, using
  Web Crypto `subtle`. Length-equalized before compare so timing can't leak.
- `parseWebhookEvent(rawBody: string): WebhookEvent | null` — normalize Apple's
  payload to `WebhookEvent { deliveryId, eventType, ascAppId, occurredAt }`, or
  `null` when malformed.

```ts
export type WebhookEvent = {
  deliveryId: string;   // Apple's unique delivery id — the dedup key
  eventType: string;    // SCREAMING_SNAKE_CASE, e.g. "APP_STORE_VERSION_APP_VERSION_STATE_UPDATED"
  ascAppId: string;     // the ASC numeric app id the event concerns
  occurredAt: string;   // ISO timestamp from the payload
};
```

### `ascWebhookRegister.ts` — write (approve→push posture)

- `registerWebhook(fetchFn, opts: { token; ascAppId; url; secret; eventTypes; dryRun? })`
  — `POST /webhooks`. `dryRun` returns the exact body without writing. Idempotent:
  if a ShipASO webhook already exists for the app (matched by our receiver URL),
  return it rather than creating a second.
- `listWebhooks(fetchFn, { token; ascAppId })` — `GET`, used by the idempotency
  check.
- `deleteWebhook(fetchFn, { token; webhookId })` — `DELETE`.
- Throws `AscWriteError` (token-free) on failure. The secret is NEVER logged or
  placed in an error/response.

```ts
export type RegisterResult = {
  ok: true; webhookId: string; created: boolean;
  dryRun?: true; body?: unknown;
};
```

### Receiver route — `src/api/index.ts`

New branch `seg[0] === "webhooks" && seg[1] === "asc" && method === "POST"`:

1. Read the raw body + signature header.
2. Resolve the app + its stored secret from the payload's `ascAppId`.
3. `verifyDelivery` → `401` on mismatch or unknown app (indistinguishable).
4. `parseWebhookEvent` → `400` on malformed.
5. `d1.enqueueWebhookDelivery(deliveryId)` → duplicate (unique constraint) → `200`
   no-op.
6. Debounce: if the app was swept within the window → `200` coalesced, stop.
7. Else `ctx.waitUntil(keyedAscPass(app) → threshold → open awaiting_approval run
   if warranted)` and return `200` fast.

### D1 — `src/d1.ts` + migration

- `webhook_deliveries(delivery_id TEXT PRIMARY KEY, asc_app_id TEXT, event_type
  TEXT, received_at TEXT)` — dedup by primary key.
- Per-app debounce: reuse/extend a `last_webhook_sweep_at` column keyed by app.
- Helpers: `enqueueWebhookDelivery(db, deliveryId, …): Promise<{ fresh: boolean }>`
  (`fresh:false` when the id already existed), `shouldDebounce(db, ascAppId,
  windowSeconds, now): Promise<boolean>`, `markWebhookSwept(db, ascAppId, at)`.
- Secret storage: reuse the existing encrypted `credentialStore` path; the
  per-app webhook secret is stored alongside the app's other stored credentials.

## Data Flow

**Registration (on connect / backfill):**
```
connect app → mintAscJwt → generate per-app secret (crypto.getRandomValues)
  → ascWebhookRegister.registerWebhook(fetchFn, {token, ascAppId,
       url: https://<worker>/webhooks/asc, secret, eventTypes, dryRun?})
  → persist { ascAppId, webhookId, secret(encrypted) } via credentialStore
```
Single shared receiver URL; deliveries attributed to an app by the webhook's
identity; **secret is per-app** so one leaked secret can't forge another app's
events. Idempotent, `dryRun`-inspectable, gated behind the explicit connect
action.

**Receive (event → sweep):**
```
Apple → POST /webhooks/asc  (signature header + body{deliveryId,eventType,app})
  → resolve app + stored secret
  → verifyDelivery(secret, rawBody, sigHeader)        [constant-time; 401 on fail]
  → parseWebhookEvent(rawBody) → WebhookEvent          [400 on malformed]
  → enqueueWebhookDelivery(deliveryId)                 [dup → 200 no-op]
  → shouldDebounce(app)?  yes → 200 coalesced
                          no  → ctx.waitUntil(keyedAscPass(app) → threshold
                                → open awaiting_approval run if warranted)
  → 200 fast
```
The event only says "this app changed now"; it hands off to the SAME
`keyedAscPass` + threshold→`awaiting_approval` path the weekly cron runs. Cron and
webhook converge on identical run machinery. `hasOpenRun` still prevents a second
open run.

## Error Handling & Edge Cases

| Case | Behavior |
|------|----------|
| Bad signature | `401`; constant-time compare (length-equalized); nothing enqueued/swept |
| Unknown app / no secret | `401` (indistinguishable from bad sig — don't reveal which apps exist) |
| Malformed payload (valid sig, garbage body) | `400`; logged without secret; no sweep |
| Duplicate delivery (Apple retry) | unique constraint → insert no-op → `200` (else Apple keeps retrying) |
| Burst of events for one app | debounce window collapses to ONE keyed sweep; each delivery still `200` |
| Sweep fails inside `waitUntil` | receiver already returned `200` (delivery WAS received); logged; cron re-covers next pass |
| Registration write fails (403/conflict) | `AscWriteError` token-free; connect still succeeds; app falls back to cron-only |
| Secret handling | `crypto.getRandomValues`; stored encrypted via credentialStore; never logged / in errors / in responses |
| Slow-consumer protection | route does only verify + enqueue + one D1 write synchronously; expensive work is `waitUntil` |

## Testing (TDD)

- **`ascWebhookVerify.spec.ts`** — valid signature passes; tampered body fails;
  wrong secret fails; malformed payload → `parseWebhookEvent` returns null;
  well-formed payload → correct `WebhookEvent` fields.
- **`ascWebhookRegister.spec.ts`** — create/list/delete request bodies;
  `dryRun` returns exact body and writes nothing; idempotent skip when a ShipASO
  webhook already exists; `AscWriteError` message never contains the token or
  secret.
- **D1 helpers** — `enqueueWebhookDelivery` returns `fresh:false` on a repeat id;
  `shouldDebounce` true inside the window / false outside.
- **Receiver route** — integration-style test with a fake env + `fetchFn`:
  asserts 401 (bad sig / unknown app), 400 (malformed), 200 (dup, debounced, and
  fresh), and that a keyed sweep is scheduled ONLY on the fresh, non-debounced
  path; asserts the receiver NEVER pushes.

All pure modules test with fixed inputs — no network, no live Apple endpoint.

## Honesty & Safety Discipline (carried from the codebase)

- The receiver **never pushes** — only prepares an `awaiting_approval` run;
  the irreversible step stays human-gated, identical to the cron.
- Webhooks are **additive** — an app with no/failed webhook is cron-only and
  loses nothing. No hard dependency on Apple's delivery.
- Secret is treated like the `.p8`: generated locally, stored encrypted, never
  logged or surfaced.
- An unverified or malformed delivery changes NOTHING.

## Event Types (resolved)

Apple documents exactly **12** webhook event types (`WebhookEventType`,
`developer.apple.com/.../webhookeventtype.json`, verified 2026-07-22), in
**SCREAMING_SNAKE_CASE** (not camelCase). ShipASO subscribes only to the two that
matter to the ASO loop; the rest concern TestFlight feedback, background assets,
and alternative distribution — out of scope for the "re-sweep this app" trigger.

`WEBHOOK_EVENT_TYPES` (pinned in `ascWebhookRegister.ts`):
- `APP_STORE_VERSION_APP_VERSION_STATE_UPDATED` — a version changed state
  (e.g. entered `PENDING_DEVELOPER_RELEASE`, was rejected). Primary trigger.
- `BUILD_UPLOAD_STATE_UPDATED` — a build finished processing. Secondary trigger.

**Honest constraint:** Apple's webhook surface has **no customer-review event
and no app-metadata event**. So webhooks cannot notify us when a new review
arrives — the Customer Reviews corpus is still pulled on the cron/on-demand path,
NOT event-driven. The two subscribed events are version-state and build-state
only. Re-fetch `webhookeventtype.json` before release in case Apple adds types.

## Integration Points (named, not built here)

- `src/api/index.ts` — the `/webhooks/asc` receiver branch + registration call in
  the connect flow.
- `src/index.ts` — cron handlers unchanged (fallback heartbeat).
- Connect-flow UI — offers/toggles registration (separate spec).
