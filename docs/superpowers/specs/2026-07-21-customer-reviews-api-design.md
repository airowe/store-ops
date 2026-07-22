# Customer Reviews API — Design

**Date:** 2026-07-21
**Status:** Approved (design), pending implementation plan
**Area:** ASC engine (`cloud/src/engine/`)
**Related:** `reviewSentiment.ts` (#95), `ascWrite.ts` approve→push, `ascAnalytics.ts` honest-state pattern

## Problem

ShipASO reads App Store reviews today via Apple's **public RSS customer-reviews
feed** (`reviewSentiment.ts`). The RSS feed is keyless but lossy: it is a
truncated, unstable sample, carries no stable review identity, and — critically —
offers **no way to reply**. The official App Store Connect **Customer Reviews
API** returns the complete review corpus keyed by a stable ASC review id, and
exposes `customerReviewResponses` for posting **developer responses**.

This spec adds authenticated review ingest (feeding the existing sentiment
engine) and an AI-drafted developer-response path that publishes through the same
human-gated approve→push flow as metadata writes.

## Goals

- Ingest the authenticated `customerReviews` corpus (rating, title, body,
  reviewer nickname, territory, `createdDate`, stable ASC review id, existing
  response state) for an app.
- Feed that corpus into the existing `reviewSentiment.ts` engine **unchanged**,
  as a superset of its current `Review` type.
- Draft a developer response per review — grounded in the review text, never
  fabricating facts or promises, length-capped to Apple's limit.
- Publish responses through a **human-gated** approve→push write, with a
  `dryRun` that returns the exact body without writing.
- Preserve the RSS path as the keyless/unauthenticated fallback — never delete
  it.

## Non-Goals (explicitly out of scope for this spec)

- HTTP route handlers in `src/api/index.ts` — the plan will name the integration
  points; the engine modules are the deliverable (consistent with existing
  engine specs).
- Mobile/web approve→push **UI**.
- MCP tool surface additions.
- Auto-publishing responses. **No response is ever posted without an explicit
  human approval click.** (Approval posture decided: draft-only, human approves
  every response.)
- Bulk-approve and opt-in auto-response — deferred; not in this spec.

## Architecture

Three new pure, `FetchLike`-injected modules under `cloud/src/engine/`, mirroring
the existing `ascRead` / `ascWrite` / `ascAnalytics` split. The load-bearing
boundary: **draft generation (pure, no side effects) is fully separated from the
publish write.** Every draft can be generated and inspected with zero risk to the
Apple account.

### `ascReviews.ts` — read

Authenticated ingest of `customerReviews` for an app.

- Endpoint: `GET /apps/{id}/customerReviews` with cursor paging (bounded page
  count, following the `fetchReviews` bounded-pagination discipline).
- Normalizes each row to `AscReview` (below).
- Reads each review's response state from Apple (`customerReviewResponses`
  relationship) — **never assumed**, so the surface can't claim "replied" when it
  isn't and re-runs can't double-post.
- Honest states, never throws into the audit: 401/403 → `permission_required`;
  any other non-OK → `unavailable`; on `unavailable`/keyless the read path
  degrades to the RSS fallback rather than erroring.

```ts
/** A single authenticated ASC review. Superset of reviewSentiment.ts `Review`. */
export type AscReview = {
  // — fields that overlap reviewSentiment.ts `Review` (feed it unchanged) —
  id: string;              // dedup/identity key for reviewSentiment `Review` compatibility
                           //   (NOT the response target — see ascReviewId below)
  author: string;          // reviewer nickname
  rating: number | null;   // 1–5
  title: string;
  content: string;
  version: string;
  country: string;         // territory, lowercased to match RSS `country`
  // — new fields the authenticated API adds —
  ascReviewId: string;     // stable ASC id — the response target (RSS lacks this)
  createdDate: string;     // ISO
  responseState: "none" | "published";
  existingResponseId?: string | undefined; // present iff responseState === "published"
};
```

### `reviewResponseDraft.ts` — pure, no network

Takes an `AscReview` + injected `Reasoner` (the same provider-agnostic
`(prompt) => Promise<string>` type as `reviewSentiment.ts`) and produces a draft.

- **Grounded** in the review text — guardrailed the way
  `reconcileReasonedTopics` guards sentiment: no fabricated facts or promises;
  the draft must not assert features/fixes not implied by the review.
- **Length-capped** to Apple's developer-response limit; flags `truncated:true`
  when the model overran and the draft was trimmed.
- **Degrades** on model error/garbage to a safe templated response grounded in
  the star rating (e.g. a plain thank-you) — never a hallucinated promise. Same
  degrade-to-deterministic rule as `analyzeSentiment`.
- Never touches the network.

```ts
export type ResponseDraft = {
  ascReviewId: string;     // unambiguous approve target
  text: string;
  grounded: boolean;       // false → fell back to the templated draft
  truncated: boolean;      // true → trimmed to Apple's length limit
};

export function draftResponse(review: AscReview, reasoner?: Reasoner): Promise<ResponseDraft>;
```

### `ascReviewResponses.ts` — write (approve→push)

Publishes an approved draft.

- Create-vs-update from `responseState`: `none` → `POST customerReviewResponses`;
  `published` → `PATCH customerReviewResponses/{existingResponseId}` (idempotent
  edit). Mirrors the idempotent `pickOngoingRequest` create-vs-reuse in
  `ascAnalytics.ts`.
- `dryRun` runs every lookup and returns the **exact** request body without
  writing — identical posture to `applyAscMetadata`.
- Validates length before sending, so we never trigger a rejected write.
- Typed `AscWriteError` on failure; the error text never contains the token.

```ts
export type PublishResult = {
  ok: true;
  ascReviewId: string;
  responseId: string;      // created or updated
  mode: "created" | "updated";
  dryRun?: true;
  body?: unknown;          // exact body sent / would-be-sent under dryRun
};

export function publishResponse(
  fetchFn: FetchLike,
  opts: { token: string; ascReviewId: string; text: string;
          existingResponseId?: string; dryRun?: boolean },
): Promise<PublishResult>;
```

## Data Flow

**Read path (ingest → sentiment):**
```
resolveApp → mintAscJwt → ascReviews.fetchAscReviews(fetchFn, {token, appId})
  → AscReview[]  (superset of RSS Review)
  → reviewSentiment.analyzeSentiment(reviews, reasoner)   [UNCHANGED]
```
`AscReview` extends the existing `Review` shape, so `analyzeSentiment`,
`extractTopics`, and `reviewKeywordCandidates` work with no edit. The only wiring
change is a **source switch**: when an ASC credential is present, ingest comes
from `ascReviews`; otherwise the existing RSS path. Both feed the identical
sentiment engine — RSS stays as the keyless fallback, never deleted.

**Response path (draft → approve → push):**
```
AscReview → reviewResponseDraft.draftResponse(review, reasoner) → ResponseDraft
  → [human reviews each draft in the approve→push surface]
  → ascReviewResponses.publishResponse(fetchFn, {token, ascReviewId, text, existingResponseId, dryRun})
        dryRun:true  → returns exact POST/PATCH body, writes nothing
        dryRun:false → POST (or PATCH) → published
```
`draftResponse` and `publishResponse` are separate functions sequenced by the
orchestration layer with a **human gate between them** — no call ever drafts and
pushes together.

## Error Handling & Edge Cases

| Case | Behavior |
|------|----------|
| Read 401/403 (role gap) | `permission_required` honest state; audit continues; no fake "0 reviews" |
| Read other non-OK | `unavailable`; read degrades to RSS fallback |
| No token / keyless | RSS read (existing behavior); response drafting unavailable, says so |
| Apple response length limit | `draftResponse` caps + flags `truncated`; publish validates before send |
| Response already exists | `responseState:"published"` → PATCH (edit), idempotent; no duplicate |
| Model failure on draft | Degrade to safe templated response; never a hallucinated promise |
| Token safety | `.p8` never reaches these modules (only the short-lived JWT); no error text contains the token |

## Testing (TDD)

Each module gets a colocated `*.spec.ts` with an injected fake `fetchFn` and fake
`reasoner` — no network, no live model. Matches how `ascWrite.spec.ts` and
`reviewSentiment.spec.ts` already test the write and analysis paths.

- **`ascReviews.spec.ts`** — cursor paging + bounded page count; `AscReview`
  normalization (territory lowercasing, rating coercion, response-state read);
  `permission_required` on 401/403; `unavailable` → RSS fallback; never throws.
- **`reviewResponseDraft.spec.ts`** — groundedness (a draft asserting an
  unreviewed feature is rejected/degraded); truncation flag at the length cap;
  degrade-to-templated on reasoner error/garbage; no network.
- **`ascReviewResponses.spec.ts`** — create-vs-update selection from
  `responseState`; `dryRun` returns the exact body and writes nothing; length
  validation before send; `AscWriteError` never contains the token.

## Honesty Discipline (carried from the codebase)

- Sample size / corpus completeness stays honest — authenticated corpus is
  labeled distinctly from the RSS sample where both could appear.
- `responseState` is **read from Apple, never assumed** — the UI can't claim
  "replied" when it isn't.
- Drafts are grounded in real review text; hallucinated content is dropped or
  degraded, never shipped.
- Every response is human-approved before it becomes a public, named reply.

## Integration Points (named, not built here)

- `src/api/index.ts` — routes to expose ingest, draft, and approve→push.
- Web/mobile approve→push UI — reuse the metadata approve→push surface.
- `src/mcp/tools.ts` — a potential read-only `review_corpus` audit tool later.
