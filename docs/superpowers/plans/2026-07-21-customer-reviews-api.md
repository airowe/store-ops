# Customer Reviews API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add authenticated App Store Connect Customer Reviews ingest and human-gated AI-drafted developer responses to the ShipASO cloud engine.

**Architecture:** Three pure, dependency-injected engine modules under `cloud/src/engine/`, mirroring the existing `ascRead`/`ascWrite`/`ascAnalytics` split. `ascReviews.ts` reads the authenticated corpus as a superset of the existing RSS `Review` type (feeding `reviewSentiment.ts` unchanged). `reviewResponseDraft.ts` generates grounded, length-capped response drafts with no network access. `ascReviewResponses.ts` publishes an approved draft through an `applyAscMetadata`-style approve→push write with a `dryRun`. Draft generation is fully separated from the publish write; no response is ever posted without a human approval.

**Tech Stack:** TypeScript (strict), Web Crypto (via existing `ascJwt.ts`), Cloudflare Workers runtime, vitest. Package manager: **npm**. All modules pure + injected (`FetchLike`, `Reasoner`), unit-tested with fakes — no network, no live model.

## Global Constraints

- Runtime: Cloudflare Workers — Web APIs only, no Node built-ins. Copy the `FetchLike` / injected-fetch pattern from `ascWrite.ts`; never import a fetch library.
- The `.p8` NEVER reaches these modules — only the short-lived JWT (Bearer token). No error message, log line, or return value ever contains the token.
- `FetchLike` is imported from `./ascWrite.js`: `(url: string, init?: RequestInit) => Promise<Response>`.
- `Reasoner` is imported from `./reviewSentiment.js`: `(prompt: string) => Promise<string>`.
- `Review` (the RSS type `AscReview` must be assignment-compatible with) is imported from `./reviewSentiment.js`.
- `ASC_BASE`, `AscWriteError`, and `ascError` are imported from `./ascWrite.js`.
- Modules NEVER throw into the audit on read failures — return an honest state. Writes throw `AscWriteError` with a user-actionable, token-free message.
- No response is ever generated and pushed in one call. `draftResponse` (pure) and `publishResponse` (write) are separate functions with a human gate between them.
- ESM imports use the `.js` extension (matches the existing `import … from "./ascWrite.js"` convention).
- Tests are colocated `*.spec.ts` files. Run a single file with `npx vitest run src/engine/<file>.spec.ts`. Run the suite with `npm test` (from `cloud/`).
- Apple developer-response max length: **5970 characters** (`APP_STORE_RESPONSE_MAX = 5970`), defined once in `ascReviewResponses.ts` and imported by `reviewResponseDraft.ts`.

All commands below are run from the `cloud/` directory unless stated otherwise.

---

### Task 1: `ascReviews.ts` — feed parsing + normalization (pure)

Establish the `AscReview` type and the pure JSON→`AscReview[]` mapper, with no network. This is the foundation later tasks and `reviewSentiment.ts` consume.

**Files:**
- Create: `cloud/src/engine/ascReviews.ts`
- Test: `cloud/src/engine/ascReviews.spec.ts`

**Interfaces:**
- Consumes: `Review` type shape from `./reviewSentiment.js` (for assignment compatibility — `AscReview` must be usable everywhere a `Review` is).
- Produces:
  - `type AscReview` (fields per spec: `id, author, rating, title, content, version, country, ascReviewId, createdDate, responseState, existingResponseId?`).
  - `function mapAscReview(raw: unknown): AscReview | null` — maps one ASC `customerReviews` data row (with an included/embedded response, if any) to `AscReview`, or `null` for a malformed row.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/ascReviews.spec.ts
import { describe, expect, it } from "vitest";
import { mapAscReview } from "./ascReviews.js";

describe("mapAscReview", () => {
  const raw = {
    id: "REV123",
    attributes: {
      rating: 4,
      title: "Great app",
      body: "Love the localization feature",
      reviewerNickname: "asoFan",
      createdDate: "2026-07-01T12:00:00Z",
      territory: "USA",
    },
  };

  it("normalizes a review row and lowercases the territory to country", () => {
    const r = mapAscReview(raw)!;
    expect(r.ascReviewId).toBe("REV123");
    expect(r.id).toBe("REV123");
    expect(r.rating).toBe(4);
    expect(r.title).toBe("Great app");
    expect(r.content).toBe("Love the localization feature");
    expect(r.author).toBe("asoFan");
    expect(r.country).toBe("usa");
    expect(r.createdDate).toBe("2026-07-01T12:00:00Z");
    expect(r.responseState).toBe("none");
    expect(r.existingResponseId).toBeUndefined();
  });

  it("reads an existing response into responseState + existingResponseId", () => {
    const withResp = {
      ...raw,
      relationships: { response: { data: { id: "RESP9", type: "customerReviewResponses" } } },
    };
    const r = mapAscReview(withResp)!;
    expect(r.responseState).toBe("published");
    expect(r.existingResponseId).toBe("RESP9");
  });

  it("returns null for a row missing id or body", () => {
    expect(mapAscReview({ id: "X", attributes: { rating: 5 } })).toBeNull();
    expect(mapAscReview({ attributes: { body: "hi", rating: 5 } })).toBeNull();
    expect(mapAscReview(null)).toBeNull();
  });

  it("coerces a missing rating to null rather than dropping the row", () => {
    const noRating = { id: "R2", attributes: { body: "text", reviewerNickname: "x" } };
    expect(mapAscReview(noRating)!.rating).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/ascReviews.spec.ts`
Expected: FAIL — `mapAscReview` is not exported / module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/ascReviews.ts
/**
 * Authenticated App Store Connect Customer Reviews ingest.
 *
 * Reads the full `customerReviews` corpus (keyed by a STABLE ascReviewId that the
 * public RSS feed lacks) and normalizes it to `AscReview` — a SUPERSET of the RSS
 * `Review` type, so it feeds reviewSentiment.ts unchanged. Pure + fetch-injected
 * like ascRead.ts / ascWrite.ts; honest states, never throws into the audit.
 *
 * The `.p8` never reaches this module — only the short-lived JWT.
 */

/** A single authenticated ASC review. Superset of reviewSentiment.ts `Review`. */
export type AscReview = {
  id: string; // dedup/identity key for reviewSentiment `Review` compatibility (NOT the response target)
  author: string;
  rating: number | null;
  title: string;
  content: string;
  version: string;
  country: string;
  ascReviewId: string; // stable ASC id — the response target
  createdDate: string;
  responseState: "none" | "published";
  existingResponseId?: string | undefined;
};

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function coerceRating(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Map one ASC `customerReviews` data row to an AscReview, or null if malformed. */
export function mapAscReview(raw: unknown): AscReview | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id);
  const attrs = (o.attributes ?? {}) as Record<string, unknown>;
  const content = str(attrs.body);
  if (!id || !content.trim()) return null;

  const rels = (o.relationships ?? {}) as Record<string, unknown>;
  const respData = ((rels.response as Record<string, unknown>)?.data ?? null) as
    | { id?: unknown }
    | null;
  const existingResponseId = respData && str(respData.id) ? str(respData.id) : undefined;

  return {
    id,
    ascReviewId: id,
    author: str(attrs.reviewerNickname),
    rating: coerceRating(attrs.rating),
    title: str(attrs.title),
    content,
    version: str(attrs.appVersionString),
    country: str(attrs.territory).toLowerCase(),
    createdDate: str(attrs.createdDate),
    responseState: existingResponseId ? "published" : "none",
    existingResponseId,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/ascReviews.spec.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/engine/ascReviews.ts src/engine/ascReviews.spec.ts
git commit -m "feat(reviews): AscReview type + pure mapAscReview normalizer"
```

---

### Task 2: `ascReviews.ts` — authenticated fetch with paging + honest states

Add the network-facing `fetchAscReviews`, using the pure mapper from Task 1. Bounded cursor paging; 401/403 → honest state; other failure → honest state; never throws.

**Files:**
- Modify: `cloud/src/engine/ascReviews.ts`
- Test: `cloud/src/engine/ascReviews.spec.ts`

**Interfaces:**
- Consumes: `mapAscReview` (Task 1); `FetchLike` from `./ascWrite.js`; `ASC_BASE` from `./ascWrite.js`.
- Produces:
  - `type AscReviewsResult = { state: "ok"; reviews: AscReview[] } | { state: "permission_required" } | { state: "unavailable" }`.
  - `function fetchAscReviews(fetchFn: FetchLike, opts: { token: string; appId: string; maxPages?: number; maxReviews?: number }): Promise<AscReviewsResult>`.

- [ ] **Step 1: Write the failing test**

```ts
// append to cloud/src/engine/ascReviews.spec.ts
import { fetchAscReviews } from "./ascReviews.js";

function page(ids: string[], next?: string) {
  return {
    ok: true,
    json: async () => ({
      data: ids.map((id) => ({ id, attributes: { body: `body ${id}`, rating: 5, territory: "USA" } })),
      links: next ? { next } : {},
    }),
  } as unknown as Response;
}

describe("fetchAscReviews", () => {
  it("follows cursor paging up to maxPages and returns ok with all reviews", async () => {
    const calls: string[] = [];
    const fetchFn = async (url: string) => {
      calls.push(url);
      return url.includes("cursor=2")
        ? page(["C", "D"])
        : page(["A", "B"], "https://api.appstoreconnect.apple.com/v1/apps/1/customerReviews?cursor=2");
    };
    const res = await fetchAscReviews(fetchFn, { token: "t", appId: "1", maxPages: 5 });
    expect(res.state).toBe("ok");
    if (res.state === "ok") expect(res.reviews.map((r) => r.id)).toEqual(["A", "B", "C", "D"]);
    expect(calls.length).toBe(2);
  });

  it("returns permission_required on 401/403", async () => {
    const fetchFn = async () => ({ ok: false, status: 403 }) as Response;
    expect((await fetchAscReviews(fetchFn, { token: "t", appId: "1" })).state).toBe("permission_required");
  });

  it("returns unavailable on other non-OK and never throws on a network error", async () => {
    const bad = async () => ({ ok: false, status: 500 }) as Response;
    expect((await fetchAscReviews(bad, { token: "t", appId: "1" })).state).toBe("unavailable");
    const boom = async () => { throw new Error("network"); };
    expect((await fetchAscReviews(boom, { token: "t", appId: "1" })).state).toBe("unavailable");
  });

  it("stops at maxReviews", async () => {
    const fetchFn = async () => page(["A", "B", "C"]);
    const res = await fetchAscReviews(fetchFn, { token: "t", appId: "1", maxReviews: 2 });
    if (res.state === "ok") expect(res.reviews.length).toBe(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/ascReviews.spec.ts`
Expected: FAIL — `fetchAscReviews` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to cloud/src/engine/ascReviews.ts
import { ASC_BASE, type FetchLike } from "./ascWrite.js";

export type AscReviewsResult =
  | { state: "ok"; reviews: AscReview[] }
  | { state: "permission_required" }
  | { state: "unavailable" };

const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_REVIEWS = 500;

/**
 * READ-ONLY authenticated corpus fetch. Bounded cursor paging. Honest states:
 * 401/403 → permission_required (role gap); any other non-OK or thrown error →
 * unavailable. NEVER throws — a read limitation must not fail or slow the audit.
 */
export async function fetchAscReviews(
  fetchFn: FetchLike,
  opts: { token: string; appId: string; maxPages?: number; maxReviews?: number },
): Promise<AscReviewsResult> {
  const maxPages = Math.max(1, opts.maxPages ?? DEFAULT_MAX_PAGES);
  const maxReviews = Math.max(1, opts.maxReviews ?? DEFAULT_MAX_REVIEWS);
  const auth = { authorization: `Bearer ${opts.token}` };
  const reviews: AscReview[] = [];

  let url: string | null =
    `${ASC_BASE}/apps/${encodeURIComponent(opts.appId)}/customerReviews` +
    `?include=response&limit=200&sort=-createdDate`;

  for (let page = 0; page < maxPages && url; page++) {
    let res: Response;
    try {
      res = await fetchFn(url, { headers: auth });
    } catch {
      return { state: "unavailable" };
    }
    if (!res.ok) {
      return res.status === 401 || res.status === 403
        ? { state: "permission_required" }
        : { state: "unavailable" };
    }
    const body = (await res.json().catch(() => ({}))) as {
      data?: unknown[];
      links?: { next?: string };
    };
    for (const row of body.data ?? []) {
      const mapped = mapAscReview(row);
      if (mapped) reviews.push(mapped);
      if (reviews.length >= maxReviews) return { state: "ok", reviews };
    }
    url = body.links?.next ?? null;
  }
  return { state: "ok", reviews };
}
```

Note: the `?include=response` embeds the response linkage so `mapAscReview` sees `relationships.response.data.id` on the same row.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/ascReviews.spec.ts`
Expected: PASS (all tests, Task 1 + Task 2).

- [ ] **Step 5: Typecheck + commit**

```bash
npx tsc --noEmit
git add src/engine/ascReviews.ts src/engine/ascReviews.spec.ts
git commit -m "feat(reviews): authenticated fetchAscReviews with paging + honest states"
```

---

### Task 3: `reviewResponseDraft.ts` — grounded, length-capped draft (pure, no network)

Generate a developer-response draft from an `AscReview` + injected `Reasoner`. Grounded (drop hallucinated content), length-capped with a `truncated` flag, degrade to a safe templated draft on model failure. No network.

**Files:**
- Create: `cloud/src/engine/reviewResponseDraft.ts`
- Test: `cloud/src/engine/reviewResponseDraft.spec.ts`

**Interfaces:**
- Consumes: `AscReview` from `./ascReviews.js`; `Reasoner` from `./reviewSentiment.js`; `APP_STORE_RESPONSE_MAX` from `./ascReviewResponses.js` (defined in Task 4 — declared here as the constant value 5970; Task 4 exports it).
- Produces:
  - `type ResponseDraft = { ascReviewId: string; text: string; grounded: boolean; truncated: boolean }`.
  - `function templatedDraft(review: AscReview): string` — deterministic fallback grounded in the star rating.
  - `function draftResponse(review: AscReview, reasoner?: Reasoner): Promise<ResponseDraft>`.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/reviewResponseDraft.spec.ts
import { describe, expect, it } from "vitest";
import { draftResponse, templatedDraft } from "./reviewResponseDraft.js";
import type { AscReview } from "./ascReviews.js";

const review: AscReview = {
  id: "R1", ascReviewId: "R1", author: "sam", rating: 2,
  title: "Crashes on launch", content: "The app crashes every time I open it on iOS 18.",
  version: "3.1.0", country: "usa", createdDate: "2026-07-01T00:00:00Z", responseState: "none",
};

describe("templatedDraft", () => {
  it("produces a low-rating apology for a 1-2 star review", () => {
    const t = templatedDraft(review);
    expect(t.toLowerCase()).toContain("sorry");
    expect(t.length).toBeGreaterThan(0);
  });
  it("produces a thank-you for a 4-5 star review", () => {
    const t = templatedDraft({ ...review, rating: 5 });
    expect(t.toLowerCase()).toContain("thank");
  });
});

describe("draftResponse", () => {
  it("uses the reasoner output when grounded and marks grounded:true", async () => {
    const reasoner = async () => "Sorry about the crash on iOS 18 — a fix is on the way.";
    const d = await draftResponse(review, reasoner);
    expect(d.ascReviewId).toBe("R1");
    expect(d.grounded).toBe(true);
    expect(d.text).toContain("crash");
    expect(d.truncated).toBe(false);
  });

  it("degrades to the templated draft when the reasoner throws", async () => {
    const reasoner = async () => { throw new Error("model down"); };
    const d = await draftResponse(review, reasoner);
    expect(d.grounded).toBe(false);
    expect(d.text).toBe(templatedDraft(review));
  });

  it("degrades to templated when the reasoner returns empty/garbage", async () => {
    expect((await draftResponse(review, async () => "")).grounded).toBe(false);
    expect((await draftResponse(review, async () => "   ")).grounded).toBe(false);
  });

  it("truncates to the length cap and sets truncated:true", async () => {
    const long = "x".repeat(7000);
    const d = await draftResponse(review, async () => long);
    expect(d.text.length).toBe(5970);
    expect(d.truncated).toBe(true);
  });

  it("uses the templated draft when no reasoner is provided", async () => {
    const d = await draftResponse(review);
    expect(d.grounded).toBe(false);
    expect(d.text).toBe(templatedDraft(review));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/reviewResponseDraft.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/reviewResponseDraft.ts
/**
 * Pure, no-network developer-response DRAFT generation. Grounded in the review
 * text, length-capped to Apple's limit, degrades to a safe templated draft on any
 * reasoner failure. NEVER publishes — publishResponse (ascReviewResponses.ts) is a
 * separate call with a human gate between.
 */
import type { AscReview } from "./ascReviews.js";
import type { Reasoner } from "./reviewSentiment.js";
import { APP_STORE_RESPONSE_MAX } from "./ascReviewResponses.js";

export type ResponseDraft = {
  ascReviewId: string;
  text: string;
  grounded: boolean;
  truncated: boolean;
};

/** Deterministic fallback grounded ONLY in the star rating — never a promise. */
export function templatedDraft(review: AscReview): string {
  const low = review.rating !== null && review.rating <= 2;
  return low
    ? "We're sorry the app didn't meet your expectations. Thank you for the detailed feedback — it helps us prioritize what to fix."
    : "Thank you for taking the time to leave a review — we really appreciate the support and are glad you're enjoying the app.";
}

/** Build the model prompt: reply grounded ONLY in this review's text. */
function buildPrompt(review: AscReview): string {
  return [
    "You are the app's developer writing a PUBLIC reply to this App Store review.",
    "Reply ONLY to what the review actually says. Do NOT promise specific features,",
    "dates, or fixes that the review does not mention. Be brief, warm, and human.",
    "",
    `Review (${review.rating ?? "?"}★): ${review.title}\n${review.content}`,
    "",
    "Return ONLY the reply text, no preamble.",
  ].join("\n");
}

/** True when the draft shares meaningful, non-trivial word overlap with the review
 *  (a coarse anti-hallucination check: a reply about nothing in the review is dropped). */
function isGrounded(text: string, review: AscReview): boolean {
  const t = text.toLowerCase();
  if (!t.trim()) return false;
  const words = `${review.title} ${review.content}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);
  if (words.length === 0) return true; // nothing to ground against → accept
  return words.some((w) => t.includes(w));
}

export async function draftResponse(review: AscReview, reasoner?: Reasoner): Promise<ResponseDraft> {
  const cap = (s: string): { text: string; truncated: boolean } =>
    s.length > APP_STORE_RESPONSE_MAX
      ? { text: s.slice(0, APP_STORE_RESPONSE_MAX), truncated: true }
      : { text: s, truncated: false };

  if (reasoner) {
    try {
      const raw = (await reasoner(buildPrompt(review))).trim();
      if (raw && isGrounded(raw, review)) {
        const { text, truncated } = cap(raw);
        return { ascReviewId: review.ascReviewId, text, grounded: true, truncated };
      }
    } catch {
      // fall through to templated
    }
  }
  return {
    ascReviewId: review.ascReviewId,
    text: templatedDraft(review),
    grounded: false,
    truncated: false,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/reviewResponseDraft.spec.ts`
Expected: PASS. (Requires Task 4's `APP_STORE_RESPONSE_MAX` export — implement Task 4 Step 3's constant first if running strictly in order; see note below.)

> **Ordering note:** `reviewResponseDraft.ts` imports `APP_STORE_RESPONSE_MAX` from `ascReviewResponses.ts`. If executing strictly task-by-task, create `ascReviewResponses.ts` with just the exported constant line (`export const APP_STORE_RESPONSE_MAX = 5970;`) before running this task's Step 4, then complete the rest of Task 4. This keeps the constant defined in exactly one place.

- [ ] **Step 5: Commit**

```bash
git add src/engine/reviewResponseDraft.ts src/engine/reviewResponseDraft.spec.ts
git commit -m "feat(reviews): grounded, length-capped response drafts with safe degrade"
```

---

### Task 4: `ascReviewResponses.ts` — approve→push publish with dry-run

Publish an approved draft: create (`POST`) when none exists, update (`PATCH`) when one does. `dryRun` returns the exact body without writing. Validates length. Throws `AscWriteError` (token-free) on failure.

**Files:**
- Create: `cloud/src/engine/ascReviewResponses.ts`
- Test: `cloud/src/engine/ascReviewResponses.spec.ts`

**Interfaces:**
- Consumes: `FetchLike`, `ASC_BASE`, `AscWriteError`, `ascError` from `./ascWrite.js`.
- Produces:
  - `const APP_STORE_RESPONSE_MAX = 5970`.
  - `type PublishResult = { ok: true; ascReviewId: string; responseId: string; mode: "created" | "updated"; dryRun?: true; body?: unknown }`.
  - `function buildResponseBody(ascReviewId: string, text: string): unknown` (pure).
  - `function publishResponse(fetchFn: FetchLike, opts: { token: string; ascReviewId: string; text: string; existingResponseId?: string; dryRun?: boolean }): Promise<PublishResult>`.

> **Note:** `ascError` is a module-private helper in `ascWrite.ts` (not exported). Before Task 4, export it: change `async function ascError(` to `export async function ascError(` in `cloud/src/engine/ascWrite.ts` (around line 832). This is a one-line visibility change; commit it as part of Task 4.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/ascReviewResponses.spec.ts
import { describe, expect, it } from "vitest";
import { APP_STORE_RESPONSE_MAX, buildResponseBody, publishResponse } from "./ascReviewResponses.js";

describe("buildResponseBody", () => {
  it("builds a customerReviewResponses create body linking the review", () => {
    const body = buildResponseBody("REV1", "thanks") as any;
    expect(body.data.type).toBe("customerReviewResponses");
    expect(body.data.attributes.responseBody).toBe("thanks");
    expect(body.data.relationships.review.data.id).toBe("REV1");
  });
});

describe("publishResponse", () => {
  const ok = (id: string) =>
    ({ ok: true, json: async () => ({ data: { id } }) }) as unknown as Response;

  it("POSTs a new response when no existingResponseId (mode created)", async () => {
    let method = "";
    const fetchFn = async (_u: string, init?: RequestInit) => {
      method = init?.method ?? "GET";
      return ok("RESP1");
    };
    const res = await publishResponse(fetchFn, { token: "t", ascReviewId: "REV1", text: "hi" });
    expect(method).toBe("POST");
    expect(res.mode).toBe("created");
    expect(res.responseId).toBe("RESP1");
  });

  it("PATCHes when an existingResponseId is supplied (mode updated)", async () => {
    let url = "";
    let method = "";
    const fetchFn = async (u: string, init?: RequestInit) => {
      url = u; method = init?.method ?? "GET";
      return ok("RESP9");
    };
    const res = await publishResponse(fetchFn, {
      token: "t", ascReviewId: "REV1", text: "edit", existingResponseId: "RESP9",
    });
    expect(method).toBe("PATCH");
    expect(url).toContain("customerReviewResponses/RESP9");
    expect(res.mode).toBe("updated");
  });

  it("dryRun returns the exact body and never calls fetch", async () => {
    let called = false;
    const fetchFn = async () => { called = true; return ok("X"); };
    const res = await publishResponse(fetchFn, {
      token: "t", ascReviewId: "REV1", text: "hi", dryRun: true,
    });
    expect(called).toBe(false);
    expect(res.dryRun).toBe(true);
    expect(res.body).toEqual(buildResponseBody("REV1", "hi"));
  });

  it("throws AscWriteError for text over the length cap (before any fetch)", async () => {
    let called = false;
    const fetchFn = async () => { called = true; return ok("X"); };
    await expect(
      publishResponse(fetchFn, { token: "t", ascReviewId: "R", text: "x".repeat(APP_STORE_RESPONSE_MAX + 1) }),
    ).rejects.toThrow(/length|too long|5970/i);
    expect(called).toBe(false);
  });

  it("throws AscWriteError on a non-OK write and the message omits the token", async () => {
    const fetchFn = async () =>
      ({ ok: false, status: 409, json: async () => ({ errors: [{ detail: "conflict" }] }) }) as unknown as Response;
    await expect(
      publishResponse(fetchFn, { token: "SECRET_TOKEN", ascReviewId: "R", text: "hi" }),
    ).rejects.toThrow(/(?!SECRET_TOKEN).*/);
    await publishResponse(fetchFn, { token: "SECRET_TOKEN", ascReviewId: "R", text: "hi" }).catch((e) => {
      expect(String(e.message)).not.toContain("SECRET_TOKEN");
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/ascReviewResponses.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/ascReviewResponses.ts
/**
 * Approve→push publish of a developer response to a customer review.
 *
 * Create-vs-update from existingResponseId: none → POST, present → PATCH
 * (idempotent edit). dryRun runs every lookup and returns the EXACT body without
 * writing (identical posture to applyAscMetadata). Validates length before send so
 * a rejected write can't happen. Throws AscWriteError (token-free) on failure.
 *
 * The `.p8` never reaches this module — only the short-lived JWT.
 */
import { ASC_BASE, AscWriteError, ascError, type FetchLike } from "./ascWrite.js";

/** Apple's developer-response max length. The single source of truth for the cap. */
export const APP_STORE_RESPONSE_MAX = 5970;

export type PublishResult = {
  ok: true;
  ascReviewId: string;
  responseId: string;
  mode: "created" | "updated";
  dryRun?: true;
  body?: unknown;
};

/** Pure body builder for a customerReviewResponses create/update. */
export function buildResponseBody(ascReviewId: string, text: string): unknown {
  return {
    data: {
      type: "customerReviewResponses",
      attributes: { responseBody: text },
      relationships: { review: { data: { type: "customerReviews", id: ascReviewId } } },
    },
  };
}

export async function publishResponse(
  fetchFn: FetchLike,
  opts: { token: string; ascReviewId: string; text: string; existingResponseId?: string; dryRun?: boolean },
): Promise<PublishResult> {
  const text = opts.text.trim();
  if (!text) throw new AscWriteError("Nothing to publish — the response text is empty.");
  if (text.length > APP_STORE_RESPONSE_MAX) {
    throw new AscWriteError(
      `Response is too long (${text.length} chars). Apple's limit is ${APP_STORE_RESPONSE_MAX}.`,
    );
  }

  const mode: "created" | "updated" = opts.existingResponseId ? "updated" : "created";
  const body = buildResponseBody(opts.ascReviewId, text);

  if (opts.dryRun) {
    return { ok: true, ascReviewId: opts.ascReviewId, responseId: opts.existingResponseId ?? "", mode, dryRun: true, body };
  }

  const auth = { authorization: `Bearer ${opts.token}`, "content-type": "application/json" };
  const url = opts.existingResponseId
    ? `${ASC_BASE}/customerReviewResponses/${encodeURIComponent(opts.existingResponseId)}`
    : `${ASC_BASE}/customerReviewResponses`;
  const method = opts.existingResponseId ? "PATCH" : "POST";

  // For PATCH, Apple wants the id inside data; add it without mutating the shared body.
  const sendBody = opts.existingResponseId
    ? { data: { ...(body as any).data, id: opts.existingResponseId } }
    : body;

  const res = await fetchFn(url, { method, headers: auth, body: JSON.stringify(sendBody) });
  if (!res.ok) throw await ascError(res, "publish the review response");

  const parsed = (await res.json().catch(() => ({}))) as { data?: { id?: string } };
  const responseId = parsed.data?.id ?? opts.existingResponseId ?? "";
  return { ok: true, ascReviewId: opts.ascReviewId, responseId, mode };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/engine/ascReviewResponses.spec.ts src/engine/reviewResponseDraft.spec.ts`
Expected: PASS (both files — Task 3 now resolves its `APP_STORE_RESPONSE_MAX` import).

- [ ] **Step 5: Typecheck + commit**

```bash
npx tsc --noEmit
git add src/engine/ascReviewResponses.ts src/engine/ascReviewResponses.spec.ts src/engine/ascWrite.ts
git commit -m "feat(reviews): approve→push publishResponse with dry-run + length guard"
```

---

### Task 5: Source-switch wiring — authenticated corpus into the sentiment path

Add a thin selector that feeds the authenticated corpus into `analyzeSentiment` when a credential is present, else the existing RSS path. This is the only change to existing review flow; RSS stays as the keyless fallback, never deleted.

**Files:**
- Create: `cloud/src/engine/reviewCorpus.ts`
- Test: `cloud/src/engine/reviewCorpus.spec.ts`

**Interfaces:**
- Consumes: `fetchAscReviews`, `AscReview` (Task 2); `fetchReviewsForBundle`, `analyzeSentiment`, `Review`, `ReviewSentiment`, `Reasoner` from `./reviewSentiment.js`; `FetchLike` / `FetchFn` types.
- Produces:
  - `type CorpusSource = "asc" | "rss"`.
  - `type CorpusResult = { source: CorpusSource; reviews: Review[]; sentiment: ReviewSentiment }`.
  - `function loadReviewCorpus(deps, opts): Promise<CorpusResult>` where a present-and-permitted ASC credential selects `"asc"`, otherwise falls back to `"rss"`.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/reviewCorpus.spec.ts
import { describe, expect, it } from "vitest";
import { loadReviewCorpus } from "./reviewCorpus.js";
import type { AscReview } from "./ascReviews.js";

const ascReview: AscReview = {
  id: "A1", ascReviewId: "A1", author: "x", rating: 5, title: "t", content: "great localization",
  version: "1.0", country: "usa", createdDate: "2026-07-01T00:00:00Z", responseState: "none",
};

describe("loadReviewCorpus", () => {
  it("uses the ASC corpus when a credential is present and permitted", async () => {
    const deps = {
      fetchAscReviews: async () => ({ state: "ok" as const, reviews: [ascReview] }),
      fetchReviewsForBundle: async () => { throw new Error("RSS should not be called"); },
      analyzeSentiment: async (reviews: any[]) => ({ n: reviews.length, score: 100, confidence: "ok" as const, label: "x", topics: [] }),
    };
    const res = await loadReviewCorpus(deps as any, { token: "t", appId: "1", bundleId: "com.x" });
    expect(res.source).toBe("asc");
    expect(res.reviews[0]!.id).toBe("A1");
    expect(res.sentiment.n).toBe(1);
  });

  it("falls back to RSS when no token is provided", async () => {
    const deps = {
      fetchAscReviews: async () => { throw new Error("ASC should not be called"); },
      fetchReviewsForBundle: async () => [{ id: "RSS1", author: "y", rating: 4, title: "t", content: "ok", version: "1", country: "us" }],
      analyzeSentiment: async (reviews: any[]) => ({ n: reviews.length, score: 75, confidence: "ok" as const, label: "x", topics: [] }),
    };
    const res = await loadReviewCorpus(deps as any, { appId: "1", bundleId: "com.x" });
    expect(res.source).toBe("rss");
    expect(res.reviews[0]!.id).toBe("RSS1");
  });

  it("falls back to RSS when the ASC read returns permission_required", async () => {
    const deps = {
      fetchAscReviews: async () => ({ state: "permission_required" as const }),
      fetchReviewsForBundle: async () => [{ id: "RSS2", author: "y", rating: 3, title: "t", content: "meh", version: "1", country: "us" }],
      analyzeSentiment: async (reviews: any[]) => ({ n: reviews.length, score: 50, confidence: "ok" as const, label: "x", topics: [] }),
    };
    const res = await loadReviewCorpus(deps as any, { token: "t", appId: "1", bundleId: "com.x" });
    expect(res.source).toBe("rss");
    expect(res.reviews[0]!.id).toBe("RSS2");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/reviewCorpus.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/reviewCorpus.ts
/**
 * Source-switch: feed the AUTHENTICATED ASC corpus into analyzeSentiment when a
 * credential is present and permitted; otherwise fall back to the keyless RSS
 * path. Both feed the identical sentiment engine — RSS is never deleted.
 */
import type { AscReview, AscReviewsResult } from "./ascReviews.js";
import type { FetchLike } from "./ascWrite.js";
import type { FetchFn } from "./itunes.js";
import type { Reasoner, Review, ReviewSentiment } from "./reviewSentiment.js";

export type CorpusSource = "asc" | "rss";
export type CorpusResult = { source: CorpusSource; reviews: Review[]; sentiment: ReviewSentiment };

export type CorpusDeps = {
  fetchAscReviews: (fetchFn: FetchLike, opts: { token: string; appId: string }) => Promise<AscReviewsResult>;
  fetchReviewsForBundle: (fetchFn: FetchFn, bundleId: string, opts?: { country?: string }) => Promise<Review[]>;
  analyzeSentiment: (reviews: Review[], reasoner?: Reasoner) => Promise<ReviewSentiment>;
};

export async function loadReviewCorpus(
  deps: CorpusDeps,
  opts: {
    appId: string;
    bundleId: string;
    token?: string;
    country?: string;
    ascFetch?: FetchLike;
    rssFetch?: FetchFn;
    reasoner?: Reasoner;
  },
): Promise<CorpusResult> {
  // Prefer the authenticated corpus when we have a token AND the read is permitted.
  if (opts.token && opts.ascFetch) {
    const res = await deps.fetchAscReviews(opts.ascFetch, { token: opts.token, appId: opts.appId });
    if (res.state === "ok") {
      const reviews: Review[] = res.reviews; // AscReview is a superset of Review
      return { source: "asc", reviews, sentiment: await deps.analyzeSentiment(reviews, opts.reasoner) };
    }
    // permission_required / unavailable → fall through to RSS
  }
  const rss = await deps.fetchReviewsForBundle(opts.rssFetch as FetchFn, opts.bundleId, { country: opts.country });
  return { source: "rss", reviews: rss, sentiment: await deps.analyzeSentiment(rss, opts.reasoner) };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/reviewCorpus.spec.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Full suite + typecheck + commit**

```bash
npm test
npx tsc --noEmit
git add src/engine/reviewCorpus.ts src/engine/reviewCorpus.spec.ts
git commit -m "feat(reviews): source-switch authenticated corpus into sentiment, RSS fallback"
```

---

## Self-Review

**Spec coverage:**
- Authenticated ingest → Tasks 1–2 (`ascReviews.ts`). ✓
- Feeds `reviewSentiment.ts` unchanged (superset type) → `AscReview` fields + Task 5 assignment `const reviews: Review[] = res.reviews`. ✓
- Grounded, length-capped, degrading draft → Task 3. ✓
- Human-gated approve→push publish with dry-run → Task 4 (`draftResponse` and `publishResponse` are separate calls; no combined path exists). ✓
- RSS preserved as keyless fallback → Task 5 source-switch. ✓
- Honest states (permission_required / unavailable, never throw on read) → Task 2. ✓
- Idempotent create-vs-update from response state → Task 4 (`existingResponseId`), sourced from `mapAscReview` (Task 1). ✓
- Token never in errors → Task 4 test asserts message omits the token; `ascError`/`AscWriteError` reused. ✓
- Single length cap source of truth → `APP_STORE_RESPONSE_MAX` defined once in Task 4, imported by Task 3. ✓

**Placeholder scan:** No TBD/TODO; every code step is complete. The one ordering dependency (Task 3 imports a Task 4 constant) is called out explicitly with the resolution.

**Type consistency:** `AscReview`, `ResponseDraft`, `PublishResult`, `AscReviewsResult`, `CorpusResult` names and fields match across tasks. `fetchAscReviews` signature in Task 2 matches its use in Task 5's `CorpusDeps`. `buildResponseBody`/`publishResponse` signatures consistent between Task 4 impl and test.

**Out-of-scope confirmed:** No route handlers, UI, or MCP tools — matches the spec's Non-Goals.
