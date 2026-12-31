# Launch week runsheet — 0.1.1 is live, 0.1.2 is next

0.1.1 was approved and released on 2026-09-08. Store link:
https://apps.apple.com/us/app/shipaso-keyword-ranks/id6787632160

This is the do-it-now ordering for the week after approval. It follows the
playbook (`docs/shipaton/buildinpublic-playbook.md`): X first, then Bluesky,
then the Discord channel, reply to every substantive comment, record every
post URL in the journey feed. Honesty invariants apply in public: measured
numbers or nothing, and never say the agent ships to a store on its own.

## Day 1 (today): the launch beat

Text is in `docs/shipaton/posts/2026-09-09-live-on-the-app-store.md`.

- [ ] Screenshot the live product page for the card. Nothing in the repo is a
      current capture of the approved listing.
- [ ] Post the X thread. Pin it, replacing the 09-08 offer pin (the offer is
      tweet 5 of this thread, so nothing is lost).
- [ ] Post the Bluesky short (`scripts/post-beat.mjs`, see
      `docs/shipaton/local-post-runsheet.md` for the env).
- [ ] Drop the X link in the Shipaton Discord #post-engagement-boost.
- [ ] Put both URLs on the 2026-09-08 feed entry: `links.post`, and
      `links.bsky` if you want the second one shown.
- [ ] Tag @RevenueCat on X. The IAP story is theirs to amplify and the
      Shipaton is their hackathon.

## Day 1: the channels that send installs, not just impressions

Everything on the landing page already points at the listing (hero button,
footer, and a Smart App Banner meta tag so Safari on iPhone shows the install
strip at the top of shipaso.com). What is left is manual:

- [ ] **Show HN.** Title: "Show HN: ShipASO – an ASO agent that audits your
      App Store listing and reads the rank back". First comment is the
      honest version: the free rank check is the public iTunes Search API,
      no paid data source, approval is the terminus. Link the journey page,
      not the store; HN does not install apps, it reads.
- [ ] **r/iOSProgramming and r/SideProject.** Lead with the two-rejection
      story and the review-notes bug. Rejection posts out-engage launch posts
      and both subs allow a store link in the body.
- [ ] **Indie Hackers.** Post the journey as a "launched" milestone with the
      timeline from the thread.
- [ ] **The MCP registry listing.** `docs/mcp-registry-publish.md` is the
      procedure. The registry entry should mention the app now that it
      exists.
- [ ] **Product Hunt: not this week.** Hold until 0.1.2 is live with the new
      UI. A PH launch is one shot and the current build is the pre-brand
      look.

## Days 2 to 7: keep the daily cadence

- [ ] One Shipaton audit post per day, per the 09-08 template. Every reply
      with a store link is a lead who already has an app to audit.
- [ ] Build-log thread on the usual day (`packages/postedge/buildlog.mjs`).
- [ ] Reply to every comment within the day. Note any suggestion that could
      ship in the feed entry body when it does.

## What to measure, and where it goes

Numbers appear on the journey page only once they are measured:

- App Store Connect → Analytics → App Units and Impressions (daily, 0.1.1
  onward). Record the first week's total in a feed entry only if it is a
  real number from ASC, never an estimate.
- `cloud` ops heartbeat (#572) already files prod and ASC state daily; read
  it before writing any post that mentions state.
- Sign-ups on app.shipaso.com with the SHIPATON26 code: the `comped`
  billing rows.

## Listing enrichment, done 2026-09-09 (all via `asc`, app 6787632160)

Live now, no review needed:

- Promotional text on 0.1.1 now carries the Shipaton Pass line (code
  SHIPATON26, free Startup until Dec 31).
- Featuring nomination "ShipASO launch" (APP_LAUNCH) submitted to Apple
  editorial, publish date 2026-09-11.

Prepared, waiting on a review submission (Apple allows one per platform at a
time, and 0.1.2 holds it). The day 0.1.2 clears, add these to a new review
submission and submit:

- **Custom product page "Shipaton"** — page `a59355bd-…`, deep link
  shipaso.com/#shipaton, promotional text with the pass, iPhone 6.9" set
  (login, preview, proof) and an iPad 13" set (login). Its URL for posts:
  https://apps.apple.com/us/app/shipaso-keyword-ranks/id6787632160?ppid=a59355bd-291b-4870-981d-abd9ee3df96a
- **In-app event "Shipaton audits, one a day"** — event `6810242656`,
  SPECIAL_EVENT, Sep 10 to Sep 30, 22 territories, en-US copy, event card
  (1920x1080) and details image (1080x1920) uploaded. `asc app-events submit`.
- **Promoted purchases** for Indie, Startup and Scale, each with a 1024x1024
  image on a new subscription version (v2). These clear the three
  `subscriptions.images.recommended` warnings in `asc review doctor`.

Captures used are in `marketing/aso/shipaso/captures-2026-09-09/`, from the
0.1.2 Release simulator build (iPhone 17 Pro Max and iPad Pro 13, status bar
overridden to 9:41). The signed-in screens are captured there too but are
not on the store: they are the pre-redesign look (#574).

App preview video: not made. It attaches to a version localization, 0.1.2 is
locked in review, and the only screens worth filming are the public ones.
Film it after #574 lands and attach it with the next version.

## 0.1.2: the new UI

0.1.2 is the brand build: Fraunces, Space Grotesk and JetBrains Mono shipped
in the binary, dark-first on a fresh install, the public screens composed in
the landing page's identity, and the app card saying what a quiet week
recorded (#539, #540, #550). Build number is minute-stamped from
`mobile/fastlane/Fastfile`; the pipeline is fastlane, not EAS.

What's New text for the ASC version (4000 char cap, this is well under):

> The app now looks like ShipASO. New typefaces, a dark theme by default
> (light is one tap away in Settings), and public screens redrawn to match
> shipaso.com. The app card now says what a quiet week recorded: how many
> proposals the loop logged and that nothing moved, instead of showing
> nothing. Every number on every screen is still measured or shown as a
> dash.

Steps, all `asc` (app id 6787632160):

1. `cd mobile && set -a && . ../.env && set +a && fastlane ios build`
2. `fastlane ios upload` (TestFlight only, no review submit by design)
3. `asc versions create --app 6787632160 --version 0.1.2 --platform IOS`
4. Set the What's New text on the version's en-US localization.
5. `asc builds latest --app 6787632160 --version 0.1.2` for the build id,
   then `asc versions attach-build --version-id <id> --build <build>`.
6. Preflight per `asc-submission-health`, then
   `asc submit create --app 6787632160 --version 0.1.2 --build <build> --confirm`.
7. Review notes: the 90-day review token flow from
   `marketing/aso/shipaso/review-notes-0.1.1.md` still applies. Paste it
   again. The August rejection was a missing note, not a missing feature.
