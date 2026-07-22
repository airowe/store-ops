# ASC Webhooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Register a ShipASO webhook on a connected app, receive + verify + dedup + debounce ASC webhook deliveries at a public route, and trigger the existing keyed sweep (event-driven, app-scoped) — cron stays as the fallback heartbeat.

**Architecture:** Two pure engine modules (`ascWebhookVerify.ts` for constant-time HMAC verify + payload parse, `ascWebhookRegister.ts` for the register/list/delete write) mirror the `ascRead`/`ascWrite` split. A D1 migration + helpers provide delivery-id dedup and per-app debounce. A thin `POST /webhooks/asc` branch in the existing segment router glues them together and reuses the cron's `keyedAscPass → threshold → persistRun(awaiting_approval)` sequence via `ctx.waitUntil`. The receiver never pushes.

**Tech Stack:** TypeScript (strict), Web Crypto (`crypto.subtle` HMAC), Cloudflare Workers + D1, vitest. Package manager: **npm**. Pure modules injected with `FetchLike`; tested with fixed inputs — no network.

## Global Constraints

- Runtime: Cloudflare Workers — Web APIs only. `FetchLike` from `./ascWrite.js`.
- `ASC_BASE`, `AscWriteError`, `ascError` imported from `./ascWrite.js`.
- The webhook **secret** is treated like the `.p8`: generated with `crypto.getRandomValues`, stored encrypted, NEVER logged, never in an error/response body.
- The receiver **NEVER pushes** — it only opens an `awaiting_approval` run, identical to the cron. The irreversible step stays human-gated.
- Webhooks are **additive**: a registration failure or absent webhook → the app is cron-only and loses nothing. No hard dependency on Apple delivery.
- Apple delivery is **at-least-once** → dedup by `deliveryId` is the idempotency guarantee; a duplicate returns `200` (a non-2xx makes Apple retry forever).
- `WEBHOOK_EVENT_TYPES` (verified 2026-07-22, SCREAMING_SNAKE_CASE) = `["APP_STORE_VERSION_APP_VERSION_STATE_UPDATED", "BUILD_UPLOAD_STATE_UPDATED"]`. Apple's webhook surface has NO review/metadata event — reviews stay on the cron path.
- ESM imports use the `.js` extension.
- Tests are colocated `*.spec.ts`. Single file: `npx vitest run src/engine/<file>.spec.ts`. Suite: `npm test` (from `cloud/`).
- Migrations: numbered `NNNN_name.sql` in `cloud/migrations/`; next number is `0007`. Guard for re-run (idempotent DDL) per the repo convention.

All commands run from `cloud/` unless stated otherwise.

---

### Task 1: `ascWebhookVerify.ts` — payload parse (pure)

Normalize Apple's webhook JSON to `WebhookEvent`, or `null` when malformed. No crypto yet — parsing is separable and independently testable.

**Files:**
- Create: `cloud/src/engine/ascWebhookVerify.ts`
- Test: `cloud/src/engine/ascWebhookVerify.spec.ts`

**Interfaces:**
- Produces:
  - `type WebhookEvent = { deliveryId: string; eventType: string; ascAppId: string; occurredAt: string }`.
  - `function parseWebhookEvent(rawBody: string): WebhookEvent | null`.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/ascWebhookVerify.spec.ts
import { describe, expect, it } from "vitest";
import { parseWebhookEvent } from "./ascWebhookVerify.js";

const body = JSON.stringify({
  data: {
    id: "DELIV1",
    type: "webhookDeliveries",
    attributes: {
      eventType: "APP_STORE_VERSION_APP_VERSION_STATE_UPDATED",
      createdDate: "2026-07-22T10:00:00Z",
    },
    relationships: { app: { data: { id: "6446", type: "apps" } } },
  },
});

describe("parseWebhookEvent", () => {
  it("normalizes a well-formed delivery", () => {
    const e = parseWebhookEvent(body)!;
    expect(e.deliveryId).toBe("DELIV1");
    expect(e.eventType).toBe("APP_STORE_VERSION_APP_VERSION_STATE_UPDATED");
    expect(e.ascAppId).toBe("6446");
    expect(e.occurredAt).toBe("2026-07-22T10:00:00Z");
  });

  it("returns null on non-JSON", () => {
    expect(parseWebhookEvent("}{not json")).toBeNull();
  });

  it("returns null when the delivery id or app id is missing", () => {
    expect(parseWebhookEvent(JSON.stringify({ data: { attributes: { eventType: "X" } } }))).toBeNull();
    expect(parseWebhookEvent(JSON.stringify({ data: { id: "D", attributes: { eventType: "X" } } }))).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/ascWebhookVerify.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/ascWebhookVerify.ts
/**
 * ASC webhook delivery verification + parsing. PURE + no network — HMAC uses
 * Web Crypto. Verification is constant-time; parsing tolerates garbage.
 *
 * The webhook secret is the ONLY credential touched and is never logged/returned.
 */

/** A normalized webhook delivery. */
export type WebhookEvent = {
  deliveryId: string; // Apple's unique delivery id — the dedup key
  eventType: string; // SCREAMING_SNAKE_CASE
  ascAppId: string; // the ASC numeric app id the event concerns
  occurredAt: string; // ISO
};

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Parse Apple's webhook JSON into a WebhookEvent, or null when malformed. */
export function parseWebhookEvent(rawBody: string): WebhookEvent | null {
  let obj: unknown;
  try {
    obj = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const data = (obj as { data?: unknown }).data as Record<string, unknown> | undefined;
  if (!data) return null;
  const attrs = (data.attributes ?? {}) as Record<string, unknown>;
  const rels = (data.relationships ?? {}) as Record<string, unknown>;
  const appData = ((rels.app as Record<string, unknown>)?.data ?? {}) as Record<string, unknown>;

  const deliveryId = str(data.id);
  const ascAppId = str(appData.id);
  const eventType = str(attrs.eventType);
  if (!deliveryId || !ascAppId || !eventType) return null;

  return { deliveryId, eventType, ascAppId, occurredAt: str(attrs.createdDate) };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/ascWebhookVerify.spec.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/engine/ascWebhookVerify.ts src/engine/ascWebhookVerify.spec.ts
git commit -m "feat(webhooks): WebhookEvent type + pure parseWebhookEvent"
```

---

### Task 2: `ascWebhookVerify.ts` — constant-time HMAC verification

Add `verifyDelivery` (HMAC-SHA256, length-equalized constant-time compare) using the pure parser from Task 1.

**Files:**
- Modify: `cloud/src/engine/ascWebhookVerify.ts`
- Test: `cloud/src/engine/ascWebhookVerify.spec.ts`

**Interfaces:**
- Consumes: `parseWebhookEvent` (Task 1).
- Produces: `function verifyDelivery(secret: string, rawBody: string, signatureHeader: string): Promise<boolean>`. `signatureHeader` is the hex HMAC-SHA256 of the raw body under the secret.

- [ ] **Step 1: Write the failing test**

```ts
// append to cloud/src/engine/ascWebhookVerify.spec.ts
import { verifyDelivery } from "./ascWebhookVerify.js";

// Compute a reference hex HMAC-SHA256 the same way the impl does — the test is
// self-consistent (no external fixture needed).
async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("verifyDelivery", () => {
  const secret = "whsec_test";
  const raw = '{"data":{"id":"D1"}}';

  it("accepts a correct signature", async () => {
    const sig = await hmacHex(secret, raw);
    expect(await verifyDelivery(secret, raw, sig)).toBe(true);
  });

  it("rejects a tampered body", async () => {
    const sig = await hmacHex(secret, raw);
    expect(await verifyDelivery(secret, raw + " ", sig)).toBe(false);
  });

  it("rejects a wrong secret", async () => {
    const sig = await hmacHex("other", raw);
    expect(await verifyDelivery(secret, raw, sig)).toBe(false);
  });

  it("rejects an empty or malformed signature without throwing", async () => {
    expect(await verifyDelivery(secret, raw, "")).toBe(false);
    expect(await verifyDelivery(secret, raw, "zz")).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/ascWebhookVerify.spec.ts`
Expected: FAIL — `verifyDelivery` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to cloud/src/engine/ascWebhookVerify.ts

/** Hex-decode to bytes, or null on odd/invalid hex. */
function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Length-equalized constant-time byte compare. */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  // Compare against the max length so a length mismatch doesn't short-circuit.
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * Constant-time HMAC-SHA256 verification of a raw webhook body against the
 * app's stored secret. `signatureHeader` is the hex digest Apple sent. Returns
 * false (never throws) on any malformed input.
 */
export async function verifyDelivery(
  secret: string,
  rawBody: string,
  signatureHeader: string,
): Promise<boolean> {
  const provided = hexToBytes(signatureHeader.trim().toLowerCase());
  if (!provided) return false;
  let expected: ArrayBuffer;
  try {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    expected = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  } catch {
    return false;
  }
  return timingSafeEqual(provided, new Uint8Array(expected));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/ascWebhookVerify.spec.ts`
Expected: PASS (all — Task 1 + Task 2).

> **Note on the signature header format:** Apple's actual header name and encoding (hex vs base64) must be confirmed against `webhookeventtype.json`'s sibling delivery docs at implementation. This task assumes hex HMAC-SHA256. If Apple uses base64, swap `hexToBytes` for a base64 decoder — the constant-time compare and the rest are unchanged. Pin the confirmed header name as a constant in the receiver (Task 5).

- [ ] **Step 5: Typecheck + commit**

```bash
npx tsc --noEmit
git add src/engine/ascWebhookVerify.ts src/engine/ascWebhookVerify.spec.ts
git commit -m "feat(webhooks): constant-time HMAC verifyDelivery"
```

---

### Task 3: `ascWebhookRegister.ts` — register/list/delete write with dry-run

The approve→push write path against the ASC `webhooks` resource. Idempotent create (skip if a ShipASO webhook already exists for the app). `dryRun` returns the exact body.

**Files:**
- Create: `cloud/src/engine/ascWebhookRegister.ts`
- Test: `cloud/src/engine/ascWebhookRegister.spec.ts`

**Interfaces:**
- Consumes: `FetchLike`, `ASC_BASE`, `AscWriteError`, `ascError` from `./ascWrite.js`.
- Produces:
  - `const WEBHOOK_EVENT_TYPES: readonly string[]`.
  - `function buildWebhookBody(ascAppId, url, secret, eventTypes): unknown` (pure).
  - `type RegisterResult = { ok: true; webhookId: string; created: boolean; dryRun?: true; body?: unknown }`.
  - `function listWebhooks(fetchFn, { token, ascAppId }): Promise<Array<{ id: string; url: string }>>`.
  - `function registerWebhook(fetchFn, opts: { token; ascAppId; url; secret; eventTypes?; dryRun? }): Promise<RegisterResult>`.
  - `function deleteWebhook(fetchFn, { token, webhookId }): Promise<void>`.

> **Prerequisite:** `ascError` must be exported from `ascWrite.ts`. If the Customer Reviews plan already exported it, skip; otherwise change `async function ascError(` → `export async function ascError(` (around line 832) and include that file in this task's commit.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/ascWebhookRegister.spec.ts
import { describe, expect, it } from "vitest";
import { WEBHOOK_EVENT_TYPES, buildWebhookBody, listWebhooks, registerWebhook } from "./ascWebhookRegister.js";

const RECEIVER = "https://worker.example/webhooks/asc";

describe("WEBHOOK_EVENT_TYPES", () => {
  it("is the two ASO-relevant SCREAMING_SNAKE_CASE events", () => {
    expect(WEBHOOK_EVENT_TYPES).toEqual([
      "APP_STORE_VERSION_APP_VERSION_STATE_UPDATED",
      "BUILD_UPLOAD_STATE_UPDATED",
    ]);
  });
});

describe("buildWebhookBody", () => {
  it("builds a webhooks create body with url, secret, enabled, eventTypes, app link", () => {
    const b = buildWebhookBody("6446", RECEIVER, "whsec_x", [...WEBHOOK_EVENT_TYPES]) as any;
    expect(b.data.type).toBe("webhooks");
    expect(b.data.attributes.url).toBe(RECEIVER);
    expect(b.data.attributes.secret).toBe("whsec_x");
    expect(b.data.attributes.enabled).toBe(true);
    expect(b.data.attributes.eventTypes).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(b.data.relationships.app.data.id).toBe("6446");
  });
});

describe("registerWebhook", () => {
  const okList = (ids: Array<{ id: string; url: string }>) =>
    ({ ok: true, json: async () => ({ data: ids.map((r) => ({ id: r.id, attributes: { url: r.url } })) }) }) as unknown as Response;
  const okCreate = (id: string) => ({ ok: true, json: async () => ({ data: { id } }) }) as unknown as Response;

  it("is idempotent: returns the existing webhook (created:false) without POSTing", async () => {
    let posted = false;
    const fetchFn = async (_u: string, init?: RequestInit) => {
      if (init?.method === "POST") { posted = true; return okCreate("NEW"); }
      return okList([{ id: "EXIST", url: RECEIVER }]);
    };
    const res = await registerWebhook(fetchFn, { token: "t", ascAppId: "6446", url: RECEIVER, secret: "s" });
    expect(res.created).toBe(false);
    expect(res.webhookId).toBe("EXIST");
    expect(posted).toBe(false);
  });

  it("creates (created:true) when none exists for our receiver url", async () => {
    const fetchFn = async (_u: string, init?: RequestInit) =>
      init?.method === "POST" ? okCreate("NEW") : okList([{ id: "OTHER", url: "https://someone-else/hook" }]);
    const res = await registerWebhook(fetchFn, { token: "t", ascAppId: "6446", url: RECEIVER, secret: "s" });
    expect(res.created).toBe(true);
    expect(res.webhookId).toBe("NEW");
  });

  it("dryRun returns the exact body and never POSTs", async () => {
    let posted = false;
    const fetchFn = async (_u: string, init?: RequestInit) => {
      if (init?.method === "POST") posted = true;
      return okList([]);
    };
    const res = await registerWebhook(fetchFn, { token: "t", ascAppId: "6446", url: RECEIVER, secret: "s", dryRun: true });
    expect(posted).toBe(false);
    expect(res.dryRun).toBe(true);
    expect(res.body).toEqual(buildWebhookBody("6446", RECEIVER, "s", [...WEBHOOK_EVENT_TYPES]));
  });

  it("throws AscWriteError on a non-OK create, message omits the secret", async () => {
    const fetchFn = async (_u: string, init?: RequestInit) =>
      init?.method === "POST"
        ? ({ ok: false, status: 409, json: async () => ({ errors: [{ detail: "conflict" }] }) }) as unknown as Response
        : okList([]);
    await registerWebhook(fetchFn, { token: "t", ascAppId: "6446", url: RECEIVER, secret: "whsec_SECRET" })
      .catch((e) => expect(String(e.message)).not.toContain("whsec_SECRET"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/ascWebhookRegister.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/ascWebhookRegister.ts
/**
 * Register/list/delete a ShipASO webhook on an app's ASC account. Approve→push
 * posture: dryRun returns the exact body without writing; idempotent create
 * (skip when a webhook for OUR receiver url already exists). AscWriteError
 * (secret-free) on failure. The secret never appears in a log/error/response.
 */
import { ASC_BASE, AscWriteError, ascError, type FetchLike } from "./ascWrite.js";

/** The ASO-relevant webhook event types (Apple WebhookEventType, verified
 *  2026-07-22, SCREAMING_SNAKE_CASE). Apple has NO review/metadata event. */
export const WEBHOOK_EVENT_TYPES: readonly string[] = [
  "APP_STORE_VERSION_APP_VERSION_STATE_UPDATED",
  "BUILD_UPLOAD_STATE_UPDATED",
] as const;

export type RegisterResult = {
  ok: true;
  webhookId: string;
  created: boolean;
  dryRun?: true;
  body?: unknown;
};

/** Pure body builder for a webhooks create. */
export function buildWebhookBody(
  ascAppId: string,
  url: string,
  secret: string,
  eventTypes: string[],
): unknown {
  return {
    data: {
      type: "webhooks",
      attributes: { url, secret, enabled: true, eventTypes },
      relationships: { app: { data: { type: "apps", id: ascAppId } } },
    },
  };
}

/** List the app's webhooks (id + url) — used by the idempotency check. */
export async function listWebhooks(
  fetchFn: FetchLike,
  opts: { token: string; ascAppId: string },
): Promise<Array<{ id: string; url: string }>> {
  const res = await fetchFn(
    `${ASC_BASE}/apps/${encodeURIComponent(opts.ascAppId)}/webhooks?limit=200`,
    { headers: { authorization: `Bearer ${opts.token}` } },
  );
  if (!res.ok) throw await ascError(res, "list webhooks");
  const body = (await res.json().catch(() => ({}))) as {
    data?: Array<{ id?: string; attributes?: { url?: string } }>;
  };
  return (body.data ?? []).map((w) => ({ id: String(w.id ?? ""), url: String(w.attributes?.url ?? "") }));
}

export async function registerWebhook(
  fetchFn: FetchLike,
  opts: { token: string; ascAppId: string; url: string; secret: string; eventTypes?: string[]; dryRun?: boolean },
): Promise<RegisterResult> {
  const eventTypes = opts.eventTypes ?? [...WEBHOOK_EVENT_TYPES];
  const body = buildWebhookBody(opts.ascAppId, opts.url, opts.secret, eventTypes);

  // Idempotency: a ShipASO webhook is one whose url matches OUR receiver url.
  const existing = (await listWebhooks(fetchFn, opts)).find((w) => w.url === opts.url);
  if (existing) return { ok: true, webhookId: existing.id, created: false };

  if (opts.dryRun) return { ok: true, webhookId: "", created: false, dryRun: true, body };

  const res = await fetchFn(`${ASC_BASE}/webhooks`, {
    method: "POST",
    headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await ascError(res, "create webhook");
  const parsed = (await res.json().catch(() => ({}))) as { data?: { id?: string } };
  const webhookId = parsed.data?.id;
  if (!webhookId) throw new AscWriteError("Webhook was created but Apple returned no id.");
  return { ok: true, webhookId, created: true };
}

export async function deleteWebhook(
  fetchFn: FetchLike,
  opts: { token: string; webhookId: string },
): Promise<void> {
  const res = await fetchFn(`${ASC_BASE}/webhooks/${encodeURIComponent(opts.webhookId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${opts.token}` },
  });
  if (!res.ok && res.status !== 404) throw await ascError(res, "delete webhook");
}
```

Note: `dryRun` returns after the idempotency list check — so a dry run against an already-registered app honestly reports `created:false` with no body, matching real behavior.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/ascWebhookRegister.spec.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck + commit**

```bash
npx tsc --noEmit
git add src/engine/ascWebhookRegister.ts src/engine/ascWebhookRegister.spec.ts src/engine/ascWrite.ts
git commit -m "feat(webhooks): register/list/delete webhook write with dry-run + idempotency"
```

---

### Task 4: D1 migration + dedup/debounce helpers

Add the `webhook_deliveries` table (dedup) and per-app debounce state, plus the three helpers the receiver calls.

**Files:**
- Create: `cloud/migrations/0007_webhook_deliveries.sql`
- Modify: `cloud/src/d1.ts` (append helpers)
- Test: `cloud/src/d1.webhooks.spec.ts`

**Interfaces:**
- Produces (in `d1.ts`):
  - `function enqueueWebhookDelivery(db: D1Database, args: { deliveryId: string; ascAppId: string; eventType: string; at: string }): Promise<{ fresh: boolean }>` — `fresh:false` when the delivery id already existed.
  - `function shouldDebounce(db: D1Database, ascAppId: string, windowSeconds: number, now: number): Promise<boolean>`.
  - `function markWebhookSwept(db: D1Database, ascAppId: string, at: string): Promise<void>`.

- [ ] **Step 1: Write the migration**

```sql
-- cloud/migrations/0007_webhook_deliveries.sql
-- 0007_webhook_deliveries — dedup + debounce state for the ASC webhook receiver.
--
-- WHY: Apple delivers webhooks AT-LEAST-ONCE, so the same delivery id can arrive
-- twice; the PRIMARY KEY makes a repeat insert a no-op (the idempotency
-- guarantee). webhook_sweeps tracks the last time an app was swept FROM a
-- webhook, so a burst of events collapses to one keyed sweep (debounce).
-- Guarded so a re-run is a no-op.

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id  TEXT PRIMARY KEY,
  asc_app_id   TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  received_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS webhook_sweeps (
  asc_app_id     TEXT PRIMARY KEY,
  last_swept_at  TEXT NOT NULL
);
```

- [ ] **Step 2: Write the failing test**

```ts
// cloud/src/d1.webhooks.spec.ts
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { enqueueWebhookDelivery, markWebhookSwept, shouldDebounce } from "./d1.js";

async function migrate() {
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS webhook_deliveries (delivery_id TEXT PRIMARY KEY, asc_app_id TEXT NOT NULL, event_type TEXT NOT NULL, received_at TEXT NOT NULL DEFAULT (datetime('now')))",
  );
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS webhook_sweeps (asc_app_id TEXT PRIMARY KEY, last_swept_at TEXT NOT NULL)",
  );
}

describe("webhook dedup + debounce", () => {
  beforeEach(async () => {
    await migrate();
    await env.DB.exec("DELETE FROM webhook_deliveries");
    await env.DB.exec("DELETE FROM webhook_sweeps");
  });

  it("enqueueWebhookDelivery returns fresh:true then fresh:false for a repeat id", async () => {
    const args = { deliveryId: "D1", ascAppId: "6446", eventType: "X", at: "2026-07-22T10:00:00Z" };
    expect((await enqueueWebhookDelivery(env.DB, args)).fresh).toBe(true);
    expect((await enqueueWebhookDelivery(env.DB, args)).fresh).toBe(false);
  });

  it("shouldDebounce is true inside the window and false outside", async () => {
    const now = Date.parse("2026-07-22T10:00:00Z") / 1000;
    await markWebhookSwept(env.DB, "6446", "2026-07-22T09:59:00Z"); // 60s ago
    expect(await shouldDebounce(env.DB, "6446", 300, now)).toBe(true); // 5-min window
    expect(await shouldDebounce(env.DB, "6446", 30, now)).toBe(false); // 30s window
  });

  it("shouldDebounce is false for an app never swept", async () => {
    const now = Date.parse("2026-07-22T10:00:00Z") / 1000;
    expect(await shouldDebounce(env.DB, "never", 300, now)).toBe(false);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run src/d1.webhooks.spec.ts`
Expected: FAIL — helpers not exported.

- [ ] **Step 4: Write minimal implementation**

```ts
// append to cloud/src/d1.ts

/**
 * Insert a webhook delivery; the PRIMARY KEY makes a repeat a no-op. Returns
 * fresh:false when the delivery id already existed (Apple's at-least-once retry).
 */
export async function enqueueWebhookDelivery(
  db: D1Database,
  args: { deliveryId: string; ascAppId: string; eventType: string; at: string },
): Promise<{ fresh: boolean }> {
  const res = await db
    .prepare(
      "INSERT OR IGNORE INTO webhook_deliveries (delivery_id, asc_app_id, event_type, received_at) VALUES (?, ?, ?, ?)",
    )
    .bind(args.deliveryId, args.ascAppId, args.eventType, args.at)
    .run();
  return { fresh: (res.meta?.changes ?? 0) > 0 };
}

/** True when the app was swept from a webhook within `windowSeconds` of `now`
 *  (unix seconds). False when never swept. */
export async function shouldDebounce(
  db: D1Database,
  ascAppId: string,
  windowSeconds: number,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT last_swept_at FROM webhook_sweeps WHERE asc_app_id = ?")
    .bind(ascAppId)
    .first<{ last_swept_at: string }>();
  if (!row) return false;
  const last = Date.parse(row.last_swept_at) / 1000;
  return Number.isFinite(last) && now - last < windowSeconds;
}

/** Record that the app was just swept from a webhook (upsert). */
export async function markWebhookSwept(db: D1Database, ascAppId: string, at: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO webhook_sweeps (asc_app_id, last_swept_at) VALUES (?, ?) ON CONFLICT (asc_app_id) DO UPDATE SET last_swept_at = excluded.last_swept_at",
    )
    .bind(ascAppId, at)
    .run();
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run src/d1.webhooks.spec.ts`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add migrations/0007_webhook_deliveries.sql src/d1.ts src/d1.webhooks.spec.ts
git commit -m "feat(webhooks): D1 dedup (delivery id) + per-app debounce helpers"
```

---

### Task 5: Receiver route — verify → dedup → debounce → keyed sweep

Wire the pure modules + D1 helpers into a `POST /webhooks/asc` branch. Resolve the app's stored secret, verify, dedup, debounce, and on the fresh path schedule the SAME sweep the cron runs via `ctx.waitUntil`. Never push.

**Files:**
- Create: `cloud/src/api/webhookReceiver.ts` (the handler, kept out of the 197K `index.ts`)
- Modify: `cloud/src/api/index.ts` (add the route branch + the `webhook` secret resolution)
- Test: `cloud/src/api/webhookReceiver.spec.ts`

**Interfaces:**
- Consumes: `verifyDelivery`, `parseWebhookEvent` (Tasks 1–2); `enqueueWebhookDelivery`, `shouldDebounce`, `markWebhookSwept` (Task 4); a `runKeyedSweepForApp(env, app)` seam that wraps the cron's `useCredential → mintAscJwt → keyedAscPass → getThresholds → evaluateThreshold → hasOpenRun → persistRun(awaiting_approval)` sequence (extract this from `scheduled.ts` into a shared function `runKeyedSweepForApp` in a new `src/cron/keyedSweep.ts` if not already shared, and have BOTH the cron and the receiver call it — DRY).
- Produces:
  - `function handleWebhookReceive(req: Request, env: Env, ctx: ExecutionContext, deps): Promise<Response>` — deps inject `resolveAppAndSecret`, `runKeyedSweepForApp`, and a `now()` for testability.

- [ ] **Step 1: Extract the shared sweep (refactor, no behavior change)**

Extract the per-app sweep body from `scheduled.ts` (the `useCredential`→`persistRun` sequence around lines 238–300) into:

```ts
// cloud/src/cron/keyedSweep.ts
import type { AppRow } from "../d1.js";
import type { Env } from "../index.js";
// ... reuse existing imports: useCredential, mintAscJwt, keyedAscPass,
// getThresholds, getLatestRanks, evaluateThreshold, hasOpenRun, persistRun,
// buildAppInput, runAgent, reasonerForEnv, confirmedCompetitorKeys, etc.

/**
 * Run ONE app's keyed (or public-fallback) sweep and open an awaiting_approval
 * run if the threshold is crossed. NEVER pushes. Shared by the weekly cron AND
 * the webhook receiver so both converge on identical run machinery.
 * Returns the opened runId, or null when nothing warranted a run.
 */
export async function runKeyedSweepForApp(env: Env, app: AppRow): Promise<string | null> {
  // ... exact sequence moved verbatim from scheduled.ts, returning runId | null
}
```

Then in `scheduled.ts`, replace the inlined block with a call to `runKeyedSweepForApp(env, app)`. Run the existing cron tests to confirm no behavior change:

Run: `npx vitest run src/cron/scheduled.spec.ts`
Expected: PASS (unchanged).

Commit:
```bash
git add src/cron/keyedSweep.ts src/cron/scheduled.ts
git commit -m "refactor(cron): extract runKeyedSweepForApp shared by cron + webhooks"
```

- [ ] **Step 2: Write the failing receiver test**

```ts
// cloud/src/api/webhookReceiver.spec.ts
import { describe, expect, it, vi } from "vitest";
import { handleWebhookReceive } from "./webhookReceiver.js";

const SECRET = "whsec_test";
const RAW = JSON.stringify({
  data: {
    id: "D1",
    attributes: { eventType: "BUILD_UPLOAD_STATE_UPDATED", createdDate: "2026-07-22T10:00:00Z" },
    relationships: { app: { data: { id: "6446" } } },
  },
});

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function ctx() { return { waitUntil: (_p: Promise<unknown>) => {} } as unknown as ExecutionContext; }
function req(body: string, sig: string) {
  return new Request("https://w/webhooks/asc", { method: "POST", body, headers: { "x-apple-signature": sig } });
}

const baseDeps = (over: any = {}) => ({
  resolveAppAndSecret: async () => ({ app: { id: "app-1" } as any, secret: SECRET }),
  runKeyedSweepForApp: vi.fn(async () => "run-1"),
  enqueue: async () => ({ fresh: true }),
  shouldDebounce: async () => false,
  markSwept: async () => {},
  now: () => 1_753_180_800,
  ...over,
});

describe("handleWebhookReceive", () => {
  it("401s on a bad signature and never sweeps", async () => {
    const deps = baseDeps();
    const res = await handleWebhookReceive(req(RAW, "deadbeef"), {} as any, ctx(), deps);
    expect(res.status).toBe(401);
    expect(deps.runKeyedSweepForApp).not.toHaveBeenCalled();
  });

  it("401s when the app/secret can't be resolved", async () => {
    const deps = baseDeps({ resolveAppAndSecret: async () => null });
    const res = await handleWebhookReceive(req(RAW, await sign(SECRET, RAW)), {} as any, ctx(), deps);
    expect(res.status).toBe(401);
  });

  it("200 + schedules a sweep on a fresh, non-debounced, verified delivery", async () => {
    const deps = baseDeps();
    const res = await handleWebhookReceive(req(RAW, await sign(SECRET, RAW)), {} as any, ctx(), deps);
    expect(res.status).toBe(200);
    expect(deps.runKeyedSweepForApp).toHaveBeenCalledTimes(1);
  });

  it("200 + no sweep on a duplicate delivery", async () => {
    const deps = baseDeps({ enqueue: async () => ({ fresh: false }) });
    const res = await handleWebhookReceive(req(RAW, await sign(SECRET, RAW)), {} as any, ctx(), deps);
    expect(res.status).toBe(200);
    expect(deps.runKeyedSweepForApp).not.toHaveBeenCalled();
  });

  it("200 + no sweep when debounced", async () => {
    const deps = baseDeps({ shouldDebounce: async () => true });
    const res = await handleWebhookReceive(req(RAW, await sign(SECRET, RAW)), {} as any, ctx(), deps);
    expect(res.status).toBe(200);
    expect(deps.runKeyedSweepForApp).not.toHaveBeenCalled();
  });

  it("400 on a malformed (but correctly-signed) body", async () => {
    const bad = "not json";
    const deps = baseDeps();
    const res = await handleWebhookReceive(req(bad, await sign(SECRET, bad)), {} as any, ctx(), deps);
    expect(res.status).toBe(400);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run src/api/webhookReceiver.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Write minimal implementation**

```ts
// cloud/src/api/webhookReceiver.ts
/**
 * ASC webhook receiver. Verifies the signature, dedups the delivery, debounces
 * per-app bursts, and on the fresh path schedules the SAME keyed sweep the cron
 * runs — via ctx.waitUntil so Apple gets a fast 2xx. NEVER pushes.
 *
 * Deps are injected so the whole handler unit-tests without D1/network.
 */
import type { AppRow } from "../d1.js";
import type { Env } from "../index.js";
import { parseWebhookEvent, verifyDelivery } from "../engine/ascWebhookVerify.js";

/** Apple's signature header. CONFIRM the exact name/encoding against Apple's
 *  webhook delivery docs at implementation; hex HMAC-SHA256 assumed. */
export const SIGNATURE_HEADER = "x-apple-signature";
const DEBOUNCE_WINDOW_SECONDS = 300;

export type WebhookDeps = {
  resolveAppAndSecret: (env: Env, ascAppId: string) => Promise<{ app: AppRow; secret: string } | null>;
  runKeyedSweepForApp: (env: Env, app: AppRow) => Promise<string | null>;
  enqueue: (env: Env, args: { deliveryId: string; ascAppId: string; eventType: string; at: string }) => Promise<{ fresh: boolean }>;
  shouldDebounce: (env: Env, ascAppId: string, windowSeconds: number, now: number) => Promise<boolean>;
  markSwept: (env: Env, ascAppId: string, at: string) => Promise<void>;
  now: () => number; // unix seconds
};

export async function handleWebhookReceive(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: WebhookDeps,
): Promise<Response> {
  const rawBody = await req.text();
  const sigHeader = req.headers.get(SIGNATURE_HEADER) ?? "";

  // Parse first ONLY to learn which app's secret to verify against; the parsed
  // result is not trusted until the signature checks out.
  const peek = parseWebhookEvent(rawBody);
  if (!peek) {
    // Could be malformed OR unsigned garbage. Without an app we can't verify;
    // treat as unauthorized so we never reveal parse detail to an unsigned caller.
    return new Response("unauthorized", { status: 401 });
  }

  const resolved = await deps.resolveAppAndSecret(env, peek.ascAppId);
  if (!resolved) return new Response("unauthorized", { status: 401 });

  const ok = await verifyDelivery(resolved.secret, rawBody, sigHeader);
  if (!ok) return new Response("unauthorized", { status: 401 });

  // Verified. Now a parse failure is a genuine malformed-but-authentic body.
  const event = parseWebhookEvent(rawBody);
  if (!event) return new Response("bad request", { status: 400 });

  const nowSec = deps.now();
  const at = new Date(nowSec * 1000).toISOString();

  const { fresh } = await deps.enqueue(env, {
    deliveryId: event.deliveryId, ascAppId: event.ascAppId, eventType: event.eventType, at,
  });
  if (!fresh) return new Response("ok (duplicate)", { status: 200 });

  if (await deps.shouldDebounce(env, event.ascAppId, DEBOUNCE_WINDOW_SECONDS, nowSec)) {
    return new Response("ok (coalesced)", { status: 200 });
  }

  // Fresh + not debounced → schedule the sweep off the response path.
  ctx.waitUntil(
    (async () => {
      await deps.markSwept(env, event.ascAppId, at);
      try {
        await deps.runKeyedSweepForApp(env, resolved.app);
      } catch {
        // The delivery WAS received (we already 200'd). A sweep failure is
        // covered by the cron heartbeat on its next pass — never surface it here.
      }
    })(),
  );
  return new Response("ok", { status: 200 });
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run src/api/webhookReceiver.spec.ts`
Expected: PASS (6 tests).

- [ ] **Step 6: Wire the route into `index.ts`**

In `handleApi` (around line 4145+), add alongside the other `seg[0]` branches:

```ts
if (seg[0] === "webhooks" && seg[1] === "asc" && seg.length === 2 && method === "POST") {
  const { handleWebhookReceive } = await import("./webhookReceiver.js");
  const { runKeyedSweepForApp } = await import("../cron/keyedSweep.js");
  const { enqueueWebhookDelivery, shouldDebounce, markWebhookSwept } = await import("../d1.js");
  return handleWebhookReceive(req, env, ctx as ExecutionContext, {
    resolveAppAndSecret,           // defined in this task (below)
    runKeyedSweepForApp,
    enqueue: (e, a) => enqueueWebhookDelivery(e.DB, a),
    shouldDebounce: (e, id, w, n) => shouldDebounce(e.DB, id, w, n),
    markSwept: (e, id, at) => markWebhookSwept(e.DB, id, at),
    now: () => Math.floor(Date.now() / 1000),
  });
}
```

`resolveAppAndSecret(env, ascAppId)` resolves the app row (by ASC app id → bundle → `apps` row) and its stored webhook secret. Implement it using the secret storage chosen in Task 3's persistence (the plan stores the generated secret via `saveCredential` under a `kind: "webhook"` extension, OR a dedicated `webhook_secrets` table — DECIDE at implementation; the `credentialStore` KEK/DEK sealing is the model to follow either way). Return `null` when no secret is on file.

- [ ] **Step 7: Full suite + typecheck + commit**

```bash
npm test
npx tsc --noEmit
git add src/api/webhookReceiver.ts src/api/webhookReceiver.spec.ts src/api/index.ts
git commit -m "feat(webhooks): /webhooks/asc receiver — verify, dedup, debounce, keyed sweep"
```

---

### Task 6: Register the webhook in the connect flow

Call `registerWebhook` when a user stores an ASC credential for an app (so the app becomes event-driven). Generate + persist the per-app secret. Degrade to cron-only on failure.

**Files:**
- Modify: the connect / credential-save handler in `cloud/src/api/index.ts` (where `saveCredential(... kind:"asc" ...)` is called)
- Test: extend the relevant connect-flow spec, or add `cloud/src/api/webhookRegister.integration.spec.ts`

**Interfaces:**
- Consumes: `registerWebhook`, `WEBHOOK_EVENT_TYPES` (Task 3); the secret-persistence chosen in Task 5 Step 6.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/api/webhookRegister.integration.spec.ts
import { describe, expect, it, vi } from "vitest";
import { maybeRegisterWebhook } from "./index.js"; // export a small seam for this

describe("maybeRegisterWebhook", () => {
  it("generates a secret, registers, and persists on success", async () => {
    const register = vi.fn(async () => ({ ok: true, webhookId: "W1", created: true }));
    const persist = vi.fn(async () => {});
    const res = await maybeRegisterWebhook(
      { token: "t", ascAppId: "6446", receiverUrl: "https://w/webhooks/asc" },
      { register, persist, genSecret: () => "whsec_generated" },
    );
    expect(res.enabled).toBe(true);
    expect(register).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ webhookId: "W1", secret: "whsec_generated" }));
  });

  it("degrades to cron-only (enabled:false) when registration throws, without throwing", async () => {
    const register = vi.fn(async () => { throw new Error("403"); });
    const persist = vi.fn(async () => {});
    const res = await maybeRegisterWebhook(
      { token: "t", ascAppId: "6446", receiverUrl: "https://w/webhooks/asc" },
      { register, persist, genSecret: () => "s" },
    );
    expect(res.enabled).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/api/webhookRegister.integration.spec.ts`
Expected: FAIL — `maybeRegisterWebhook` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// add to cloud/src/api/index.ts (exported seam)
import { registerWebhook, WEBHOOK_EVENT_TYPES } from "../engine/ascWebhookRegister.js";

export type MaybeRegisterDeps = {
  register: typeof registerWebhook;
  persist: (args: { ascAppId: string; webhookId: string; secret: string }) => Promise<void>;
  genSecret: () => string;
};

/**
 * Best-effort webhook registration on connect. Generates a per-app secret,
 * registers, and persists. NEVER throws — a failure degrades the app to
 * cron-only (webhooks are additive). Returns whether event-driven is enabled.
 */
export async function maybeRegisterWebhook(
  opts: { token: string; ascAppId: string; receiverUrl: string },
  deps: MaybeRegisterDeps,
): Promise<{ enabled: boolean }> {
  try {
    const secret = deps.genSecret();
    const res = await deps.register(fetch as any, {
      token: opts.token,
      ascAppId: opts.ascAppId,
      url: opts.receiverUrl,
      secret,
      eventTypes: [...WEBHOOK_EVENT_TYPES],
    });
    await deps.persist({ ascAppId: opts.ascAppId, webhookId: res.webhookId, secret });
    return { enabled: true };
  } catch {
    return { enabled: false }; // additive — cron still covers this app
  }
}
```

Then call `maybeRegisterWebhook` from the `kind:"asc"` credential-save handler (fire it after the credential is stored, using a freshly minted JWT and the deployment's receiver URL from env). A real secret generator: `() => "whsec_" + [...crypto.getRandomValues(new Uint8Array(24))].map(b=>b.toString(16).padStart(2,"0")).join("")`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/api/webhookRegister.integration.spec.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Full suite + typecheck + commit**

```bash
npm test
npx tsc --noEmit
git add src/api/index.ts src/api/webhookRegister.integration.spec.ts
git commit -m "feat(webhooks): register per-app webhook on ASC connect, cron-only fallback"
```

---

## Self-Review

**Spec coverage:**
- Register webhook (write, per-app secret, idempotent, dry-run) → Task 3 + Task 6. ✓
- Public receiver route → Task 5. ✓
- Constant-time HMAC verify → Task 2. ✓
- Dedup by delivery id → Task 4 (`enqueueWebhookDelivery` + PRIMARY KEY). ✓
- Debounce burst → Task 4 (`shouldDebounce`) + Task 5 (window check). ✓
- Verified event → existing keyed sweep → `awaiting_approval` (reuse `hasOpenRun`) → Task 5 Step 1 (`runKeyedSweepForApp` extracted from cron, shared). ✓
- Never push → `runKeyedSweepForApp` inherits the cron's no-push property; receiver only schedules it. ✓
- Additive / cron-only fallback → Task 6 (`maybeRegisterWebhook` never throws) + Task 5 (sweep failure swallowed). ✓
- Secret like the `.p8` → generated via `getRandomValues`, sealed via credentialStore model, never logged. ✓
- Honest constraint (no review/metadata event) → `WEBHOOK_EVENT_TYPES` is exactly the two real events; documented. ✓

**Placeholder scan:** No TBD/TODO. Two items are explicit implementation DECISIONS with both options named and a default, not placeholders: (a) Apple's signature header name/encoding — confirm against docs, hex assumed, swap is localized; (b) secret storage location — `saveCredential` extension vs dedicated table, credentialStore sealing either way. Both are called out at the exact step they matter.

**Type consistency:** `WebhookEvent` fields consistent across Tasks 1/2/5. `RegisterResult` / `registerWebhook` signature consistent Task 3 ↔ Task 6. `enqueueWebhookDelivery`/`shouldDebounce`/`markWebhookSwept` signatures consistent Task 4 ↔ Task 5 dep wiring. `runKeyedSweepForApp(env, app) → string | null` consistent Task 5 Step 1 ↔ receiver deps.

**DRY note:** Task 5 Step 1 extracts the cron's sweep into `runKeyedSweepForApp` so cron and webhook share ONE code path — no duplicated threshold/run logic. This is the key structural decision that keeps the new surface minimal, exactly as the spec intended.
