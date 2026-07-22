# Analytics Commerce + Usage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `COMMERCE` and `APP_USAGE` Analytics Reports ingest by generalizing the existing category-agnostic Engagement graph traversal into a shared core with thin per-category adapters, persisting each series to its own D1 table and surfacing it via an own-D1 read route.

**Architecture:** Extract the report→instances→segments→download→parse walk from `analyticsEngagement.ts` into a new `analyticsReportIngest.ts` shared core (generic parser + graph walk + raw-header capture). Refactor Engagement onto it (behavior-neutral, gated by its existing spec). Add `analyticsCommerce.ts` / `analyticsUsage.ts` adapters (each a `COLUMN_MAP` + row type). Add parallel D1 tables + a header-capture table, a category loop in the ingest cron, and two read routes.

**Tech Stack:** TypeScript (strict), Cloudflare Workers + D1, `DecompressionStream` gunzip, vitest. Package manager: **npm**. Pure parser + injected `fetchFn`/`gunzip` — tested with fixed text, no network, no real gzip.

## Global Constraints

- Runtime: Cloudflare Workers — Web APIs only. `FetchLike` + `ASC_BASE` from `./ascWrite.js`; `Gunzip`/`gunzipText` from `./analyticsEngagement.js` (or the shared core once extracted).
- **Never fabricate a metric.** A metric column absent from the file is OMITTED (left `undefined`/persisted NULL), NEVER written as `0`. Metric fields are optional on every row type. A row with no `date` is dropped.
- Category enum strings (verified 2026-07-22, from Apple's `analyticsreport/attributes-data.dictionary.json`): `APP_STORE_ENGAGEMENT`, `COMMERCE`, `APP_USAGE`. **These are asymmetric on purpose** — Engagement is `APP_STORE_ENGAGEMENT`; the others are bare `COMMERCE` / `APP_USAGE`. Do NOT normalize to a common prefix.
- Only App Crashes has a VERIFIED header row: `Date`, `App Name`, `App Apple Identifier`, `App Version`, `Device`, `Platform Version`, `Crashes`, `Unique Devices`. All other column names are best-effort until reconciled against a real instance — so every non-Crashes metric is seeded but treated as possibly-absent.
- The Engagement refactor (Task 2) is behavior-neutral: `analyticsEngagement.spec.ts` MUST pass unchanged as the regression gate.
- ESM imports use the `.js` extension. Tests are colocated `*.spec.ts`. Single file: `npx vitest run src/engine/<file>.spec.ts`. Suite: `npm test` (from `cloud/`).
- Migrations: numbered `NNNN_name.sql` in `cloud/migrations/`, idempotent (`IF NOT EXISTS`). **The webhooks plan also claims `0007`** — if that plan was executed first, this migration MUST be renamed to `0008_analytics_commerce_usage.sql` (and Task 5's commands updated to match). Check `ls cloud/migrations/` before writing and use the next free number. New tables mirror `analytics_engagement`: composite PK `(app_id, date, <dimensions>)`, nullable metric columns, `ingested_at` default.

All commands run from `cloud/` unless stated otherwise.

---

### Task 1: `analyticsReportIngest.ts` — generic parser (pure)

Extract the category-agnostic parser into a shared core with an injected `ColumnMap`, returning parsed rows AND the raw header line (for capture).

**Files:**
- Create: `cloud/src/engine/analyticsReportIngest.ts`
- Test: `cloud/src/engine/analyticsReportIngest.spec.ts`

**Interfaces:**
- Produces:
  - `type ColumnMap = Record<string, string>` (normalized header → row field).
  - `type ReportRow = { date: string } & Record<string, string | number | undefined>`.
  - `function parseReportRows(text: string, columnMap: ColumnMap, metricFields: Set<string>): { rows: ReportRow[]; header: string }`.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/analyticsReportIngest.spec.ts
import { describe, expect, it } from "vitest";
import { parseReportRows } from "./analyticsReportIngest.js";

const MAP = { date: "date", "content name": "contentName", proceeds: "proceeds", sales: "sales" };
const METRICS = new Set(["proceeds", "sales"]);

describe("parseReportRows", () => {
  it("parses a TSV, mapping known headers case/space-insensitively", () => {
    const text = "Date\tContent Name\tProceeds\n2026-07-01\tPro Plan\t12.50";
    const { rows, header } = parseReportRows(text, MAP, METRICS);
    expect(header).toBe("Date\tContent Name\tProceeds");
    expect(rows).toEqual([{ date: "2026-07-01", contentName: "Pro Plan", proceeds: 12.5 }]);
  });

  it("infers comma delimiter and ignores unknown columns", () => {
    const text = "date,unknown col,sales\n2026-07-02,junk,7";
    const { rows } = parseReportRows(text, MAP, METRICS);
    expect(rows).toEqual([{ date: "2026-07-02", sales: 7 }]);
  });

  it("OMITS an absent metric — never a fabricated 0", () => {
    const text = "date,content name\n2026-07-03,Basic";
    const { rows } = parseReportRows(text, MAP, METRICS);
    expect(rows[0]).toEqual({ date: "2026-07-03", contentName: "Basic" });
    expect("proceeds" in rows[0]!).toBe(false);
  });

  it("drops a row with no date and returns [] for header-only/empty", () => {
    expect(parseReportRows("date,sales\n,5", MAP, METRICS).rows).toEqual([]);
    expect(parseReportRows("date,sales", MAP, METRICS).rows).toEqual([]);
    expect(parseReportRows("", MAP, METRICS).rows).toEqual([]);
  });

  it("coerces a non-numeric metric cell to omitted, not NaN", () => {
    const text = "date,sales\n2026-07-04,n/a";
    const { rows } = parseReportRows(text, MAP, METRICS);
    expect(rows[0]).toEqual({ date: "2026-07-04" });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/analyticsReportIngest.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/analyticsReportIngest.ts
/**
 * Shared, category-AGNOSTIC Analytics Reports ingest core. The graph traversal
 * (report → instances → segments → signed URL → gunzip → parse) and the generic
 * parser live here ONCE; per-category modules supply a COLUMN_MAP + row type.
 *
 * Honesty (inherited from the Engagement parser): map what we recognize, ignore
 * unknown headers, OMIT any absent metric (never a fabricated 0), drop a row with
 * no date. The raw header row is returned so a live-key reconcile can extend a map
 * without guessing in code. Pure parser; injected fetch/gunzip elsewhere.
 */
import { ASC_BASE, type FetchLike } from "./ascWrite.js";
import type { Gunzip } from "./analyticsEngagement.js";

export type ColumnMap = Record<string, string>; // normalized header → row field
export type ReportRow = { date: string } & Record<string, string | number | undefined>;

const norm = (h: string) => h.toLowerCase().replace(/\s+/g, " ").trim();

const toNumber = (v: string): number | undefined => {
  const n = Number(v.replace(/,/g, "").trim());
  return Number.isFinite(n) && v.trim() !== "" ? n : undefined;
};

/**
 * Parse a delimited report segment into rows + the raw header line. Delimiter is
 * inferred (tab if the header has one, else comma). `metricFields` are coerced to
 * number and OMITTED when absent/non-numeric; every other mapped field is a
 * trimmed string (empty → omitted). A row without a date is dropped.
 */
export function parseReportRows(
  text: string,
  columnMap: ColumnMap,
  metricFields: Set<string>,
): { rows: ReportRow[]; header: string } {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return { rows: [], header: lines[0] ?? "" };

  const header = lines[0]!;
  const delim = header.includes("\t") ? "\t" : ",";
  const fields = header.split(delim).map((h) => columnMap[norm(h)]);

  const rows: ReportRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i]!.split(delim);
    const row: ReportRow = { date: "" };
    for (let c = 0; c < fields.length; c++) {
      const field = fields[c];
      if (!field) continue;
      const raw = (cells[c] ?? "").trim();
      if (field === "date") row.date = raw;
      else if (metricFields.has(field)) {
        const n = toNumber(raw);
        if (n !== undefined) row[field] = n; // omit when absent/non-numeric
      } else if (raw) row[field] = raw; // omit empty dimension
    }
    if (row.date) rows.push(row);
  }
  return { rows, header };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/analyticsReportIngest.spec.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/engine/analyticsReportIngest.ts src/engine/analyticsReportIngest.spec.ts
git commit -m "feat(analytics): shared category-agnostic parseReportRows with header capture"
```

---

### Task 2: `analyticsReportIngest.ts` — generic graph walk + refactor Engagement onto it

Add `ingestReport(category, columnMap, metricFields)` (the graph walk), then refactor `analyticsEngagement.ts` to delegate to it — behavior-neutral, gated by the existing Engagement spec.

**Files:**
- Modify: `cloud/src/engine/analyticsReportIngest.ts`
- Modify: `cloud/src/engine/analyticsEngagement.ts` (delegate the walk; keep public API + COLUMN_MAP)
- Test: `cloud/src/engine/analyticsReportIngest.spec.ts`; regression: `cloud/src/engine/analyticsEngagement.spec.ts` (unchanged)

**Interfaces:**
- Consumes: `parseReportRows` (Task 1); `FetchLike`, `ASC_BASE` from `./ascWrite.js`; `Gunzip` from `./analyticsEngagement.js`.
- Produces:
  - `type ReportIngestResult = { ok: true; rows: ReportRow[]; instances: number; headers: string[] } | { ok: false; reason: "not_ready" | "unavailable" }`.
  - `function ingestReport(fetchFn: FetchLike, gunzip: Gunzip, opts: { token: string; requestId: string; category: string; granularity?: string; columnMap: ColumnMap; metricFields: Set<string> }): Promise<ReportIngestResult>`.

- [ ] **Step 1: Write the failing test**

```ts
// append to cloud/src/engine/analyticsReportIngest.spec.ts
import { ingestReport } from "./analyticsReportIngest.js";

const gunzip = async (b: Uint8Array) => new TextDecoder().decode(b);
const bytes = (s: string) => new TextEncoder().encode(s);

function jsonRes(data: unknown) {
  return { ok: true, json: async () => ({ data }) } as unknown as Response;
}

describe("ingestReport (graph walk)", () => {
  const MAP = { date: "date", sales: "sales" };
  const METRICS = new Set(["sales"]);

  it("walks report→instances→segments→download and returns ok rows + captured headers", async () => {
    const seg = "https://apple/signed/commerce.csv";
    const fetchFn = async (url: string) => {
      if (url.includes("/reports?")) return jsonRes([{ id: "REP", attributes: { category: "COMMERCE" } }]);
      if (url.includes("/instances?")) return jsonRes([{ id: "INST", attributes: { granularity: "DAILY" } }]);
      if (url.includes("/segments?")) return jsonRes([{ id: "S", attributes: { url: seg } }]);
      if (url === seg) return { ok: true, arrayBuffer: async () => bytes("date,sales\n2026-07-01,9").buffer } as unknown as Response;
      return { ok: false, status: 404 } as Response;
    };
    const res = await ingestReport(fetchFn, gunzip, { token: "t", requestId: "R", category: "COMMERCE", columnMap: MAP, metricFields: METRICS });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rows).toEqual([{ date: "2026-07-01", sales: 9 }]);
      expect(res.instances).toBe(1);
      expect(res.headers).toEqual(["date,sales"]);
    }
  });

  it("filters the reports URL by the given category", async () => {
    let reportsUrl = "";
    const fetchFn = async (url: string) => {
      if (url.includes("/reports?")) { reportsUrl = url; return jsonRes([]); }
      return { ok: false, status: 404 } as Response;
    };
    await ingestReport(fetchFn, gunzip, { token: "t", requestId: "R", category: "APP_USAGE", columnMap: MAP, metricFields: METRICS });
    expect(reportsUrl).toContain("filter[category]=APP_USAGE");
  });

  it("returns not_ready when no report of the category exists", async () => {
    const fetchFn = async (url: string) => (url.includes("/reports?") ? jsonRes([]) : ({ ok: false, status: 404 } as Response));
    const res = await ingestReport(fetchFn, gunzip, { token: "t", requestId: "R", category: "COMMERCE", columnMap: MAP, metricFields: METRICS });
    expect(res).toEqual({ ok: false, reason: "not_ready" });
  });

  it("returns unavailable on a non-OK reports call and never throws", async () => {
    const bad = async () => ({ ok: false, status: 500 }) as Response;
    expect(await ingestReport(bad, gunzip, { token: "t", requestId: "R", category: "COMMERCE", columnMap: MAP, metricFields: METRICS }))
      .toEqual({ ok: false, reason: "unavailable" });
    const boom = async () => { throw new Error("net"); };
    expect(await ingestReport(boom, gunzip, { token: "t", requestId: "R", category: "COMMERCE", columnMap: MAP, metricFields: METRICS }))
      .toEqual({ ok: false, reason: "unavailable" });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/analyticsReportIngest.spec.ts`
Expected: FAIL — `ingestReport` not exported.

- [ ] **Step 3: Write minimal implementation (shared walk)**

```ts
// append to cloud/src/engine/analyticsReportIngest.ts

export type ReportIngestResult =
  | { ok: true; rows: ReportRow[]; instances: number; headers: string[] }
  | { ok: false; reason: "not_ready" | "unavailable" };

type ReportRes = { data?: Array<{ id: string; attributes?: { category?: string } }> };
type InstanceRes = { data?: Array<{ id: string; attributes?: { granularity?: string } }> };
type SegmentRes = { data?: Array<{ id: string; attributes?: { url?: string } }> };

async function downloadSegment(
  fetchFn: FetchLike, gunzip: Gunzip, url: string,
  columnMap: ColumnMap, metricFields: Set<string>,
): Promise<{ rows: ReportRow[]; header: string }> {
  try {
    const res = await fetchFn(url); // already signed by Apple — no auth header
    if (!res.ok) return { rows: [], header: "" };
    const buf = new Uint8Array(await res.arrayBuffer());
    return parseReportRows(await gunzip(buf), columnMap, metricFields);
  } catch {
    return { rows: [], header: "" };
  }
}

/**
 * Graph walk for ONE category: reports(filter[category]) → instances(filter[
 * granularity]) → segments → download+parse. Honest states: not_ready when Apple
 * has produced no usable instance yet; unavailable on any transient reach failure.
 * Never throws. Captures each downloaded segment's raw header row.
 */
export async function ingestReport(
  fetchFn: FetchLike,
  gunzip: Gunzip,
  opts: { token: string; requestId: string; category: string; granularity?: string; columnMap: ColumnMap; metricFields: Set<string> },
): Promise<ReportIngestResult> {
  const auth = { headers: { authorization: `Bearer ${opts.token}` } };
  const granularity = opts.granularity ?? "DAILY";
  try {
    const reportsRes = await fetchFn(
      `${ASC_BASE}/analyticsReportRequests/${encodeURIComponent(opts.requestId)}/reports?filter[category]=${opts.category}&limit=200`,
      auth,
    );
    if (!reportsRes.ok) return { ok: false, reason: "unavailable" };
    const reports = ((await reportsRes.json().catch(() => ({}))) as ReportRes).data ?? [];
    const matching = reports.filter((r) => (r.attributes?.category ?? opts.category) === opts.category);
    if (matching.length === 0) return { ok: false, reason: "not_ready" };

    const rows: ReportRow[] = [];
    const headers: string[] = [];
    let instances = 0;
    for (const report of matching) {
      const instRes = await fetchFn(
        `${ASC_BASE}/analyticsReports/${encodeURIComponent(report.id)}/instances?filter[granularity]=${granularity}&limit=200`,
        auth,
      );
      if (!instRes.ok) return { ok: false, reason: "unavailable" };
      const insts = ((await instRes.json().catch(() => ({}))) as InstanceRes).data ?? [];

      for (const inst of insts) {
        const segRes = await fetchFn(
          `${ASC_BASE}/analyticsReportInstances/${encodeURIComponent(inst.id)}/segments?limit=200`,
          auth,
        );
        if (!segRes.ok) return { ok: false, reason: "unavailable" };
        const segments = ((await segRes.json().catch(() => ({}))) as SegmentRes).data ?? [];
        if (segments.length === 0) continue;

        instances++;
        for (const seg of segments) {
          const url = seg.attributes?.url;
          if (!url) continue;
          const parsed = await downloadSegment(fetchFn, gunzip, url, opts.columnMap, opts.metricFields);
          rows.push(...parsed.rows);
          if (parsed.header) headers.push(parsed.header);
        }
      }
    }
    if (instances === 0) return { ok: false, reason: "not_ready" };
    return { ok: true, rows, instances, headers };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}
```

- [ ] **Step 4: Refactor Engagement onto the shared core**

Rewrite `analyticsEngagement.ts` so `ingestEngagement` delegates to `ingestReport` with `category: "APP_STORE_ENGAGEMENT"`, the existing `COLUMN_MAP`, and the Engagement `METRIC_FIELDS`. Keep `EngagementRow`, `parseEngagementRows` (now a thin wrapper over `parseReportRows` with the Engagement map), `gunzipText`, and `Gunzip` exported unchanged so callers and the spec don't move. Preserve the `EngagementRow` field names (`impressions`, `productPageViews`, `downloads`, `source`, `pageType`, `cpp`).

- [ ] **Step 5: Run tests to verify all pass (incl. the regression gate)**

Run: `npx vitest run src/engine/analyticsReportIngest.spec.ts src/engine/analyticsEngagement.spec.ts`
Expected: PASS — new walk tests AND the UNCHANGED Engagement spec (behavior-neutral refactor).

- [ ] **Step 6: Typecheck + commit**

```bash
npx tsc --noEmit
git add src/engine/analyticsReportIngest.ts src/engine/analyticsEngagement.ts
git commit -m "feat(analytics): shared ingestReport graph walk; refactor Engagement onto it"
```

---

### Task 3: `analyticsCommerce.ts` — COMMERCE adapter

A `CommerceRow` type, a best-effort `COMMERCE_COLUMN_MAP`, and `ingestCommerce` delegating to the shared core.

**Files:**
- Create: `cloud/src/engine/analyticsCommerce.ts`
- Test: `cloud/src/engine/analyticsCommerce.spec.ts`

**Interfaces:**
- Consumes: `ingestReport`, `parseReportRows`, `ColumnMap`, `ReportRow`, `ReportIngestResult` (Tasks 1–2); `FetchLike` from `./ascWrite.js`; `Gunzip` from `./analyticsEngagement.js`.
- Produces:
  - `type CommerceRow = { date: string; contentName?: string; purchaseType?: string; sales?: number; proceeds?: number; payingUsers?: number }`.
  - `const COMMERCE_COLUMN_MAP: ColumnMap`, `const COMMERCE_METRICS: Set<string>`.
  - `function parseCommerceRows(text: string): CommerceRow[]`.
  - `function ingestCommerce(fetchFn, gunzip, { token, requestId }): Promise<ReportIngestResult>`.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/analyticsCommerce.spec.ts
import { describe, expect, it } from "vitest";
import { parseCommerceRows } from "./analyticsCommerce.js";

describe("parseCommerceRows", () => {
  it("maps the best-effort commerce columns and omits absent metrics", () => {
    const text = "Date\tContent Name\tSales\tProceeds\n2026-07-01\tPro\t100\t70";
    expect(parseCommerceRows(text)).toEqual([
      { date: "2026-07-01", contentName: "Pro", sales: 100, proceeds: 70 },
    ]);
  });

  it("never fabricates a metric absent from the header", () => {
    const text = "date,content name\n2026-07-02,Basic";
    const row = parseCommerceRows(text)[0]!;
    expect(row).toEqual({ date: "2026-07-02", contentName: "Basic" });
    expect("proceeds" in row).toBe(false);
    expect("sales" in row).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/analyticsCommerce.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/analyticsCommerce.ts
/**
 * COMMERCE Analytics adapter. Category "COMMERCE" (verified enum — NOT
 * "APP_STORE_COMMERCE"). Best-effort COLUMN_MAP seeded from Apple's confirmed
 * signals; unconfirmed headers reconcile via the shared core's captured header
 * rows. Every metric is optional — an absent column is omitted, never a fake 0.
 */
import { type ColumnMap, type ReportIngestResult, type ReportRow, ingestReport, parseReportRows } from "./analyticsReportIngest.js";
import type { Gunzip } from "./analyticsEngagement.js";
import type { FetchLike } from "./ascWrite.js";

export const COMMERCE_CATEGORY = "COMMERCE";

export type CommerceRow = {
  date: string;
  contentName?: string;
  purchaseType?: string;
  sales?: number;
  proceeds?: number;
  payingUsers?: number;
};

/** Best-effort (reconcile via captured headers). Keys are normalized headers. */
export const COMMERCE_COLUMN_MAP: ColumnMap = {
  date: "date",
  "content name": "contentName",
  "purchase type": "purchaseType",
  sales: "sales",
  proceeds: "proceeds",
  "paying users": "payingUsers",
};

export const COMMERCE_METRICS = new Set(["sales", "proceeds", "payingUsers"]);

export function parseCommerceRows(text: string): CommerceRow[] {
  return parseReportRows(text, COMMERCE_COLUMN_MAP, COMMERCE_METRICS).rows as CommerceRow[];
}

export function ingestCommerce(
  fetchFn: FetchLike, gunzip: Gunzip, opts: { token: string; requestId: string; granularity?: string },
): Promise<ReportIngestResult> {
  return ingestReport(fetchFn, gunzip, {
    ...opts, category: COMMERCE_CATEGORY, columnMap: COMMERCE_COLUMN_MAP, metricFields: COMMERCE_METRICS,
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/analyticsCommerce.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/analyticsCommerce.ts src/engine/analyticsCommerce.spec.ts
git commit -m "feat(analytics): COMMERCE adapter (best-effort map, omit-never-fabricate)"
```

---

### Task 4: `analyticsUsage.ts` — APP_USAGE adapter

`UsageRow` + `USAGE_COLUMN_MAP` using the VERIFIED App Crashes headers plus best-effort session/install columns.

**Files:**
- Create: `cloud/src/engine/analyticsUsage.ts`
- Test: `cloud/src/engine/analyticsUsage.spec.ts`

**Interfaces:**
- Consumes: same shared-core imports as Task 3.
- Produces:
  - `type UsageRow = { date: string; appVersion?: string; device?: string; sessions?: number; activeDevices?: number; installations?: number; deletions?: number; crashes?: number; uniqueDevices?: number }`.
  - `const USAGE_COLUMN_MAP`, `const USAGE_METRICS`.
  - `function parseUsageRows(text: string): UsageRow[]`.
  - `function ingestUsage(fetchFn, gunzip, { token, requestId }): Promise<ReportIngestResult>`.

- [ ] **Step 1: Write the failing test**

```ts
// cloud/src/engine/analyticsUsage.spec.ts
import { describe, expect, it } from "vitest";
import { parseUsageRows } from "./analyticsUsage.js";

describe("parseUsageRows", () => {
  it("parses the VERIFIED App Crashes header row", () => {
    // The one report Apple documents with a real header row.
    const text =
      "Date\tApp Name\tApp Apple Identifier\tApp Version\tDevice\tPlatform Version\tCrashes\tUnique Devices\n" +
      "2026-07-01\tShipASO\t6446\t3.1.0\tiPhone\tiOS 18.0\t4\t3";
    expect(parseUsageRows(text)).toEqual([
      { date: "2026-07-01", appVersion: "3.1.0", device: "iPhone", crashes: 4, uniqueDevices: 3 },
    ]);
  });

  it("omits session metrics absent from the header", () => {
    const text = "date,device\n2026-07-02,iPad";
    const row = parseUsageRows(text)[0]!;
    expect(row).toEqual({ date: "2026-07-02", device: "iPad" });
    expect("sessions" in row).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/analyticsUsage.spec.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// cloud/src/engine/analyticsUsage.ts
/**
 * APP_USAGE Analytics adapter. Category "APP_USAGE". The App Crashes columns
 * (Crashes, Unique Devices, App Version, Device) are VERIFIED against a real
 * instance; session/install columns are best-effort and reconcile via captured
 * headers. Every metric optional — absent → omitted, never a fake 0.
 */
import { type ColumnMap, type ReportIngestResult, ingestReport, parseReportRows } from "./analyticsReportIngest.js";
import type { Gunzip } from "./analyticsEngagement.js";
import type { FetchLike } from "./ascWrite.js";

export const USAGE_CATEGORY = "APP_USAGE";

export type UsageRow = {
  date: string;
  appVersion?: string;
  device?: string;
  sessions?: number;
  activeDevices?: number;
  installations?: number;
  deletions?: number;
  crashes?: number;
  uniqueDevices?: number;
};

export const USAGE_COLUMN_MAP: ColumnMap = {
  date: "date",
  "app version": "appVersion", // verified (App Crashes)
  device: "device", // verified (App Crashes)
  crashes: "crashes", // verified (App Crashes)
  "unique devices": "uniqueDevices", // verified (App Crashes)
  sessions: "sessions", // best-effort (App Sessions)
  "active devices": "activeDevices", // best-effort
  installations: "installations", // best-effort (Installations and Deletions)
  deletions: "deletions", // best-effort
};

export const USAGE_METRICS = new Set([
  "sessions", "activeDevices", "installations", "deletions", "crashes", "uniqueDevices",
]);

export function parseUsageRows(text: string): UsageRow[] {
  return parseReportRows(text, USAGE_COLUMN_MAP, USAGE_METRICS).rows as UsageRow[];
}

export function ingestUsage(
  fetchFn: FetchLike, gunzip: Gunzip, opts: { token: string; requestId: string; granularity?: string },
): Promise<ReportIngestResult> {
  return ingestReport(fetchFn, gunzip, {
    ...opts, category: USAGE_CATEGORY, columnMap: USAGE_COLUMN_MAP, metricFields: USAGE_METRICS,
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/engine/analyticsUsage.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/analyticsUsage.ts src/engine/analyticsUsage.spec.ts
git commit -m "feat(analytics): APP_USAGE adapter (verified crash cols + best-effort usage)"
```

---

### Task 5: D1 migration + upsert/read/header-capture helpers

Two series tables + a header-capture table, mirroring `analytics_engagement`, plus their helpers.

**Files:**
- Create: `cloud/migrations/0007_analytics_commerce_usage.sql` (or next free number)
- Modify: `cloud/src/d1.ts`
- Test: `cloud/src/d1.analytics.spec.ts`

**Interfaces:**
- Consumes: `CommerceRow` (Task 3), `UsageRow` (Task 4).
- Produces (in `d1.ts`):
  - `upsertCommerceRows(db, appId, rows: CommerceRow[]): Promise<number>`.
  - `getCommerceSeries(db, appId): Promise<CommerceRow[]>`.
  - `upsertUsageRows(db, appId, rows: UsageRow[]): Promise<number>`.
  - `getUsageSeries(db, appId): Promise<UsageRow[]>`.
  - `recordReportHeaders(db, args: { appId; category; reportVersion?; header: string }): Promise<void>`.

- [ ] **Step 1: Write the migration**

```sql
-- cloud/migrations/0007_analytics_commerce_usage.sql
-- 0007_analytics_commerce_usage — COMMERCE + APP_USAGE analytics series + a raw
-- header-capture table. Siblings of analytics_engagement: composite PK over
-- (app_id, date, <dimensions>); metric columns NULL when absent (never a fake 0).
-- analytics_report_headers stores Apple's real header row per category so an
-- unconfirmed COLUMN_MAP is a visible, one-line fix. Idempotent (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS analytics_commerce (
  app_id        TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  date          TEXT NOT NULL,
  content_name  TEXT NOT NULL DEFAULT '',
  purchase_type TEXT NOT NULL DEFAULT '',
  sales         INTEGER,
  proceeds      REAL,
  paying_users  INTEGER,
  ingested_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (app_id, date, content_name, purchase_type)
);

CREATE TABLE IF NOT EXISTS analytics_usage (
  app_id         TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  date           TEXT NOT NULL,
  app_version    TEXT NOT NULL DEFAULT '',
  device         TEXT NOT NULL DEFAULT '',
  sessions       INTEGER,
  active_devices INTEGER,
  installations  INTEGER,
  deletions      INTEGER,
  crashes        INTEGER,
  unique_devices INTEGER,
  ingested_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (app_id, date, app_version, device)
);

CREATE TABLE IF NOT EXISTS analytics_report_headers (
  app_id         TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  category       TEXT NOT NULL,
  report_version TEXT NOT NULL DEFAULT '',
  header_row     TEXT NOT NULL,
  captured_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (app_id, category, header_row)
);
```

- [ ] **Step 2: Write the failing test**

```ts
// cloud/src/d1.analytics.spec.ts
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { getCommerceSeries, getUsageSeries, recordReportHeaders, upsertCommerceRows, upsertUsageRows } from "./d1.js";

async function migrate() {
  await env.DB.exec("CREATE TABLE IF NOT EXISTS apps (id TEXT PRIMARY KEY)");
  await env.DB.exec("INSERT OR IGNORE INTO apps (id) VALUES ('app-1')");
  await env.DB.exec("CREATE TABLE IF NOT EXISTS analytics_commerce (app_id TEXT NOT NULL, date TEXT NOT NULL, content_name TEXT NOT NULL DEFAULT '', purchase_type TEXT NOT NULL DEFAULT '', sales INTEGER, proceeds REAL, paying_users INTEGER, ingested_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (app_id, date, content_name, purchase_type))");
  await env.DB.exec("CREATE TABLE IF NOT EXISTS analytics_usage (app_id TEXT NOT NULL, date TEXT NOT NULL, app_version TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '', sessions INTEGER, active_devices INTEGER, installations INTEGER, deletions INTEGER, crashes INTEGER, unique_devices INTEGER, ingested_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (app_id, date, app_version, device))");
  await env.DB.exec("CREATE TABLE IF NOT EXISTS analytics_report_headers (app_id TEXT NOT NULL, category TEXT NOT NULL, report_version TEXT NOT NULL DEFAULT '', header_row TEXT NOT NULL, captured_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (app_id, category, header_row))");
}

describe("analytics commerce/usage persistence", () => {
  beforeEach(async () => {
    await migrate();
    await env.DB.exec("DELETE FROM analytics_commerce");
    await env.DB.exec("DELETE FROM analytics_usage");
    await env.DB.exec("DELETE FROM analytics_report_headers");
  });

  it("upserts + reads commerce rows, preserving NULL metrics (no fake 0)", async () => {
    await upsertCommerceRows(env.DB, "app-1", [{ date: "2026-07-01", contentName: "Pro", proceeds: 70 }]);
    const series = await getCommerceSeries(env.DB, "app-1");
    expect(series).toEqual([{ date: "2026-07-01", contentName: "Pro", purchaseType: "", sales: null, proceeds: 70, payingUsers: null }]);
  });

  it("upsert is idempotent on the conflict key", async () => {
    await upsertCommerceRows(env.DB, "app-1", [{ date: "2026-07-01", contentName: "Pro", proceeds: 70 }]);
    await upsertCommerceRows(env.DB, "app-1", [{ date: "2026-07-01", contentName: "Pro", proceeds: 80 }]);
    const series = await getCommerceSeries(env.DB, "app-1");
    expect(series.length).toBe(1);
    expect(series[0]!.proceeds).toBe(80);
  });

  it("upserts + reads usage rows with the verified crash cols", async () => {
    await upsertUsageRows(env.DB, "app-1", [{ date: "2026-07-01", appVersion: "3.1.0", device: "iPhone", crashes: 4, uniqueDevices: 3 }]);
    const series = await getUsageSeries(env.DB, "app-1");
    expect(series[0]!.crashes).toBe(4);
    expect(series[0]!.uniqueDevices).toBe(3);
    expect(series[0]!.sessions).toBeNull();
  });

  it("recordReportHeaders captures a raw header row (idempotent)", async () => {
    await recordReportHeaders(env.DB, { appId: "app-1", category: "COMMERCE", header: "Date\tProceeds" });
    await recordReportHeaders(env.DB, { appId: "app-1", category: "COMMERCE", header: "Date\tProceeds" });
    const { results } = await env.DB.prepare("SELECT * FROM analytics_report_headers WHERE app_id = 'app-1'").all();
    expect(results!.length).toBe(1);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run src/d1.analytics.spec.ts`
Expected: FAIL — helpers not exported.

- [ ] **Step 4: Write minimal implementation**

```ts
// append to cloud/src/d1.ts
import type { CommerceRow } from "./engine/analyticsCommerce.js";
import type { UsageRow } from "./engine/analyticsUsage.js";

export async function upsertCommerceRows(db: D1Database, appId: string, rows: CommerceRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const stmts = rows.map((r) =>
    db.prepare(
      `INSERT INTO analytics_commerce (app_id, date, content_name, purchase_type, sales, proceeds, paying_users)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(app_id, date, content_name, purchase_type) DO UPDATE SET
         sales = excluded.sales, proceeds = excluded.proceeds, paying_users = excluded.paying_users,
         ingested_at = datetime('now')`,
    ).bind(appId, r.date, r.contentName ?? "", r.purchaseType ?? "", r.sales ?? null, r.proceeds ?? null, r.payingUsers ?? null),
  );
  await db.batch(stmts);
  return stmts.length;
}

export async function getCommerceSeries(db: D1Database, appId: string): Promise<CommerceRow[]> {
  const { results } = await db.prepare(
    `SELECT date, content_name, purchase_type, sales, proceeds, paying_users
       FROM analytics_commerce WHERE app_id = ? ORDER BY date ASC, content_name ASC`,
  ).bind(appId).all<{ date: string; content_name: string; purchase_type: string; sales: number | null; proceeds: number | null; paying_users: number | null }>();
  return (results ?? []).map((r) => ({
    date: r.date, contentName: r.content_name, purchaseType: r.purchase_type,
    sales: r.sales, proceeds: r.proceeds, payingUsers: r.paying_users,
  })) as CommerceRow[];
}

export async function upsertUsageRows(db: D1Database, appId: string, rows: UsageRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const stmts = rows.map((r) =>
    db.prepare(
      `INSERT INTO analytics_usage (app_id, date, app_version, device, sessions, active_devices, installations, deletions, crashes, unique_devices)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(app_id, date, app_version, device) DO UPDATE SET
         sessions = excluded.sessions, active_devices = excluded.active_devices,
         installations = excluded.installations, deletions = excluded.deletions,
         crashes = excluded.crashes, unique_devices = excluded.unique_devices,
         ingested_at = datetime('now')`,
    ).bind(appId, r.date, r.appVersion ?? "", r.device ?? "", r.sessions ?? null, r.activeDevices ?? null, r.installations ?? null, r.deletions ?? null, r.crashes ?? null, r.uniqueDevices ?? null),
  );
  await db.batch(stmts);
  return stmts.length;
}

export async function getUsageSeries(db: D1Database, appId: string): Promise<UsageRow[]> {
  const { results } = await db.prepare(
    `SELECT date, app_version, device, sessions, active_devices, installations, deletions, crashes, unique_devices
       FROM analytics_usage WHERE app_id = ? ORDER BY date ASC, app_version ASC`,
  ).bind(appId).all<{ date: string; app_version: string; device: string; sessions: number | null; active_devices: number | null; installations: number | null; deletions: number | null; crashes: number | null; unique_devices: number | null }>();
  return (results ?? []).map((r) => ({
    date: r.date, appVersion: r.app_version, device: r.device,
    sessions: r.sessions, activeDevices: r.active_devices, installations: r.installations,
    deletions: r.deletions, crashes: r.crashes, uniqueDevices: r.unique_devices,
  })) as UsageRow[];
}

/** Capture Apple's real header row for a category so an unconfirmed COLUMN_MAP is
 *  a visible, one-line fix. Idempotent on (app_id, category, header_row). */
export async function recordReportHeaders(
  db: D1Database, args: { appId: string; category: string; reportVersion?: string; header: string },
): Promise<void> {
  if (!args.header) return;
  await db.prepare(
    `INSERT OR IGNORE INTO analytics_report_headers (app_id, category, report_version, header_row)
     VALUES (?, ?, ?, ?)`,
  ).bind(args.appId, args.category, args.reportVersion ?? "", args.header).run();
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run src/d1.analytics.spec.ts`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add migrations/0007_analytics_commerce_usage.sql src/d1.ts src/d1.analytics.spec.ts
git commit -m "feat(analytics): D1 commerce/usage series tables + header capture + helpers"
```

---

### Task 6: Cron category loop + two read routes

Extend `analyticsIngest.ts` to ingest all three categories per app, and add `GET /apps/:id/analytics/commerce` and `/analytics/usage`.

**Files:**
- Modify: `cloud/src/cron/analyticsIngest.ts`
- Modify: `cloud/src/api/index.ts` (two routes)
- Test: extend `cloud/src/cron/analyticsIngest.spec.ts`; add `cloud/src/api/analyticsRoutes.spec.ts`

**Interfaces:**
- Consumes: `ingestCommerce`/`upsertCommerceRows`, `ingestUsage`/`upsertUsageRows`, `recordReportHeaders`, `getCommerceSeries`/`getUsageSeries` (Tasks 3–5).

- [ ] **Step 1: Write the failing route test**

```ts
// cloud/src/api/analyticsRoutes.spec.ts
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { analyticsCommerceRoute, analyticsUsageRoute } from "./index.js";
import { upsertCommerceRows } from "./d1.js";

// Minimal owned-app fixture; requireOwnedApp is assumed to pass for this user/app
// in the test harness (mirror the setup used by the engagement route spec).

describe("analytics commerce/usage routes", () => {
  beforeEach(async () => {
    await env.DB.exec("CREATE TABLE IF NOT EXISTS analytics_commerce (app_id TEXT NOT NULL, date TEXT NOT NULL, content_name TEXT NOT NULL DEFAULT '', purchase_type TEXT NOT NULL DEFAULT '', sales INTEGER, proceeds REAL, paying_users INTEGER, ingested_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (app_id, date, content_name, purchase_type))");
    await env.DB.exec("DELETE FROM analytics_commerce");
  });

  it("commerce route returns no_data before any ingest", async () => {
    const res = (await analyticsCommerceRoute(env, "user-1", "app-1")) as { state: string };
    expect(res.state).toBe("no_data");
  });

  it("commerce route returns measured after ingest", async () => {
    await upsertCommerceRows(env.DB, "app-1", [{ date: "2026-07-01", proceeds: 70 }]);
    const res = (await analyticsCommerceRoute(env, "user-1", "app-1")) as { state: string; series?: unknown[] };
    expect(res.state).toBe("measured");
    expect(res.series!.length).toBe(1);
  });
});
```

> Match the exact `requireOwnedApp` fixturing the existing `analyticsEngagementRoute` spec uses (seed the `apps` row + membership for `user-1`/`app-1`). If the engagement route has no route-level spec, follow its integration-test harness pattern for owned-app setup.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/api/analyticsRoutes.spec.ts`
Expected: FAIL — routes not exported.

- [ ] **Step 3: Write the routes**

```ts
// add to cloud/src/api/index.ts, next to analyticsEngagementRoute
import { getCommerceSeries, getUsageSeries } from "./d1.js";

/** GET /apps/:id/analytics/commerce — measured COMMERCE series (own D1, no key). */
export async function analyticsCommerceRoute(env: Env, userId: string, appId: string): Promise<unknown> {
  await requireOwnedApp(env, appId, userId);
  const series = await getCommerceSeries(env.DB, appId);
  if (series.length === 0) return { state: "no_data", message: "No commerce analytics ingested yet — enable analytics and ingest first." };
  return { state: "measured", series, days: new Set(series.map((r) => r.date)).size };
}

/** GET /apps/:id/analytics/usage — measured APP_USAGE series (own D1, no key). */
export async function analyticsUsageRoute(env: Env, userId: string, appId: string): Promise<unknown> {
  await requireOwnedApp(env, appId, userId);
  const series = await getUsageSeries(env.DB, appId);
  if (series.length === 0) return { state: "no_data", message: "No usage analytics ingested yet — enable analytics and ingest first." };
  return { state: "measured", series, days: new Set(series.map((r) => r.date)).size };
}
```

Then wire both into `handleApi` alongside the engagement route branch (find where `/analytics/engagement` is dispatched and add the two siblings, resolving `userId`/`appId` the same way).

- [ ] **Step 4: Extend the cron to loop categories**

In `runAnalyticsIngest` (`analyticsIngest.ts`), after the Engagement ingest+upsert for an app, add Commerce and Usage using the same `status.requestId`:

```ts
// after the engagement upsert in the per-app try block:
const commerce = await ingestCommerce(fetchFn, gunzip, { token, requestId: status.requestId });
if (commerce.ok) {
  await upsertCommerceRows(env.DB, app.id, commerce.rows as CommerceRow[]);
  for (const h of commerce.headers) await recordReportHeaders(env.DB, { appId: app.id, category: "COMMERCE", header: h });
}
const usage = await ingestUsage(fetchFn, gunzip, { token, requestId: status.requestId });
if (usage.ok) {
  await upsertUsageRows(env.DB, app.id, usage.rows as UsageRow[]);
  for (const h of usage.headers) await recordReportHeaders(env.DB, { appId: app.id, category: "APP_USAGE", header: h });
}
```

Each category is independently guarded (`if (result.ok)`) so a not-ready/unavailable category never blocks the others or the app. Add the imports at the top of `analyticsIngest.ts`. Extend `analyticsIngest.spec.ts` with a fake `fetchFn` that returns a Commerce report + instance + segment and assert `upsertCommerceRows` persisted rows (mirror the existing engagement assertion).

- [ ] **Step 5: Full suite + typecheck + commit**

```bash
npm test
npx tsc --noEmit
git add src/cron/analyticsIngest.ts src/cron/analyticsIngest.spec.ts src/api/index.ts src/api/analyticsRoutes.spec.ts
git commit -m "feat(analytics): ingest COMMERCE + APP_USAGE in cron; add read routes"
```

---

## Self-Review

**Spec coverage:**
- Shared category-agnostic core → Task 1 (parser) + Task 2 (walk). ✓
- Engagement refactored onto it, behavior-neutral, gated by its spec → Task 2 Steps 4–5. ✓
- COMMERCE adapter (bare `COMMERCE` enum) → Task 3. ✓
- APP_USAGE adapter (verified crash cols + best-effort) → Task 4. ✓
- Parallel D1 tables + header capture → Task 5. ✓
- Cron category loop (per-category isolation) → Task 6 Step 4. ✓
- Two own-D1 read routes (`no_data`/`measured`) → Task 6 Steps 1–3. ✓
- Omit-never-fabricate → enforced in `parseReportRows` (Task 1) and the NULL-preserving upserts/reads (Task 5 tests assert `sales:null`, `sessions:null`). ✓
- Raw-header reconcile aid → `recordReportHeaders` + `analytics_report_headers` (Task 5), populated by the cron (Task 6). ✓

**Placeholder scan:** No TBD/TODO. Two items are explicit fixturing DECISIONS, not placeholders: the migration number (0007 or next free — stated), and matching the existing route spec's `requireOwnedApp` harness (pointed at the engagement route's pattern). Both are named where they matter.

**Type consistency:** `ColumnMap`/`ReportRow`/`ReportIngestResult` consistent across Tasks 1–4. `CommerceRow`/`UsageRow` field names match between adapter (Tasks 3/4), upsert/read (Task 5), and route (Task 6). `ingestCommerce`/`ingestUsage` signatures consistent adapter ↔ cron. Category strings asymmetric-by-design (`APP_STORE_ENGAGEMENT` vs bare `COMMERCE`/`APP_USAGE`) per the global constraint — not "normalized."

**DRY:** One traversal (`ingestReport`) serves all three categories; Engagement is refactored onto it rather than duplicated — the structural goal of the spec.
