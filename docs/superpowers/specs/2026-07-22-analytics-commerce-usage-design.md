# Analytics — Commerce + Usage Report Categories — Design

**Date:** 2026-07-22
**Status:** Approved (design), pending implementation plan
**Area:** ASC engine (`cloud/src/engine/`) + cron (`analyticsIngest.ts`) + D1 + routes
**Related:** `analyticsEngagement.ts` (Phase 2 ingest), `ascAnalytics.ts` (request lifecycle), `analyticsIngest.ts` (cron), `conversionMovement.ts`, `analytics_engagement` table + `/analytics/engagement` route

## Problem

ShipASO ingests exactly one Analytics Reports category — `APP_STORE_ENGAGEMENT`
(impressions, product-page views, downloads). The code itself flags the gap:
`analyticsEngagement.ts` filters to Engagement and its comment notes "Commerce/Usage
are later phases." That leaves the ASO funnel half-measured: we see
impressions→views→downloads but **not the revenue outcome (COMMERCE)** or the
**engagement/retention outcome (APP_USAGE)**.

This spec adds the `COMMERCE` and `APP_USAGE` categories by **generalizing** the
existing (already category-agnostic) graph traversal into a shared core, with a
thin per-category adapter for each. It leans into the existing parser's honesty
discipline to handle a hard constraint: **Apple publishes no TSV column schema**
for these reports (only App Crashes' headers are verifiable), and headers carry a
report version that can change.

## Goals

- Add `COMMERCE` and `APP_USAGE` ingest alongside Engagement, reusing one graph
  traversal.
- Persist each category's series to its own D1 table; surface each via an
  own-D1 read route (no credential), mirroring `/analytics/engagement`.
- **Never fabricate a metric.** An unmapped/absent column is omitted, never
  written as `0` — the existing `EngagementMetrics` rule, applied to all
  categories.
- **Capture the raw header row** (+ report version) per ingested instance, so a
  live-key reconcile can extend a `COLUMN_MAP` without guessing in code.
- Preserve Engagement behavior exactly — the refactor onto the shared core is
  behavior-neutral, gated by the existing `analyticsEngagement.spec.ts`.

## Non-Goals (out of scope for this spec)

- `FRAMEWORK_USAGE` and `PERFORMANCE` categories (dev telemetry; overlaps the
  `asc-crash-triage` skill; off the ASO mission).
- The **Sales and Finance Reports API** (a separate, older API — not Analytics
  Reports; could be a future spec).
- Web/mobile **UI** for the new commerce/usage surfaces.
- **Automated** live-key reconcile of the `COLUMN_MAP` (this spec captures the
  headers; acting on them is manual / a later step).

## Confirmed Facts (verified 2026-07-22)

- `AnalyticsReport.category` enum (source: Apple `analyticsreport/attributes-data.dictionary.json`):
  `APP_USAGE`, `APP_STORE_ENGAGEMENT`, `COMMERCE`, `FRAMEWORK_USAGE`, `PERFORMANCE`.
  **The commerce value is bare `COMMERCE`, NOT `APP_STORE_COMMERCE`.**
- COMMERCE report names (Apple help): App Store Downloads, App Store Pre-orders,
  App Store Purchases, Subscription Event, Subscription State.
- APP_USAGE report names (Apple help): App Sessions, App Store Installations and
  Deletions, App Crashes, App Clip Usage, App Store Opt-in.
- **Only App Crashes has a VERIFIED header row**: `Date`, `App Name`,
  `App Apple Identifier`, `App Version`, `Device`, `Platform Version`, `Crashes`,
  `Unique Devices`. All other column names are inferred from help prose and MUST
  be treated as best-effort until reconciled against a real downloaded instance.

## Architecture

One shared traversal, three thin adapters. The risky async-graph logic lives
once; each category contributes only a `COLUMN_MAP`, a row type, and a table.

### `analyticsReportIngest.ts` — shared core (new)

Extract the category-agnostic parts of today's `analyticsEngagement.ts`:

- `parseReportRows(text: string, columnMap: ColumnMap): { rows: ReportRow[]; header: string }`
  — the generic parser (delimiter inference, case/space-insensitive header match
  via the injected map, unknown columns ignored, absent metric omitted, no-date
  drop). Returns the parsed rows AND the raw header line (for capture). Pure.
- `ingestReport(fetchFn, gunzip, opts: { token; requestId; category; granularity?; columnMap })`
  — the graph walk (reports filtered by `category` → instances by granularity →
  segments → signed-URL download → gunzip → parse), returning typed rows,
  instance count, and captured headers. Same `not_ready`/`unavailable` honest
  states; never throws.

```ts
export type ColumnMap = Record<string, string>; // normalized header → row field
export type ReportRow = { date: string } & Record<string, string | number | undefined>;

export type ReportIngestResult =
  | { ok: true; rows: ReportRow[]; instances: number; headers: string[] }
  | { ok: false; reason: "not_ready" | "unavailable" };

export function parseReportRows(text: string, columnMap: ColumnMap):
  { rows: ReportRow[]; header: string };

export function ingestReport(
  fetchFn: FetchLike, gunzip: Gunzip,
  opts: { token: string; requestId: string; category: string; granularity?: string; columnMap: ColumnMap },
): Promise<ReportIngestResult>;
```

### `analyticsEngagement.ts` — refactored to an adapter

Keeps `EngagementRow` + `COLUMN_MAP` (unchanged strings) but delegates the walk
to `ingestReport(category: "APP_STORE_ENGAGEMENT", columnMap: COLUMN_MAP)`.
Public API (`ingestEngagement`, `parseEngagementRows`, `EngagementRow`,
`gunzipText`, `Gunzip`) preserved so callers and its spec don't change.

### `analyticsCommerce.ts` — adapter (new)

- Category `COMMERCE`.
- `CommerceRow = { date; source?; contentName?; purchaseType?; sales?; proceeds?;
  payingUsers?; ... subscription fields }` — every metric OPTIONAL.
- `COMMERCE_COLUMN_MAP` seeded from Apple's confirmed signals (best-effort;
  reconciled via captured headers).

### `analyticsUsage.ts` — adapter (new)

- Category `APP_USAGE`.
- `UsageRow = { date; appVersion?; device?; sessions?; activeDevices?;
  installations?; deletions?; crashes?; uniqueDevices?; ... }` — every metric
  OPTIONAL. `crashes` / `uniqueDevices` use the VERIFIED App Crashes headers.
- `USAGE_COLUMN_MAP` seeded from confirmed App Crashes headers + best-effort rest.

### D1 — tables + helpers + header capture

- `analytics_commerce` / `analytics_usage` — parallel to `analytics_engagement`,
  each with a conflict key over `(app_id, date, <dimension cols>)`.
- `upsertCommerceRows` / `upsertUsageRows`, `getCommerceSeries` / `getUsageSeries`
  — mirror `upsertEngagementRows` / `getEngagementSeries`.
- `analytics_report_headers(app_id, category, report_version, header_row,
  captured_at)` + `recordReportHeaders(...)` — the reconcile aid. Stores Apple's
  actual header line so a map gap is a visible, one-line fix, not a guess.

### Cron — `analyticsIngest.ts`

Loop over `["APP_STORE_ENGAGEMENT", "COMMERCE", "APP_USAGE"]` per app (each with
its adapter's map + upsert). **These category strings are intentionally
asymmetric** — Engagement's real enum value is `APP_STORE_ENGAGEMENT` while the
others are bare `COMMERCE` / `APP_USAGE` (verified against Apple's enum). Do NOT
"normalize" them to a common prefix — the bare forms are correct. Per-app AND
per-category isolation: one failing category never aborts the app or the run;
prior data stays intact.

### Routes — `src/api/index.ts`

- `GET /apps/:id/analytics/commerce`
- `GET /apps/:id/analytics/usage`

Own-D1 read (no credential, no ASC call), owned-app guard, honest
`state: "measured" | "no_data"` — mirroring `analyticsEngagementRoute`.

## Data Flow

```
status.requestId (ascAnalytics — unchanged)
 → ingestReport(fetchFn, gunzip, {token, requestId, category, columnMap})
     reports(filter[category]=<CATEGORY>) → instances(filter[granularity]) → segments
       → download signed URL → gunzip → parseReportRows(text, columnMap)
     capture raw header row (line 1) per instance
 → { ok, rows, instances, headers } | { ok:false, reason:"not_ready"|"unavailable" }
 → upsert<Category>Rows(own D1)  +  recordReportHeaders(category, version, header)
```

## Honesty Boundary (the crux)

Apple publishes no column schema except App Crashes, and headers carry a version
that can change. The parser contract (inherited from the Engagement parser):

- Recognize what's in the `COLUMN_MAP` (case/space-insensitive); **ignore**
  unknown headers (not an error).
- **Omit** any metric column absent from the file — NEVER write `0`. Metric
  fields are optional on every row type.
- Drop a row with no `date` (the series key).
- **Capture** the raw header row → `analytics_report_headers`. A wrongly-guessed
  header ships as an honest ABSENT metric (not a wrong number), plus the captured
  real header that makes the fix a one-line `COLUMN_MAP` change.

So a surface reports `measured` only for columns that actually parsed, `no_data`
otherwise — never a fabricated series.

## Error Handling & Edge Cases

| Case | Behavior |
|------|----------|
| Admin-role gap (report requests need Admin) | inherited `admin_required`/`not_ready` via `getAnalyticsStatus`; skips cleanly |
| Not ready (~1–2 day generation) | `not_ready`; prior data kept; no fabricated series |
| Transient reach failure | `unavailable`; per-app/per-category isolation in the cron |
| One bad segment | `downloadSegment` returns `[]`; instance survives |
| Unknown/renamed header | ignored; captured to `analytics_report_headers` for reconcile |
| Report version drift | captured version + header make it visible; one-line map fix |
| Category with zero recognized metrics | rows keep `date`(+matched dims); metrics `no_data`; headers captured; no crash |
| Engagement refactor | behavior-neutral; existing `analyticsEngagement.spec.ts` is the regression gate |

## Testing (TDD)

- `analyticsReportIngest.spec.ts` — generic parser (delimiter inference, map
  match, unknown-ignore, absent-omit, no-date-drop, header capture) on fixed
  text; graph walk with fake `fetchFn`/`gunzip` asserting category-filter URL and
  `not_ready`/`unavailable`/`ok`.
- `analyticsCommerce.spec.ts` / `analyticsUsage.spec.ts` — each map parses its
  confirmed columns (Usage uses the VERIFIED App Crashes header row as a real
  fixture), omits unmapped metrics, yields the right row type.
- D1 helpers — upsert idempotency on the conflict key; read ordering;
  `recordReportHeaders` capture round-trips.
- Routes — `no_data` until ingest, `measured` after, own-D1 (no credential),
  owned-app guard.
- `analyticsEngagement.spec.ts` — passes UNCHANGED (refactor regression gate).

## Integration Points (named, not built here)

- `analyticsIngest.ts` cron — category loop.
- `src/api/index.ts` — two new read routes.
- Web/mobile UI for commerce/usage surfaces — separate spec.
