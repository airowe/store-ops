# Ops runbook — light up the credentialed features (#179, #253)

Two features are **code-complete and tested** but dark in production behind
owner-only gates: **ASC one-click push (#179)** and **ASA keyword popularity
(#253)**. Neither needs code — they need the steps below, which only the account
owner can do (they involve prod secrets + Apple credentials).

All commands run from `cloud/`. Secrets are set with `wrangler secret put` (they
never live in the repo or in `wrangler.toml`).

---

## A. Activate credential storage + ASC push (#179)

This lights up: envelope-encrypted credential storage, the keyed autonomous
sweep, and the "Push to App Store Connect" button on approved runs (web +
mobile). Until `CRED_KEK_V1` is set, `credentialsEnabled(env)` is false and no
key can be stored; until `ASC_WRITE_ENABLED` is on, `ascPushRoute` 403s.

### 1. Mint a 32-byte KEK and set it as a secret

`CRED_KEK_V1` must be **base64 of exactly 32 random bytes** (AES-256-GCM key).

```bash
# generate a fresh 32-byte key, base64-encoded
KEK=$(openssl rand -base64 32)
echo "$KEK"        # keep this somewhere safe (a password manager) — losing it
                   #   makes every stored credential un-decryptable

# set it (paste $KEK when prompted)
cd cloud
npx wrangler secret put CRED_KEK_V1
```

> **Custody:** the KEK lives only in the Worker secret store. D1 holds only the
> envelope (encrypted DEK + ciphertext), never the KEK or a plaintext `.p8`.
> Rotation later = add `CRED_KEK_V2` (the code lazy-re-wraps on use); never
> delete V1 until every credential has been re-wrapped.

### 2. Enable ASC writes

`ASC_WRITE_ENABLED` accepts `"1"` or `"true"`.

```bash
npx wrangler secret put ASC_WRITE_ENABLED
# enter: 1
```

> **Sequencing choice (per #179):** you can set `CRED_KEK_V1` first (storage +
> keyed sweep light up, push still 403s) and flip `ASC_WRITE_ENABLED` later once
> you've watched a keyed sweep run cleanly. Or set both now. Both are reversible
> (`wrangler secret delete`).

### 3. Verify

```bash
npx wrangler secret list           # CRED_KEK_V1 + ASC_WRITE_ENABLED present
```

Then in the app: connect an ASC key on an app (Settings/Connect), leave "save
this key" checked, approve a run, and click **Push to App Store Connect**. You
should see "name + subtitle + keywords staged on version X" — no CLI. The
`pushCommands` CLI handoff stays available behind the "Prefer the CLI?"
disclosure.

**Invariants that stay true regardless:** push only on approved/shipped runs +
explicit click; the `.p8` is decrypted per-request and never logged or persisted
onto a run; `applyAscMetadata` only pushes non-empty fields (blank never wipes).

---

## B. Turn on Apple Search Ads keyword popularity (#253)

The OAuth client, the `searchpopularity` reader, the connect route, and the
verification script are all built — and the auth path already matches Apple's
current 2026 **OAuth 2.0** flow (verified against Apple's live docs). They stay
dark behind `ASA_POPULARITY_ENABLED` because Apple's live v5 response shape was
never exercised against a real ASA account here. **Verify against live data before
flipping the flag** — a degraded read must yield "no popularity", never a
fabricated number.

**Current status:** blocked on the Apple side, not ours — obtaining credentials
requires the User Management → API-role flow below, and on the `airowe` account
that page renders blank (a role/provisioning glitch to escalate to Apple). Until
that's resolved there are no credentials to verify with. #253 is code-complete and
blocks nothing else; leave it parked until the Apple-side access is sorted.

### 1. Get ASA API credentials (Apple side) — the 2026 OAuth flow

> **The old "Create API Certificate" button is GONE.** Apple migrated the Search
> Ads API from certificate auth to **OAuth 2.0** (now mandatory; legacy certs work
> only until they expire). Apple no longer issues a private key — **you generate
> your own keypair** and upload only the public half. Our `asaAuth.ts` already
> implements this exact OAuth flow (ES256 JWT → `appleid.apple.com/auth/oauth2/token`,
> `scope=searchadsorg`, `X-AP-Context: orgId=` header), so **no code change is
> needed** — only these Apple-side steps.

1. **Assign yourself an API role.** Apple Ads → **Account Settings → User
   Management** → invite/edit a user → in *User Access and Role* pick an API role
   (**API Account Read Only** is enough for popularity). Accept the invite.
   - ⚠️ If **User Management renders blank**, your account has a role/provisioning
     glitch — user/API management needs the **Account Admin** role, which the
     single-org Account Owner should already hold. This symptom has no documented
     self-serve fix; **escalate to Apple Ads support** (Contact Us in the account
     menu). This is currently the blocker on our account (orgId 22251290).
2. **Generate your own EC P-256 keypair locally** (Apple issues NOTHING to download):
   ```bash
   openssl ecparam -genkey -name prime256v1 -noout -out asa-private-key.pem
   openssl ec -in asa-private-key.pem -pubout -out asa-public-key.pem
   ```
   `asa-private-key.pem` is your private key (it replaces the old Apple `.p8`/PEM).
3. **Upload the public key.** Account Settings → **API** → paste
   `asa-public-key.pem`'s contents → **Save**. Apple returns a code block with
   **`clientId`** (`SEARCHADS.…`), **`teamId`** (often identical to clientId), and
   **`keyId`** (a UUID).
4. **`orgId`** is separate — it's your account id (**22251290** for `airowe`), NOT
   produced by key generation. Supplied via the `X-AP-Context: orgId=` header.

You now have all five: `clientId`, `teamId`, `keyId` (step 3), `orgId` (step 4),
and the private key (step 2).

### 2. Run the verification script against Apple's live API

Creds come from env vars (never disk/logs). From `cloud/`:

```bash
ASA_PRIVATE_KEY_FILE=~/Downloads/asa-key.pem \
ASA_CLIENT_ID=… ASA_TEAM_ID=… ASA_KEY_ID=… ASA_ORG_ID=… \
  npx tsx scripts/verify-asa-popularity.mts
```

It runs the REAL auth + read path and prints: the minted token, the `/acls`
org-reachability probe, and the popularity map for a few sample keywords.

### 3. Two outcomes

- **Numbers return** → the reader works. Set the flag and the numbers flow into
  scoring + UI (labeled `source:"asa"`, never silently blended with derived
  proxies):
  ```bash
  npx wrangler secret put ASA_POPULARITY_ENABLED   # enter: 1
  ```
- **Empty map** → Apple's JSON keys differ from the parser's expected
  (`searchPopularity` / `popularity` / `score`). Add a raw-dump to the script,
  inspect Apple's real JSON, fix `cloud/src/engine/asaClient.ts`'s parser, and
  re-verify. (This is the one bit that may need a small code follow-up — file an
  issue with the raw shape if so.)

---

## Quick reference

| Flag / secret | Feature | Accepted value |
|---|---|---|
| `CRED_KEK_V1` | credential storage (#67/#179) | base64 of 32 random bytes |
| `ASC_WRITE_ENABLED` | ASC one-click push (#179) | `1` or `true` |
| `ASA_POPULARITY_ENABLED` | ASA keyword popularity (#253) | `1` or `true` (after live verify) |

All three are set with `npx wrangler secret put <NAME>` from `cloud/` and removed
with `npx wrangler secret delete <NAME>`.
