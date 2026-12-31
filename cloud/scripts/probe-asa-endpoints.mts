// @ts-nocheck — standalone tsx utility (Node globals); not part of the worker build.
/**
 * probe-asa-endpoints — resolve what's blocking #78-2 before anyone flips
 * ASA_POPULARITY_ENABLED.
 *
 * ── WHY THIS SCRIPT CHANGED (2026-08-15) ──────────────────────────────────────
 * Apple shipped the **Apple Ads Platform API v1** and is retiring the Campaign
 * Management API v5 on **January 26, 2027**. Our engine (asaAuth.ts/asaClient.ts)
 * targets v5, so it is aimed at a sunsetting surface. Corroborated by the
 * App-Store-Connect-CLI 4.4.0 release ("add Platform API v1 foundation",
 * "deprecate Campaign Management API v5"), whose maintainer live-verified
 * search-term popularity against a real Apple Ads account.
 *
 * What moved:
 *   host     api.searchads.apple.com/api/v5  →  api.ads.apple.com/v1   (no /api/)
 *   context  X-AP-Context: orgId=<id>        →  X-AP-Context: adAccountId=<id>;
 *   popularity  POST /keywords/searchpopularity
 *               →  POST /v1/insights/apps/search-term-popularity/query
 *   body     { keywords: [...] }             →  { timeRange: {...} }  (time-series!)
 *   AUTH     UNCHANGED — same ES256 client-secret, same appleid.apple.com token
 *            endpoint, same `searchadsorg` scope. asaAuth.ts carries over as-is.
 *
 * The body shape change is the important one: v1 is NOT a lookup keyed by our
 * terms. We send a timeRange and Apple returns ranked search terms. The v5
 * parser in asaClient.ts (searchPopularity|popularity|score) will very likely
 * NOT match. Capturing the REAL response shape is this script's whole job.
 *
 * ── WHAT IS ALREADY ESTABLISHED (unauthenticated, live) ───────────────────────
 * Route existence is decidable without credentials, because this host answers a
 * real-but-unauthorized route with structured JSON 401 and a nonexistent route
 * with a 503 HTML page. Verified 2026-08-15:
 *   /v1/me                                        → 401 JSON  (exists)
 *   /v1/acls                                      → 401 JSON  (exists)
 *   /v1/insights/apps/search-term-popularity/query → 401 JSON  (exists)
 *   /v1/insights/apps/nonsense/query              → 503 HTML  (does not)
 *   api.searchads.apple.com/v1/me                 → 503 HTML  (wrong host)
 *   api.ads.apple.com/api/v1/me                   → 503 HTML  (wrong path)
 * v4 on the OLD host returns 410 INVALID_API_VERSION; v5 still answers 401 (it
 * is deprecated, not yet retired).
 *
 * ── WHAT REMAINS UNKNOWN (needs a real credential — that is why this exists) ──
 *   1. Can our account reach v1 at all? (the API-user invite wall)
 *   2. Is search-term popularity GLOBAL or still account/campaign-scoped?
 *      Structural hint, from the CLI's own contract: sibling insights require a
 *      `promotedObjectId` (impression-share, keyword suggestions) but
 *      search-term-popularity requires ONLY `timeRange`. Suggestive, NOT proof.
 *   3. The RESPONSE SHAPE — the field names a v1 parser must read.
 *
 * NEGATIVE CONTROLS: a probe that cannot return "no" is not a probe. Step 0
 * asserts a bogus token is rejected (abort if not) and measures what a
 * nonexistent route looks like, so "missing" is distinguishable from "refused".
 *
 * Credentials come from ENV (never args, never disk, never logged):
 *   ASA_PRIVATE_KEY / ASA_PRIVATE_KEY_FILE, ASA_CLIENT_ID, ASA_TEAM_ID,
 *   ASA_KEY_ID, and ONE OF ASA_AD_ACCOUNT_ID (v1) or ASA_ORG_ID (legacy v5).
 *   Optional: ASA_GRANULARITY (default MONTHLY), ASA_DUMP_FULL=1 for untruncated
 *   bodies.
 *
 * Run:  cd cloud && npx tsx scripts/probe-asa-endpoints.mts
 * Read-only: every call is a GET or a documented read-only `query` POST. Writes
 * nothing, mutates nothing. The private key stays in a local for one mint.
 */
import { readFileSync } from "node:fs";
import { mintAsaAccessToken, type AsaKeyBundle, type FetchLike } from "../src/engine/asaAuth.js";

/** Apple Ads Platform API v1 — note: no `/api/` segment, unlike v5. */
const V1 = "https://api.ads.apple.com/v1";
/** The retiring Campaign Management API v5 (sunset 2027-01-26) — probed for contrast. */
const V5 = "https://api.searchads.apple.com/api/v5";
const MAX_DUMP = process.env.ASA_DUMP_FULL === "1" ? Number.MAX_SAFE_INTEGER : 1800;

const fetchLike: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init.method, headers: init.headers, body: init.body });
  return { ok: r.ok, status: r.status, text: () => r.text() };
};

function reqEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) {
    console.error(`✗ missing env ${name}`);
    process.exit(2);
  }
  return v;
}

function privateKey(): string {
  const file = process.env.ASA_PRIVATE_KEY_FILE?.trim();
  if (file) return readFileSync(file, "utf8");
  return reqEnv("ASA_PRIVATE_KEY");
}

// v1 is scoped by adAccountId; v5 used orgId. Accept either so this runs before
// we know which the account exposes — but never silently substitute one for the
// other (the CLI is explicit that they are different identifiers).
const adAccountId = process.env.ASA_AD_ACCOUNT_ID?.trim() ?? "";
const orgId = process.env.ASA_ORG_ID?.trim() ?? "";
if (!adAccountId && !orgId) {
  console.error("✗ set ASA_AD_ACCOUNT_ID (v1) or ASA_ORG_ID (legacy v5) — they are NOT interchangeable.");
  process.exit(2);
}

const bundle: AsaKeyBundle = {
  privateKey: privateKey(),
  clientId: reqEnv("ASA_CLIENT_ID"),
  teamId: reqEnv("ASA_TEAM_ID"),
  keyId: reqEnv("ASA_KEY_ID"),
  // asaAuth.ts's bundle type still calls this orgId; for v1 the ad-account id is
  // what the context header needs. Only used for the header, never for auth.
  orgId: orgId || adAccountId,
};

const granularity = (process.env.ASA_GRANULARITY?.trim() || "MONTHLY").toUpperCase();

type Probe = { label: string; url: string; method: string; status: number; body: string };

async function probe(
  label: string,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<Probe> {
  try {
    const r = await fetchLike(url, init);
    return { label, url, method: init.method, status: r.status, body: await r.text() };
  } catch (e) {
    // Transport failure (DNS/TLS/offline) is a real answer — never hide it.
    return { label, url, method: init.method, status: 0, body: `TRANSPORT ERROR: ${String(e)}` };
  }
}

/** Structured JSON error ⇒ the route exists but refused us. HTML ⇒ no such route. */
function looksLikeRealRoute(p: Probe): boolean {
  return p.status !== 0 && p.status !== 503 && !p.body.trim().startsWith("<");
}

function show(p: Probe): void {
  const verdict =
    p.status === 0 ? "✗ unreachable"
    : p.status === 404 ? "✗ 404 not found"
    : p.status === 410 ? "✗ 410 gone (API version retired)"
    : p.status === 401 ? "✗ 401 unauthorized (token invalid/expired)"
    : p.status === 403 ? "✗ 403 forbidden (insufficient role/permission)"
    : p.status === 503 && p.body.trim().startsWith("<") ? "✗ 503 HTML (route does not exist)"
    : p.status >= 200 && p.status < 300 ? "✓ OK"
    : `? HTTP ${p.status}`;
  console.log(`\n  ${p.method} ${p.url}`);
  console.log(`  → ${verdict}`);
  const b = p.body.length > MAX_DUMP ? `${p.body.slice(0, MAX_DUMP)}\n  … [truncated ${p.body.length - MAX_DUMP} chars; ASA_DUMP_FULL=1 for all]` : p.body;
  console.log(`  raw: ${b.trim() === "" ? "(empty body)" : b.replace(/\n/g, "\n       ")}`);
}

console.log("=== Apple Ads Platform API v1 probe (live, read-only) ===");
console.log(`adAccountId: ${adAccountId || "(unset)"}   orgId: ${orgId || "(unset)"}   keyId: ${bundle.keyId}`);
console.log("(the private key is never printed or persisted)");

// ── Step 0: auth + negative controls ──────────────────────────────────────────
console.log("\n── Step 0: auth + negative controls ──");
let accessToken: string;
try {
  ({ accessToken } = await mintAsaAccessToken(fetchLike, bundle));
  console.log("✓ token minted (ES256 client-secret accepted by appleid.apple.com)");
  console.log("  note: v1 auth is UNCHANGED from v5 — same scope `searchadsorg`.");
} catch (e) {
  console.error(`✗ token mint FAILED: ${String(e)}`);
  console.error("  Never reached Apple's API. Check clientId/teamId/keyId and that the");
  console.error("  public key is uploaded under Apple Ads > Account Settings > API.");
  process.exit(1);
}

const control = await probe("negative control", `${V1}/me`, {
  method: "GET",
  headers: { Authorization: "Bearer definitely-not-a-valid-token" },
});
if (control.status >= 200 && control.status < 300) {
  console.error("\n✗ ABORT: a bogus token was ACCEPTED. This probe cannot detect failure,");
  console.error("  so none of its results would mean anything. Investigate before rerunning.");
  process.exit(1);
}
console.log(`✓ bogus token rejected as expected (HTTP ${control.status})`);

const missing = await probe("route-existence control", `${V1}/insights/apps/nonsense/query`, {
  method: "POST",
  headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
  body: "{}",
});
console.log(`✓ nonexistent route baseline: HTTP ${missing.status} (${missing.body.trim().startsWith("<") ? "HTML" : "JSON"} body)`);
console.log("  → below: structured JSON ⇒ route EXISTS; HTML/503 ⇒ it does not.");

// ── Step 1: can this credential reach v1 at all? (the invite-wall test) ───────
// /me and /acls are context-free per Apple's v1 contract — no adAccountId needed.
console.log("\n── Step 1: v1 reachability (context-free /me + /acls) ──");
const auth = { Authorization: `Bearer ${accessToken}` };
const me = await probe("me", `${V1}/me`, { method: "GET", headers: auth });
show(me);
const acls = await probe("acls", `${V1}/acls`, { method: "GET", headers: auth });
show(acls);

const reachable = [me, acls].some((p) => p.status >= 200 && p.status < 300);
if (!reachable) {
  console.error("\n✗ v1 is NOT reachable with this credential.");
  console.error("  If both returned 401/403, the API user likely lacks an API role, or the");
  console.error("  account is Search Ads Basic (no API). This is the invite-wall blocker —");
  console.error("  no client-side change fixes it. Raw bodies above are the evidence.");
  process.exit(1);
}
console.log("\n✓ v1 IS reachable — the invite wall is cleared for this credential.");

// Surface any ad accounts Apple reports, so the caller learns the right id to use.
for (const p of [me, acls]) {
  if (p.status < 200 || p.status >= 300) continue;
  try {
    const parsed = JSON.parse(p.body);
    const rows = Array.isArray(parsed?.data) ? parsed.data : parsed?.data ? [parsed.data] : [];
    const ids = rows.flatMap((r: Record<string, unknown>) =>
      [r?.adAccountId, r?.orgId, r?.parentOrgId].filter((v) => v !== undefined && v !== null).map(String),
    );
    if (ids.length) console.log(`  ids visible via /${p.label}: ${[...new Set(ids)].join(", ")}`);
  } catch {
    console.log(`  (/${p.label} body did not parse as JSON — see raw above)`);
  }
}

// ── Step 2: the real prize — search-term popularity ───────────────────────────
// Per the CLI's own contract: POST v1/insights/apps/search-term-popularity/query
// requires ONLY `timeRange` (UTC; WEEKLY_SUN_SAT or MONTHLY; pageSize max 5000).
// Sibling insights (impression-share, keyword suggestions) additionally require a
// `promotedObjectId` — popularity does NOT, which is the structural hint that it
// is not campaign-scoped. Step 2b tests that hint directly.
console.log("\n── Step 2: search-term popularity (the #78-2 unlock) ──");
const ctxHeaders: Record<string, string> = {
  ...auth,
  "Content-Type": "application/json",
  // v1 context format per Apple's contract — note the trailing semicolon.
  ...(adAccountId ? { "X-AP-Context": `adAccountId=${adAccountId};` } : {}),
};
if (!adAccountId) {
  console.log("⚠ ASA_AD_ACCOUNT_ID unset — sending WITHOUT X-AP-Context. If Apple 400s asking");
  console.log("  for context, rerun with the adAccountId from Step 1.");
}

const popBody = JSON.stringify({ timeRange: { granularity }, pagination: { offset: 0, pageSize: 25 } });
const pop = await probe("search-term-popularity", `${V1}/insights/apps/search-term-popularity/query`, {
  method: "POST",
  headers: ctxHeaders,
  body: popBody,
});
console.log(`  request body: ${popBody}`);
show(pop);

// Step 2b — the scope question, answered empirically rather than assumed.
// If popularity returns data with NO promotedObjectId filter, it is not scoped to
// our promoted apps. That is the claim `asa-data-spike.md` needs updated.
if (pop.status >= 200 && pop.status < 300) {
  console.log("\n  ── scope check ──");
  console.log("  The request above carried NO promotedObjectId / campaign filter.");
  console.log("  If the body holds ranked search terms, popularity is NOT campaign-scoped,");
  console.log("  and asa-data-spike.md:36-43 ('account-scoped, not app-scoped') is STALE.");
  console.log("  If Apple instead demands a promoted object, the old scoping still holds.");
}

// ── Step 3: contrast — is the legacy v5 endpoint still alive? ────────────────
// Not required, but it tells us how urgent the migration is before 2027-01-26.
console.log("\n── Step 3: legacy v5 popularity (retires 2027-01-26) ──");
const legacy = await probe("v5 searchpopularity", `${V5}/keywords/searchpopularity`, {
  method: "POST",
  headers: { ...auth, "Content-Type": "application/json", "X-AP-Context": `orgId=${orgId || adAccountId}` },
  body: JSON.stringify({ keywords: ["fitness", "budget"] }),
});
show(legacy);

// ── Verdict ───────────────────────────────────────────────────────────────────
console.log("\n── Verdict ──");
console.log(`v1 reachable:        ${reachable ? "YES" : "NO"}`);
console.log(`v1 popularity:       HTTP ${pop.status}${pop.status >= 200 && pop.status < 300 ? " ✓" : ""}`);
console.log(`v5 popularity:       HTTP ${legacy.status}${looksLikeRealRoute(legacy) ? "" : " (route gone)"}`);

if (pop.status >= 200 && pop.status < 300) {
  console.log("\nNEXT: the raw v1 body above is the ONLY trustworthy source for the parser.");
  console.log("asaClient.ts currently reads v5 keys — keyword|text|searchTerm and");
  console.log("searchPopularity|popularity|score — against a { keywords: [...] } request.");
  console.log("v1 is a timeRange-driven time series, so those keys almost certainly differ.");
  console.log("Rewrite the reader against the observed shape, THEN flip ASA_POPULARITY_ENABLED.");
  console.log("Do not port the old parser on the assumption the keys carried over.");
} else {
  console.log("\nDo NOT flip ASA_POPULARITY_ENABLED. Popularity did not return data;");
  console.log("the raw body above says why. The measured-or-nothing fallback stays correct.");
}
