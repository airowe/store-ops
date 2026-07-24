# Mobile Run Shell Parity — Design Spec

**Date:** 2026-07-24
**Status:** Approved for planning
**Parity target:** the web run shell shipped in PR #327 (`docs/superpowers/specs/2026-07-23-run-shell-layout-design.md`).

## Goal

Bring the run-page shell to the mobile app (`mobile/app/(app)/runs/[id].tsx`), adapted natively for React Native / Expo: a top **status bar** (app-at-a-glance), a **sticky section-nav** that scroll-jumps to each section, and a **pinned bottom decision bar** (Approve/Reject always reachable). Closes the mobile side of the #325 text-heavy problem.

## Platform reality (why this is a port, not a copy)

Mobile is React Native / Expo — no DOM, no CSS grid, no `position: fixed`. The web components (SectionRail, RunDetailPane, `.run-shell` grid) cannot be reused. This spec builds native equivalents on the existing mobile design system: `usePalette()` (live light/dark), the `spacing`/`fontSize`/`radius` scale, and the `Screen`/`AppText`/`Button`/`Card` primitives.

## Scope decisions (locked with the user)

1. **Rail → sticky section-nav + scroll-jump (NOT master-detail).** On a phone, a horizontal scrollable strip of section chips is pinned below the status bar; tapping a chip scroll-jumps to that section. Sections stay stacked and scrollable (the web's master-detail "one section at a time" was an adaptation to the wide sidebar; on a narrow phone, tap-to-jump within a scroll is the natural interaction). The active chip highlights as you scroll.
2. **Decision → pinned bottom action bar.** The run screen is restructured from a single `ScrollView` into a scroll-area + a footer pinned outside the scroll, so Approve/Reject are always reachable — matching web's sticky decision. The footer shows the same summary (`N needs you · +K keywords`).
3. **Status bar — measured-or-placeholder, identical honesty split to web.** Mobile's `RunResult.audit` carries only `liveName` + `screenshots` (no rating/version/rank), exactly like web. So the status bar shows: app name (real), screenshot grade (real), coverage score (real when present); and version `v— live`, rating `★—`, rank `#—`, downloads `↓— connect analytics →` as honest placeholders/CTA. **No fabricated numbers.**
4. **Frontend-only.** No mobile API/type changes. The Phase-2 measurement work (web issue #326) covers mobile too once the shared read is extended — this spec does not extend it.
5. **The pinned-bar restructure applies to PENDING runs only.** Terminal/decided runs (approved/rejected/superseded) keep their current linear render and their existing cards (AscPushCard, GithubPrCard, fastlane download, LocalizationCard) — unchanged in presence and behavior. The section-nav + pinned decision are a pending-run affordance, exactly as on web.

## Honesty invariant (load-bearing)

**Measured-or-absent, never fabricated.** Every status-bar value is a real `RunResult` value or an explicit placeholder. This is the same invariant the web shell holds and it must hold identically here.

## Architecture

Three zones for **pending** runs; terminal runs unchanged.

```
┌─────────────────────────────────────────┐
│ Native nav header ("Run")               │  ← existing, unchanged
├─────────────────────────────────────────┤
│ RunStatusBar (Heathen · v— · ★— · #— …) │  ← new, scrolls with content
│ SectionNav  ‹ Changes  Audit  Metadata › │  ← new, STICKY under the header
├─────────────────────────────────────────┤
│  ▲ scrollable content                   │
│  Changes …                              │
│  Audit …                                │  ← existing cards, unchanged,
│  Metadata …                             │    each wrapped so its Y-offset
│  …                                      │    can be measured for scroll-jump
│  ▼                                      │
├─────────────────────────────────────────┤
│ DecisionBar  1 needs you · +3 kw        │  ← new, PINNED (outside scroll)
│              [Reject]   [Approve]       │
└─────────────────────────────────────────┘
```

### Components

**`RunStatusBar`** (new — `mobile/src/components/RunStatusBar.tsx`)
- Props: `{ appName: string; version?: string; grade?: string | null; coverageScore?: number | null; status: string; onConnectAnalytics?: () => void }` — same shape as web.
- A horizontal, wrap-friendly row of stat cells built with `View`/`AppText` and `usePalette()`. Unmeasured cells render the honest placeholders; downloads is a `Pressable` CTA (calls `onConnectAnalytics`, else no-op/link to settings route).
- `font: mono` for values, `tabular-nums` equivalent not needed (RN numbers align by font); placeholders in `palette.faint`, CTA in `palette.brand`.
- Pure presentational; no data fetching.

**`SectionNav`** (new — `mobile/src/components/SectionNav.tsx`)
- Props: `{ items: SectionNavItem[]; activeId: string; onSelect: (id: string) => void }` where `SectionNavItem = { id: string; label: string; group: SectionGroup }`, `SectionGroup = "needs" | "changes" | "fyi" | "healthy"`.
- A horizontal `ScrollView` (`horizontal, showsHorizontalScrollIndicator={false}`) of `Pressable` chips. Group is conveyed by a small colored dot / tint per group (needs = warn, healthy = signal, changes/fyi = neutral) rather than group headers (no room for headers in a horizontal strip on a phone) — the grouping still drives ORDER (needs → changes → fyi → healthy) and the dot color.
- The active chip is highlighted (filled/underline). Tapping calls `onSelect(id)`.
- Rendered **sticky**: it sits in a non-scrolling band under the native header (see layout below), so it stays visible while the content scrolls.

**`DecisionBar`** (new — `mobile/src/components/DecisionBar.tsx`)
- Props: `{ summary: string; onApprove: () => void; onReject: () => void; deciding?: boolean }`.
- A pinned footer: summary text on the left, Reject/Approve buttons on the right, `palette.panel` background, top border `palette.line`, honors bottom safe-area inset.
- Reuses the existing `Button` primitive with the same `testID="approve"` / `testID="reject"` the current `ApprovalGate` exposes (so existing E2E/approve flows keep working).

**`runs/[id].tsx`** (modified — the run screen)
- Owns `activeId` state (default: first nav item; "changes" is always present → default `"changes"`).
- Builds the `navItems` (grouped, ordered) with the SAME grouping rules as web:
  - `changes` → `"changes"` (always present).
  - `audit`/findings → `"needs"` if any finding is `!f.context && (severity==="critical"||"warn")`, else `"fyi"`.
  - `metadata`(coverage), `keywords`(gaps+opportunities), `markets`(localizationExpansion), `ppo` → `"fyi"`.
  - `screenshots` → grade starts "A"/"B" → `"healthy"`; present but not A/B → `"needs"`; absent → `"fyi"`.
- **Restructures the screen** from `<Screen>` (single ScrollView) into: a fixed non-scrolling top band (status bar + SectionNav), a scrollable middle (a `ScrollView` with an `onScroll` handler + a `ref`), and the pinned `DecisionBar` (pending only). Terminal runs keep using `<Screen>` unchanged. **Do NOT nest the new scroll container inside `<Screen>`** — `Screen` is itself a vertical `ScrollView`, and nesting two vertical ScrollViews is an RN anti-pattern (broken scroll/measurement). The pending path builds its own outer `View` (`flex: 1`, safe-area aware) that lays out top-band / scroll-area / footer directly, bypassing `Screen`. Factor the shared safe-area/padding logic so this doesn't duplicate `Screen` wholesale — a small `ShellFrame` wrapper is acceptable if it keeps the pending layout readable.
- **Scroll-jump:** each section is wrapped in a `View` with `onLayout` capturing its Y offset into a `Map<id, number>`; tapping a nav chip calls `scrollViewRef.scrollTo({ y: offset })`. **Active-chip-on-scroll:** the `onScroll` handler finds the section whose offset is the greatest one ≤ current scrollY and sets `activeId` (throttled with `scrollEventThrottle={16}`). This is the RN analog of the web scroll-spy.
- The status bar receives: `appName = r.audit?.liveName ?? r.currentCopy.name ?? "—"`, `grade = r.audit?.screenshots?.grade ?? null`, `coverageScore = r.coverage?.coverageScore ?? null`, `status`, `onConnectAnalytics` (conditional). Version omitted (placeholder).
- The DecisionBar summary mirrors web: `${needsYou} needs you · +${addedKeywords} keywords` (or the mobile-appropriate phrasing), computed from the same data.

### Data flow

`getRun` (unchanged) → derive navItems + section offsets → `activeId` selects the active chip and scroll-jump target. Decision mutation unchanged (still `decideRun`). No new API calls.

## Section inventory (what maps to a nav item)

Only sections actually present get a chip (same presence checks the screen already uses):

| id | label | source field | group |
|----|-------|--------------|-------|
| `changes` | Changes | always (ApprovalGate diff) | changes |
| `audit` | Audit | `findings` (fixes) / `locks` | needs or fyi |
| `metadata` | Metadata | `coverage` | fyi |
| `keywords` | Keywords | `keywordGaps` / `opportunities` | fyi |
| `markets` | Markets | `localizationExpansion` | fyi |
| `ppo` | PPO test | `ppoTreatment` | fyi |
| `screenshots` | Screenshots | `audit.screenshots` | needs/healthy/fyi |

(Mobile has `keywordGaps` in addition to `opportunities` — both live under the "Keywords" section, matching the current stacked render.)

## Error handling

- Loading/error states: unchanged (existing `ActivityIndicator` / `EmptyState`).
- Empty nav (no sections): "changes" is always present, so ≥1 chip always exists.
- `onLayout` offset not yet captured when a chip is tapped: `scrollTo` with a missing offset is a no-op (guard: only scroll if the offset Map has the id) — never throws.
- Unmeasured status-bar values: placeholders, never throw, never fabricate.
- Terminal runs never mount the pinned bar / section-nav.

## Testing

Jest + `@testing-library/react-native` (`*.test.tsx`), colocated, matching the existing mobile test conventions. Strong assertions.

- **`RunStatusBar.test.tsx`**: app name renders; `v— live` when no version; `★—` and `#—` placeholders; downloads CTA calls `onConnectAnalytics` on press; measured grade/coverage render real when provided; grade/coverage show "—" (never fabricated) when null.
- **`SectionNav.test.tsx`**: renders a chip per item in fixed group order (needs → changes → fyi → healthy) regardless of input order; active chip marked; press calls `onSelect(id)`; group dot color reflects the group.
- **`DecisionBar.test.tsx`**: renders the summary; Approve/Reject call their handlers; buttons expose `testID="approve"`/`"reject"`; disabled while `deciding`.
- **`runs/[id].test.tsx`** (new or extended — check for an existing test): for a pending run, the status bar + section-nav + pinned DecisionBar render; the nav groups the Audit chip into "needs" when a critical/warn finding is present; tapping a chip triggers a `scrollTo` (mock the scroll ref) to that section's captured offset; Approve/Reject still call `decideRun`. Terminal-run render unchanged (existing cards still present). If jsdom/RN test env lacks layout, assert the offset-capture + scrollTo wiring via mocked `onLayout`/ref rather than real geometry.

## Parity checklist vs web

- [x] Status bar with the same measured/placeholder split and honesty invariant.
- [x] Section navigation grouped needs/changes/fyi/healthy in fixed order.
- [x] Always-reachable decision (pinned bottom bar ≈ web's sticky decision).
- [x] Pending-only shell; terminal render unchanged.
- [~] One-section-at-a-time: intentionally adapted to scroll-jump for mobile (per user decision) — the section-nav + jump is the phone-native equivalent of the rail.
- [x] Both themes via `usePalette()` (already dual-theme).

## What this spec does NOT change

- No mobile API/type changes; no backend.
- No change to terminal-run cards (AscPushCard, GithubPrCard, fastlane, LocalizationCard) behavior.
- Does not extend the audit read to measure version/rating/rank (that's the shared Phase-2, tracked in #326).
- Does not touch the web app.

## Follow-up

Once #326 lands (audit read carries version/rating/rank), wire the mobile `RunStatusBar` to the new fields — same one-line change as web, placeholders become real. No separate issue needed; #326 covers the shared read.
