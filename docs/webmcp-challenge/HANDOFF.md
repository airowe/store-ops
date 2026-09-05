# WebMCP Challenge — handoff and release record

Last updated: 2026-09-03

## Code and deployment

- Commit `706b61d8` adds browser-native WebMCP registration verification,
  untrusted-content hints, and a clear stage receipt.  It is intended for
  production through the guarded `main` deployment workflow.
- The expected `/runs` tool set is five tools: `whoami`, `describe_boundary`,
  `list_pending_runs`, `explain_run`, and `request_notification`.
- A run-detail page (`/runs/<run-id>`) correctly exposes seven tools.  Its two
  additional, page-scoped tools are `get_run`, `draft_alternative`, and
  `stage_for_approval`.
- The safety boundary is unchanged: there is no approve, publish, ship, or
  push WebMCP tool.  Staging changes what a person reviews, never whether it
  is approved; App Store publishing remains separate.

## Verification already completed

- `pnpm --dir cloud/web typecheck` passed.
- Focused WebMCP tests passed (78 tests): registry, hook, panel, and handlers.
- HyperFrames project validation passed with no lint, runtime, layout, motion,
  or WCAG contrast failures.

## Submission material

- Submission draft: `docs/webmcp-challenge/submission.md`.
- The deadline is recorded as **2026-09-03, 5:00pm PT**, confirmed against the
  Devpost submission countdown.
- Editable demo: `docs/webmcp-challenge/hyperframes-polish/`.
- Superseded render (do not upload):
  `docs/webmcp-challenge/hyperframes-polish/renders/hyperframes-polish_2026-09-02_22-47-45.mp4`.
- Final render uploaded to YouTube:
  `docs/webmcp-challenge/hyperframes-polish/renders/shipaso-webmcp-submission.mp4`
  (44.0 seconds, 1920×1080, 30fps, H.264/AAC, 25.0 MB).
- Public demo: https://youtu.be/oAaqql8o_k0
- Devpost entry: https://devpost.com/software/shipaso
- Submission status: **submitted** on 2026-09-03; Devpost confirmed that it remains editable until the deadline.
- The final render was inspected at its end card.  The personal-email account
  region is fully masked; the panel reports browser verification of seven
  run-detail tools and uses the current truthful boundary language.

## Superseded render — do not upload

Two public-facing problems must be fixed before upload:

1. The bottom-left account chip exposes a partially legible personal email.
2. It contains a stale, inaccurate statement that approval requires a “real
   click” and the server rejects approval otherwise.  The actual, defensible
   guarantee is the absence of any approval/publishing WebMCP tool and the
   explicit human approval boundary.  Do not represent a client-side click as
   a server-enforced proof of human intent.

The seven-tool count in that footage is **not** a problem: the captured route
is a run detail page, where seven tools are expected.  The submission’s
five-tool count refers specifically to `/runs`.

## Completed final revision

- The editable HyperFrames composition now includes a visually explicit
  full-listing proposal card: app name, subtitle, keywords, and promotional
  text.  It is labelled as proposal coverage; the real displayed run remains
  accurately labelled as staging subtitle plus keywords only.
- A licensed premium ambient-tech music bed is placed quietly under the
  narration, with subtle interface SFX at scene transitions.
- The staged-run screen's bottom strip is masked so it exposes neither the
  personal account email nor the old `Approve & reveal push` control.
- Review preview: `http://localhost:3004/#project/hyperframes-polish` (local, may not be running).
- The music provider is authenticated and the chosen 50-second track is frozen
  locally at `.media/audio/bgm/bgm_001.wav`.
