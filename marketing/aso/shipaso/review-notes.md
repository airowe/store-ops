# ShipASO — App Review notes (draft for review-details --notes)

ShipASO helps developers improve their App Store search rankings (App Store
Optimization). Here is how to evaluate it:

## Try it immediately — no sign-in required
Open the app and tap "Try it free / Audit any listing". Enter any App Store app
name or bundle id (e.g. "com.apple.weather" or any popular app). ShipASO runs a
real keyword-ranking audit on that listing using public App Store data and shows
the results. This is the core value and requires no account.

## Sign-in (magic link)
Sign-in is by one-time email link — no passwords. It is only needed to save your
own connected apps and run fixes; the free audit above needs no sign-in.

## Why full features need the user's OWN credentials
To write changes back to a developer's App Store Connect listing, ShipASO uses
the developer's OWN App Store Connect API key, entered by them. That key is sent
once over HTTPS to perform the action and is never stored on the device or on our
servers (a privacy-forward design). We cannot provide a shared demo key because
each key is scoped to its owner's own apps. The evaluable, non-credentialed path
is the free audit described above.

## Purchases
Subscription purchases are handled on the web (Stripe Checkout opened in the
system browser); there is no in-app purchase. Tier state is reflected read-only
in the app. (Happy to adjust if App Review prefers a different arrangement.)

## Data / privacy
Only the sign-in email is collected (for the magic link). No tracking, no ads, no
third-party analytics SDKs. Store/API credentials are transient inputs, never
persisted.

Contact: Adam Rowe · adaminsley@gmail.com · <PHONE>
