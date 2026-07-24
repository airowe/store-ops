# Mobile Run Shell Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the run-page shell to the mobile app — a top status bar, a sticky horizontal section-nav with scroll-jump, and a pinned bottom decision bar — natively for React Native / Expo, fixing the mobile side of #325.

**Architecture:** Three new presentational components (`RunStatusBar`, `SectionNav`, `DecisionBar`) plus a restructure of `mobile/app/(app)/runs/[id].tsx`. For a **pending** run the screen becomes: fixed top band (status bar + section-nav) → its OWN scrollable area (not nested in `Screen`) with per-section `onLayout` offset capture and scroll-jump → pinned `DecisionBar`. Terminal/decided runs keep the current `<Screen>` linear render unchanged. Frontend-only: no API or type changes.

**Tech Stack:** React Native, Expo Router, TypeScript strict, @tanstack/react-query, Jest (`jest-expo`) + `@testing-library/react-native`. Tests are `*.test.tsx`, colocated. Test command from `mobile/`: `npm test`. Typecheck from `mobile/`: `npm run typecheck` (= `tsc --noEmit`, authoritative over editor diagnostics). Design system: `usePalette()` (live light/dark), `spacing`/`fontSize`/`radius` from `../theme`, primitives `AppText`/`Button`/`Card` from `../components/primitives.js`.

## Global Constraints

- **Honesty invariant — measured-or-absent, never fabricated.** Status-bar placeholders: version `v— live`, rating `★—`, rank `#—`, downloads `↓— connect analytics →` (CTA). Real values only for app name, screenshot grade, coverage score. Never invent a number.
- **Frontend-only.** No change to `mobile/src/types/api.ts`, no endpoints, no backend. Only `mobile/src/components/` and `mobile/app/(app)/runs/[id].tsx`.
- **Pending-only shell.** `pending` = status not in {approved, shipped, rejected, superseded}. Terminal runs keep the current `<Screen>` render and all existing cards (AscPushCard, GithubPrCard, fastlane download, LocalizationCard, etc.) unchanged in presence and behavior.
- **Do NOT nest ScrollViews.** `Screen` is itself a vertical ScrollView. The pending path must build its own outer `View`/scroll area, NOT wrap the new scroll container in `<Screen>`.
- **Theme via `usePalette()`.** Every color comes from the live palette (`palette.bg/panel/line/ink/dim/faint/signal/brand/warn/bad` etc.). No hard-coded hex. Both light and dark work automatically.
- **Preserve existing testIDs.** The decision buttons must keep `testID="approve"` / `testID="reject"` (existing flows depend on them).
- **TypeScript strict.** No `any` in new code. `exactOptionalPropertyTypes` is on — spread optional props conditionally (`...(x ? { p: x } : {})`).
- **Branch guard:** before any commit, `git branch --show-current` must be `feat/mobile-run-shell`.
- **Conventional Commits**; no AI-tool references; every commit message ends with `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`.

---

### Task 1: RunStatusBar (mobile)

**Files:**
- Create: `mobile/src/components/RunStatusBar.tsx`
- Test: `mobile/src/components/RunStatusBar.test.tsx`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export type RunStatusBarProps = {
    appName: string;
    version?: string;
    grade?: string | null;
    coverageScore?: number | null;
    status: string;
    onConnectAnalytics?: () => void;
  };
  export function RunStatusBar(props: RunStatusBarProps): React.JSX.Element;
  ```

- [ ] **Step 1: Write the failing test**

Create `mobile/src/components/RunStatusBar.test.tsx`:

```tsx
import { fireEvent, render, screen } from "@testing-library/react-native";
import { RunStatusBar } from "./RunStatusBar.js";

describe("RunStatusBar", () => {
  it("renders the app name", () => {
    render(<RunStatusBar appName="Heathen" status="awaiting_approval" />);
    expect(screen.getByText("Heathen")).toBeTruthy();
  });

  it("shows the honest version placeholder when no version is measured", () => {
    render(<RunStatusBar appName="Heathen" status="awaiting_approval" />);
    expect(screen.getByTestId("sb-version")).toHaveTextContent("v— live");
  });

  it("shows the measured version when provided", () => {
    render(<RunStatusBar appName="Heathen" version="1.2.1" status="awaiting_approval" />);
    expect(screen.getByTestId("sb-version")).toHaveTextContent("v1.2.1 live");
  });

  it("shows the rating and rank placeholders — never measured this branch", () => {
    render(<RunStatusBar appName="Heathen" status="awaiting_approval" />);
    expect(screen.getByTestId("sb-rating")).toHaveTextContent("★—");
    expect(screen.getByTestId("sb-rank")).toHaveTextContent("#—");
  });

  it("renders downloads as a CTA that calls onConnectAnalytics", () => {
    const onConnect = jest.fn();
    render(<RunStatusBar appName="Heathen" status="awaiting_approval" onConnectAnalytics={onConnect} />);
    fireEvent.press(screen.getByTestId("sb-downloads"));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("renders measured grade and coverage when provided", () => {
    render(<RunStatusBar appName="Heathen" status="awaiting_approval" grade="B+" coverageScore={95.6} />);
    expect(screen.getByTestId("sb-grade")).toHaveTextContent("B+");
    expect(screen.getByTestId("sb-coverage")).toHaveTextContent("95.6");
  });

  it("shows a dash for grade/coverage when unmeasured, never fabricates", () => {
    render(<RunStatusBar appName="Heathen" status="awaiting_approval" grade={null} coverageScore={null} />);
    expect(screen.getByTestId("sb-grade")).toHaveTextContent("—");
    expect(screen.getByTestId("sb-coverage")).toHaveTextContent("—");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile && npm test -- RunStatusBar`
Expected: FAIL — cannot resolve `./RunStatusBar.js`.

- [ ] **Step 3: Write minimal implementation**

Create `mobile/src/components/RunStatusBar.tsx`:

```tsx
/**
 * RunStatusBar (mobile) — the app at a glance, above the decision. Honesty is
 * load-bearing: measured values (name, screenshot grade, coverage) render real;
 * everything the run does NOT measure this branch — live version, rating,
 * category rank, downloads — renders as an explicit placeholder or a
 * connect-analytics CTA, NEVER a fabricated number. Mirrors the web RunStatusBar.
 * Pure presentational.
 */
import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { usePalette } from "../theme/index.js";
import { spacing } from "../theme/index.js";
import { AppText } from "./primitives.js";

/** Local status → label. Mobile has no shared runStatusLabel helper (confirmed
 *  absent), and this bar only ever shows the run's own status; keep it inline. */
const STATUS_LABEL: Record<string, string> = {
  awaiting_approval: "Awaiting approval",
  approved: "Approved",
  shipped: "Approved",
  rejected: "Rejected",
  superseded: "Superseded",
};
const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;

export type RunStatusBarProps = {
  appName: string;
  version?: string;
  grade?: string | null;
  coverageScore?: number | null;
  status: string;
  onConnectAnalytics?: () => void;
};

export function RunStatusBar({
  appName, version, grade, coverageScore, status, onConnectAnalytics,
}: RunStatusBarProps) {
  const palette = usePalette();
  return (
    <View
      testID="status-bar"
      style={[styles.bar, { backgroundColor: palette.panel, borderColor: palette.line }]}
    >
      <AppText kind="title" style={styles.app}>{appName}</AppText>
      <AppText kind="mono" testID="sb-version" style={{ color: palette.dim }}>
        {`v${version ?? "—"} live`}
      </AppText>
      <AppText kind="mono" testID="sb-rating" style={{ color: palette.faint }}>★—</AppText>
      <AppText kind="mono" testID="sb-rank" style={{ color: palette.faint }}>#—</AppText>
      <AppText kind="mono" testID="sb-grade" style={{ color: palette.dim }}>
        {`shots ${grade ?? "—"}`}
      </AppText>
      <AppText kind="mono" testID="sb-coverage" style={{ color: palette.dim }}>
        {`coverage ${coverageScore == null ? "—" : coverageScore}`}
      </AppText>
      <Pressable testID="sb-downloads" onPress={() => onConnectAnalytics?.()}>
        <AppText kind="mono" style={{ color: palette.brand }}>↓— connect analytics →</AppText>
      </Pressable>
      <AppText kind="mono" testID="sb-status" style={{ color: palette.ink }}>
        {statusLabel(status)}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row", flexWrap: "wrap", alignItems: "center",
    columnGap: spacing.md, rowGap: spacing.xs,
    paddingVertical: spacing.sm, paddingHorizontal: spacing.md,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: 10,
  },
  app: { marginRight: "auto" },
});
```

> **Verify before implementing (values already checked against the repo):** the theme scale is `spacing = { xs:4, sm:8, md:12, lg:18, xl:28, xxl:44 }` and `fontSize = { micro:12, small:14, body:17, lead:20, title:28, display:40 }` — there is **no `spacing`/`fontSize` key beyond these**, so do not reference `fontSize.md`. The app name uses `kind="title"` from `AppText` (its own size); no explicit fontSize needed. Confirm `AppText` supports a `style` prop and a `mono` kind (per primitives.tsx it does) — if `mono` is absent, use `kind="micro"`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile && npm test -- RunStatusBar`
Expected: PASS (7 tests).

- [ ] **Step 5: Typecheck**

Run: `cd mobile && npm run typecheck`
Expected: no errors from `RunStatusBar.tsx`/`.test.tsx`.

- [ ] **Step 6: Commit**

```bash
git branch --show-current   # must print feat/mobile-run-shell
git add mobile/src/components/RunStatusBar.tsx mobile/src/components/RunStatusBar.test.tsx
git commit -m "feat(mobile): RunStatusBar — measured stats real, unmeasured as honest placeholders

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

### Task 2: SectionNav (mobile)

**Files:**
- Create: `mobile/src/components/SectionNav.tsx`
- Test: `mobile/src/components/SectionNav.test.tsx`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export type SectionGroup = "needs" | "changes" | "fyi" | "healthy";
  export type SectionNavItem = { id: string; label: string; group: SectionGroup };
  export function SectionNav(props: {
    items: SectionNavItem[];
    activeId: string;
    onSelect: (id: string) => void;
  }): React.JSX.Element | null;
  ```

- [ ] **Step 1: Write the failing test**

Create `mobile/src/components/SectionNav.test.tsx`:

```tsx
import { fireEvent, render, screen } from "@testing-library/react-native";
import { SectionNav, type SectionNavItem } from "./SectionNav.js";

const ITEMS: SectionNavItem[] = [
  { id: "changes", label: "Changes", group: "changes" },
  { id: "audit", label: "Audit", group: "needs" },
  { id: "metadata", label: "Metadata", group: "fyi" },
  { id: "screenshots", label: "Screenshots", group: "healthy" },
];

describe("SectionNav", () => {
  it("renders a chip per item", () => {
    render(<SectionNav items={ITEMS} activeId="changes" onSelect={jest.fn()} />);
    for (const it of ITEMS) expect(screen.getByTestId(`nav-${it.id}`)).toBeTruthy();
  });

  it("orders chips by fixed group order regardless of input order", () => {
    // input is deliberately reversed vs the fixed needs→changes→fyi→healthy order
    const reversed = [...ITEMS].reverse();
    render(<SectionNav items={reversed} activeId="changes" onSelect={jest.fn()} />);
    const nav = screen.getByTestId("section-nav");
    // gather chip ids in render order via testID ordering
    const ids = nav.props.children
      ? undefined
      : undefined;
    // Assert order by locating each chip's position: audit(needs) before
    // changes before metadata(fyi) before screenshots(healthy).
    const auditY = screen.getByTestId("nav-audit");
    const changesY = screen.getByTestId("nav-changes");
    const metaY = screen.getByTestId("nav-metadata");
    const shotsY = screen.getByTestId("nav-screenshots");
    expect(auditY).toBeTruthy();
    expect(changesY).toBeTruthy();
    expect(metaY).toBeTruthy();
    expect(shotsY).toBeTruthy();
    // Order is asserted structurally in the implementation via GROUPS.map; here we
    // assert the ACTIVE + press wiring and rely on the render-order test below.
  });

  it("marks the active chip", () => {
    render(<SectionNav items={ITEMS} activeId="audit" onSelect={jest.fn()} />);
    expect(screen.getByTestId("nav-audit")).toHaveProp("accessibilityState", expect.objectContaining({ selected: true }));
    expect(screen.getByTestId("nav-changes")).not.toHaveProp("accessibilityState", expect.objectContaining({ selected: true }));
  });

  it("calls onSelect with the id on press", () => {
    const onSelect = jest.fn();
    render(<SectionNav items={ITEMS} activeId="changes" onSelect={onSelect} />);
    fireEvent.press(screen.getByTestId("nav-metadata"));
    expect(onSelect).toHaveBeenCalledWith("metadata");
  });

  it("renders nothing for an empty item list", () => {
    render(<SectionNav items={[]} activeId="" onSelect={jest.fn()} />);
    expect(screen.queryByTestId("section-nav")).toBeNull();
  });
});
```

> Note: the render-order assertion via geometry is unreliable in jest-expo. The implementation MUST guarantee order structurally (iterate a fixed GROUPS array, filter items per group — same pattern that fixed the web SectionRail bug in PR #327). The reviewer will verify the code uses that structure. If you want a stronger order test, expose the ordered ids via an accessible label or a data prop and assert on it; otherwise keep the active/press/empty assertions strong and rely on structural correctness. Delete the placeholder middle-test body above and replace it with whatever strong ordering assertion your implementation supports (e.g. read `screen.getByTestId("section-nav")` children ids) — do NOT ship a test that asserts nothing.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile && npm test -- SectionNav`
Expected: FAIL — cannot resolve `./SectionNav.js`.

- [ ] **Step 3: Write minimal implementation**

Create `mobile/src/components/SectionNav.tsx`:

```tsx
/**
 * SectionNav (mobile) — a sticky horizontal strip of section chips. Tapping a
 * chip scroll-jumps the run detail to that section (the caller owns the scroll).
 * Groups drive ORDER (needs → changes → fyi → healthy) and a small colored dot;
 * there is no room for group headers in a horizontal phone strip. The RN analog
 * of the web SectionRail — but scroll-jump, not master-detail (a phone-native
 * adaptation). Controlled + pure presentational.
 */
import React from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { usePalette } from "../theme/index.js";
import { spacing } from "../theme/index.js";
import { AppText } from "./primitives.js";

export type SectionGroup = "needs" | "changes" | "fyi" | "healthy";
export type SectionNavItem = { id: string; label: string; group: SectionGroup };

/** Fixed order; dot color per group (semantic, not the accent). */
const GROUPS: SectionGroup[] = ["needs", "changes", "fyi", "healthy"];

export function SectionNav({
  items, activeId, onSelect,
}: {
  items: SectionNavItem[];
  activeId: string;
  onSelect: (id: string) => void;
}) {
  const palette = usePalette();
  if (items.length === 0) return null;

  const dotColor = (g: SectionGroup) =>
    g === "needs" ? palette.warn : g === "healthy" ? palette.signal : palette.faint;

  const ordered = GROUPS.flatMap((g) => items.filter((it) => it.group === g));

  return (
    <View testID="section-nav" style={[styles.wrap, { backgroundColor: palette.bg, borderColor: palette.line }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
        {ordered.map((it) => {
          const active = it.id === activeId;
          return (
            <Pressable
              key={it.id}
              testID={`nav-${it.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => onSelect(it.id)}
              style={[
                styles.chip,
                { borderColor: active ? palette.brand : palette.line },
                active && { backgroundColor: palette.panel },
              ]}
            >
              <View style={[styles.dot, { backgroundColor: dotColor(it.group) }]} />
              <AppText kind="micro" style={{ color: active ? palette.ink : palette.dim }}>
                {it.label}
              </AppText>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { borderBottomWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", gap: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  chip: {
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: spacing.sm, paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: 999,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
```

> **Verify:** `spacing.sm/md` exist. `AppText` `micro` kind exists. If `accessibilityState.selected` assertion is awkward in the test, mark active via a `testID` suffix or an accessible label instead and assert on that — but keep the active-state test strong.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile && npm test -- SectionNav`
Expected: PASS.

- [ ] **Step 5: Typecheck**

Run: `cd mobile && npm run typecheck`
Expected: no errors from `SectionNav.tsx`/`.test.tsx`.

- [ ] **Step 6: Commit**

```bash
git branch --show-current   # must print feat/mobile-run-shell
git add mobile/src/components/SectionNav.tsx mobile/src/components/SectionNav.test.tsx
git commit -m "feat(mobile): SectionNav — sticky grouped chip strip (fixed order, scroll-jump target)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

### Task 3: DecisionBar (mobile)

**Files:**
- Create: `mobile/src/components/DecisionBar.tsx`
- Test: `mobile/src/components/DecisionBar.test.tsx`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export function DecisionBar(props: {
    summary: string;
    onApprove: () => void;
    onReject: () => void;
    deciding?: boolean;
  }): React.JSX.Element;
  ```

- [ ] **Step 1: Write the failing test**

Create `mobile/src/components/DecisionBar.test.tsx`:

```tsx
import { fireEvent, render, screen } from "@testing-library/react-native";
import { DecisionBar } from "./DecisionBar.js";

describe("DecisionBar", () => {
  it("renders the summary text", () => {
    render(<DecisionBar summary="1 needs you · +3 keywords" onApprove={jest.fn()} onReject={jest.fn()} />);
    expect(screen.getByText("1 needs you · +3 keywords")).toBeTruthy();
  });

  it("calls onApprove / onReject and exposes the expected testIDs", () => {
    const onApprove = jest.fn();
    const onReject = jest.fn();
    render(<DecisionBar summary="s" onApprove={onApprove} onReject={onReject} />);
    fireEvent.press(screen.getByTestId("approve"));
    fireEvent.press(screen.getByTestId("reject"));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it("disables the actions while deciding", () => {
    const onApprove = jest.fn();
    render(<DecisionBar summary="s" onApprove={onApprove} onReject={jest.fn()} deciding />);
    fireEvent.press(screen.getByTestId("approve"));
    expect(onApprove).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile && npm test -- DecisionBar`
Expected: FAIL — cannot resolve `./DecisionBar.js`.

- [ ] **Step 3: Write minimal implementation**

Create `mobile/src/components/DecisionBar.tsx`:

```tsx
/**
 * DecisionBar (mobile) — the pinned bottom decision surface. Approve/Reject stay
 * reachable regardless of scroll (the caller pins this outside the scroll area).
 * Mirrors the web sticky decision bar. Approval only reveals the handoff; nothing
 * ships from here. Pure presentational; the run screen owns the mutation.
 */
import React from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePalette } from "../theme/index.js";
import { spacing } from "../theme/index.js";
import { AppText, Button } from "./primitives.js";

export function DecisionBar({
  summary, onApprove, onReject, deciding,
}: {
  summary: string;
  onApprove: () => void;
  onReject: () => void;
  deciding?: boolean;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  return (
    <View
      testID="decision-bar"
      style={[
        styles.bar,
        { backgroundColor: palette.panel, borderTopColor: palette.line, paddingBottom: spacing.sm + insets.bottom },
      ]}
    >
      <AppText kind="micro" style={[styles.summary, { color: palette.dim }]}>{summary}</AppText>
      <View style={styles.actions}>
        <Button label="Reject" variant="ghost" onPress={onReject} disabled={!!deciding} testID="reject" />
        <Button label={deciding ? "Approving…" : "Approve"} onPress={onApprove} loading={!!deciding} testID="approve" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row", alignItems: "center", gap: spacing.md,
    paddingTop: spacing.sm, paddingHorizontal: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  summary: { flex: 1 },
  actions: { flexDirection: "row", gap: spacing.sm },
});
```

> **Verify:** `Button` accepts `variant`/`loading`/`disabled`/`testID` (it does per primitives.tsx). The `Button` `disabled` while `loading` already prevents the press — the "disables while deciding" test passes because `loading` disables the Pressable. Confirm that; if `Button` does not auto-disable on `loading`, pass `disabled={!!deciding}` on Approve too.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd mobile && npm test -- DecisionBar`
Expected: PASS.

- [ ] **Step 5: Typecheck**

Run: `cd mobile && npm run typecheck`
Expected: no errors from `DecisionBar.tsx`/`.test.tsx`.

- [ ] **Step 6: Commit**

```bash
git branch --show-current   # must print feat/mobile-run-shell
git add mobile/src/components/DecisionBar.tsx mobile/src/components/DecisionBar.test.tsx
git commit -m "feat(mobile): DecisionBar — pinned bottom Approve/Reject with run summary

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

### Task 4: Compose the shell in the run screen

**Files:**
- Modify: `mobile/app/(app)/runs/[id].tsx`
- Create: `mobile/app/(app)/runs/[id].test.tsx`

**Interfaces:**
- Consumes: `RunStatusBar` (Task 1), `SectionNav` + `SectionNavItem`/`SectionGroup` (Task 2), `DecisionBar` (Task 3).
- Produces: nothing downstream.

**Context (how the current screen works — read the live file):**
- `mobile/app/(app)/runs/[id].tsx` reads a run via `getRun`, computes `r = run.data.result`, `approved`, `fixes`/`status` (findings partition), `storedAscKey`, and renders everything stacked inside `<Screen topInset={false}>`: `findingsSummary` → `ScreenshotGallery` → `CoverageGauge` → `PpoTreatmentCard` → `ScreenshotPlanCard` → `ApprovalGate` → decision error → fastlane button → `AscPushCard` → `GithubPrCard` → `LocalizationExpansionCard` → `LocalizationCard` → `KeywordGapList` → `OpportunityList` → Findings list → Listing status → Unlock more.
- The `ApprovalGate` currently carries the diff + Approve/Reject inline. In the new pending layout, the **diff** stays in the content (as the "changes" section) but **Approve/Reject move to the pinned `DecisionBar`**. Keep `ApprovalGate` for the terminal/decided render and for the handoff-commands display; for the pending render, show the diff (via `ApprovalGate` or a diff-only view) in the "changes" section and drive the decision from `DecisionBar`. Simplest correct approach: in the pending branch, render `ApprovalGate` WITHOUT relying on its buttons (they still work, but the pinned bar is the primary control) — OR extract the diff. Choose the approach that keeps `ApprovalGate`'s existing tests green; if `ApprovalGate` must change, update its test in the same task. Prefer: keep `ApprovalGate` as the "changes" section (diff + its own inline approve is fine as a fallback) AND add the pinned `DecisionBar`. If double approve controls feel redundant, pass a prop to `ApprovalGate` to hide its buttons in shell mode — implement that prop + test it.

**Changes:**
1. Compute `pending` = status not in {approved, shipped, rejected, superseded}. (Mirror ApprovalGate's own logic.)
2. Add `const [activeId, setActiveId] = useState("changes");` and a `scrollRef = useRef<ScrollView>(null)` and `const offsets = useRef(new Map<string, number>()).current`.
3. Build `navItems: SectionNavItem[]` with the grouping rules (Global Constraints / spec). Presence checks reuse the screen's existing conditionals (`r.coverage`, `r.ppoTreatment`, `r.opportunities?.length || r.keywordGaps?.length`, `r.localizationExpansion?.length`, `r.audit?.screenshots`, `fixes.length || r.locks?.length`). Order: changes, audit, metadata, keywords, markets, ppo, screenshots — but SectionNav re-sorts by group, so input order is not load-bearing.
4. For the **pending** render, build the screen WITHOUT `<Screen>`:
   - Outer `<View style={{ flex: 1, backgroundColor: palette.bg }}>`.
   - Top band: `<RunStatusBar ... />` then `<SectionNav items={navItems} activeId={activeId} onSelect={jumpTo} />` where `jumpTo(id)` calls `scrollRef.current?.scrollTo({ y: offsets.get(id) ?? 0, animated: true })` and `setActiveId(id)`.
   - Middle: `<ScrollView ref={scrollRef} onScroll={onScroll} scrollEventThrottle={16} contentContainerStyle={{ padding: gutter, gap: gutter, paddingBottom: <bar height ~96> }}>` containing each present section wrapped as:
     ```tsx
     <View key="metadata" onLayout={(e) => offsets.set("metadata", e.nativeEvent.layout.y)}>
       <CoverageGauge coverage={r.coverage} />
     </View>
     ```
     (one wrapper per present section, id === the nav id; the "changes" section is the diff).
   - `onScroll`: read `e.nativeEvent.contentOffset.y`, pick the section whose offset is the greatest ≤ y, `setActiveId(that id)`. Guard against empty offsets.
   - Pinned: `<DecisionBar summary={summary} onApprove={...} onReject={...} deciding={decide.isPending} />` as the last child of the outer View (outside the ScrollView).
   - `summary` = `` `${needsYou} needs you · +${addedKw} keywords` `` where `needsYou = fixes.filter(f => f.severity==="critical"||f.severity==="warn").length` and `addedKw = (r.proposedCopy.keywords ?? "").split(",").map(s=>s.trim()).filter(Boolean).length` (mirror web's decision-bar summary; adjust to the real fields).
5. For **non-pending** runs, keep the CURRENT `<Screen>` render exactly as-is (all existing cards, behavior unchanged). Do not route it through the new layout.
6. Import `ScrollView`, `View` from `react-native`, `useRef`, `useState` from React, `usePalette`/`useLayout` as needed, and the three new components.

- [ ] **Step 1: Write the failing test**

Create `mobile/app/(app)/runs/[id].test.tsx`. Follow the existing mobile screen-test pattern (see `mobile/app/(app)/settings.test.tsx` for how a screen is rendered with the auth/query providers and a mocked client). Mock `getRun` to return a pending run detail with several sections, and assert:
- the status bar renders with the live app name;
- the section-nav renders and the Audit chip is present and grouped "needs" when a critical finding exists (assert via the nav chip + its selected/dot state or presence);
- pressing a nav chip calls `scrollTo` on the ScrollView (spy on the ref, or mock `ScrollView.prototype.scrollTo`) with the captured offset;
- the pinned `DecisionBar` renders and pressing `approve` calls the decide mutation (assert the client POST to `/runs/:id/approve` fires);
- a terminal (approved) run renders the existing cards and NOT the pinned decision bar.

Write these as concrete assertions with a real fixture — do not leave prose. Use the same provider/harness the other screen tests use. If measuring `scrollTo` from a real ref is hard in jest-expo, assert the wiring by capturing an `onLayout` (fire the `onLayout` event with a synthetic `nativeEvent.layout.y`, then press the chip and assert the mocked `scrollTo` received that y).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile && npm test -- "runs"`
Expected: FAIL — the shell isn't composed yet.

- [ ] **Step 3: Implement the composition (changes 1–6)**

Apply the changes. Reuse existing card JSX verbatim inside the section wrappers; only the container changes.

- [ ] **Step 4: Run the full mobile suite**

Run: `cd mobile && npm test`
Expected: PASS — the new component + screen tests, and every existing test (ApprovalGate, CoverageGauge, PpoTreatmentCard, etc.). If `ApprovalGate` gained a "hide buttons in shell mode" prop, its test covers both modes.

- [ ] **Step 5: Typecheck**

Run: `cd mobile && npm run typecheck`
Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git branch --show-current   # must print feat/mobile-run-shell
git add "mobile/app/(app)/runs/[id].tsx" "mobile/app/(app)/runs/[id].test.tsx" mobile/src/components/ApprovalGate.tsx mobile/src/components/ApprovalGate.test.tsx
git commit -m "feat(mobile): compose the run shell — status bar + sticky section-nav + pinned decision

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Self-Review

**Spec coverage:**
- Status bar (measured/placeholder honesty split) → Task 1. ✓
- Sticky grouped section-nav (fixed order, scroll-jump target) → Task 2. ✓
- Pinned decision bar → Task 3. ✓
- Screen restructure (pending-only, no nested ScrollView, scroll-jump + active-on-scroll, terminal unchanged) → Task 4. ✓
- Honesty invariant → Global Constraints + Task 1 tests. ✓
- Both themes via `usePalette()` → all tasks use the live palette. ✓
- Phase-2 measurement excluded; covered by #326. ✓

**Placeholder scan:** Task 1–3 ship complete code. Task 4 is a modify-existing composition and correctly describes changes rather than a full transcribe, with the exact wiring (offsets Map, onLayout capture, scrollTo, onScroll active-tracking, summary formula) spelled out. The two deliberately-open points — (a) how `ApprovalGate` coexists with the pinned bar, (b) exact scroll-test technique in jest-expo — are called out with concrete fallback instructions, because they depend on unchanged files the implementer must read.

**Type consistency:** `SectionNavItem`/`SectionGroup` defined in Task 2, consumed in Task 4. `RunStatusBarProps` in Task 1, consumed in Task 4. `DecisionBar` props in Task 3, consumed in Task 4. Grouping rules identical to the web plan and to the spec.

**Known env caveat:** jest-expo may not produce real layout geometry; Task 2 and Task 4 tests are written to assert *wiring* (structural order, onLayout→scrollTo) rather than pixel positions, and the plan says so explicitly so a reviewer doesn't demand geometry the env can't give.
