# Phase 3 QA re-check: the two FAILs from the final run (PR #11817)

**Code tested:** `4344ca651a` (head of #11817). It contains the fix commit `86750dec5d` ("erase credentials and resolve channel rows during a KMS outage"). The built `packages/core/dist/.../credentials-service.js` was checked and contains the fix. No source file was changed.

**Verdict: approve.** Both cases that failed in `report-final.md` now pass live. The per-user Gmail channel, which the final run did not cover, also passes against a local fake Google.

| Case | Before (`0e81a646cb`) | Now (`4344ca651a`) | Evidence (`recheck/logs/`, `recheck/shots/`) |
|---|---|---|---|
| 1a. OAuth Disconnect, not forced, Vault+fallback outage | PASS | **PASS** | `OAUTH-forced-disconnect.txt` |
| 1b. OAuth **forced** Disconnect, Vault+fallback outage | FAIL (`EncryptionUnavailableError`) | **PASS** | `OAUTH-forced-disconnect.txt` |
| 2. Per-user IMAP channel poll during the outage, then recovery | FAIL (status `error`, never recovered) | **PASS** (2 runs) | `P3-S11-imap-user-channel-run1.txt`, `-run2.txt`, `worker-S11-*.log`, shot `imap-channel-connected-after-recovery.png` |
| 3. Per-user Gmail channel poll during the outage, then recovery (fake Google) | not run | **PASS** | `P3-S11-gmail-user-channel.txt`, `fake-google.log`, `worker-S11g-*.log`, shot `gmail-channel-connected-after-recovery.png` |

## Environment

The final run's worktree and its private secrets directory no longer existed. Its containers (`qa11817-*`) were still running, but without the passwords, JWT secret and fallback key they could not be reused. So I built a new, separate stack with the same shape and left `qa11817-*` alone:

- Postgres (pgvector pg17) `qaed98-pg` on port 55471, database `kms3d`.
- Vault 2.2.2 in dev mode `qaed98-vault` on port 58241, with its own random root token, the `om-app` and `om-readonly` policies, and an audit log.
- GreenMail `qaed98-mail`: IMAP on 53161, SMTP on 53041.
- Production build (`next build`, `NODE_ENV=production`) on port 5093. Port 5001 was not used.
- Tenants: A was created by `mercato init` and B by `auth setup`. Both ran with Vault only, so both have Vault keys. Every test below ran in the **Vault+fallback** profile with the `reject` policy and `VAULT_RECOVERY_COOLDOWN_MS=5000`.
- Outage = `docker pause qaed98-vault`.
- Scripts are in `recheck/scripts/`. They are the final run's scripts with the paths and ports changed. `fake-google.mjs` and `google-preload.cjs` are new.
- Secrets are kept in a private 0700 directory. Every log was redacted, and a scan found 0 secret values in `recheck/`.

## Case 1: OAuth forced Disconnect during the outage: PASS

The steps were the same as in the final run:

1. Connect tenant B's `test_oauth_grant` through the API while Vault is up.
2. Stop the server and pause Vault.
3. In a **separate cold `node` process**, resolve `integrationOAuthGrantService` from the app's DI container and call `disconnect()`.

| Step | Result | Grant row (`test_oauth_grant__oauth_grant`) |
|---|---|---|
| Before (Vault up) | connected; the credentials open with B's Vault key | `deleted=false`, md5 `a81df94f…`, 1231 chars |
| `force:false`, Vault paused | `OAuthGrantError disconnect_tokens_unreadable` | **unchanged**: `deleted=false`, same md5 |
| `force:true`, Vault paused | returned `{"erased":true,"revocation":"failed","failureReason":"undecryptable"}` in 1.1 s, with no `EncryptionUnavailableError` | tombstoned: `deleted_at=15:13:55`, `credentials={}` (stored plain, empty). Live grant rows: 0 |

- The integration log shows `oauth_disconnected`, and `oauth_revocation_pending` / `oauth_revocation_failed`. That is expected: the tokens cannot be read, so they cannot be revoked at the provider.
- The client-config row (`test_oauth_grant`, `clientId`/`clientSecret`) stays live. It is a different row and is not part of the grant.

## Case 2: per-user IMAP channel during the outage: PASS (2 runs)

The steps were the same as in the final run:

1. Add a poll-tick schedule row for B.
2. Connect a per-user IMAP channel with `POST /api/communication_channels/channels/connect/credentials` (GreenMail).
3. Run `mercato scheduler start`, a `communication-channels-poll-tick` worker and a `communication-channels-poll` worker as 3 separate processes.
4. Ingest a baseline mail.
5. Restart both workers so that B is cold in them, send a new mail, then pause Vault.

No manual poll was used at any point.

| Run | Baseline | During the outage (about 2 min) | After Vault returns (same processes) |
|---|---|---|---|
| 1 (channel `fbcc7e72`) | ingested at 15:14:20 | `status=connected` the whole time; from about +60 s, `last_error=credentials_unavailable`; `last_polled_at` and the cursor unchanged; 0 dead letters | Unpaused at 15:16:33. Outage mail ingested at **15:17:30**; `status=connected`, `last_error=null` |
| 2 (channel `fc7a2109`) | ingested at 15:23:03 | the same: `connected` + `credentials_unavailable` | Unpaused at 15:25:15. Outage mail ingested at **15:26:12**; `connected`, `last_error=null` |

- The poll worker logs `channel credentials unavailable; skipping poll | reason=no-dek` for the channel, plus `Vault read error | VaultRequestTimeoutError`. In the final run the first of these lines never appeared.
- The UI channel detail shows the channel active with 2 messages.

## Case 3: per-user Gmail channel during the outage, with a fake Google: PASS

**Setup:**

- `fake-google.mjs` is a local HTTP server. It implements the OAuth token endpoint, userinfo, and the Gmail endpoints `profile`, `history`, `messages/{id}?format=raw|metadata`, `watch` and `stop`.
- `google-preload.cjs` is a `NODE_OPTIONS=--require` preload. It reroutes `fetch()` to the 4 Google hostnames, and only those, to the fake. It was loaded in the server and in all 3 worker processes.
- The connect used the real flow:
  1. `PUT /api/integrations/channel_gmail/credentials` sets B's tenant OAuth client (fake id and secret).
  2. `POST /api/communication_channels/oauth/gmail/initiate` returns an authorize URL on `accounts.google.com` with a state.
  3. `GET .../oauth/gmail/callback?code&state` with the state cookie answers 302 to `/backend/profile?oauth=connected`.
- This gives a per-user channel (`user_id` set, `credentials_ref` set). Its `channel_gmail` credential row is per-user and sealed with B's Vault key (fields accessToken, refreshToken, expiresAt, scopes, email, userId).

**Result:**

- **Baseline:** the mail was ingested at 15:18:35 and the cursor moved from 1000 to 1001.
- **Outage:** the workers were restarted (B cold), one fake mail was added, and Vault was paused at 15:18:46.
  - `status=connected` the whole time; from about +60 s, `last_error=credentials_unavailable`.
  - The cursor stayed at 1001.
  - **0 Gmail API calls reached the fake during the outage**, so the adapter was never called with empty credentials.
  - The worker logged `channel credentials unavailable; skipping poll | reason=no-dek`.
- **Recovery:** Vault was unpaused at 15:20:47. The same processes ingested the outage mail at **15:21:45**; cursor 1002, `connected`, `last_error=null`.

Outlook (MS365) was not run. It uses the same `resolveChannelCredentials` → `resolveById` path, which Gmail and IMAP now both cover live. A fake Microsoft Graph would be a separate harness.

## Harness side effects (not product results; disclosed)

- **IMAP channel `fbcc7e72` showed `error: self-signed certificate`** after run 1. It was written at 15:18:35 by the Gmail run's workers, with Vault up. I started those workers without `NODE_TLS_REJECT_UNAUTHORIZED=0`, which GreenMail's self-signed STARTTLS needs. This is my mistake, not an outage path.
  - The shot is kept as `HARNESS-ARTIFACT-imap-error-from-gmail-run-workers-without-tls-override.png`.
  - That channel was then soft-deleted in the disposable DB, and IMAP run 2 was done on a fresh channel.
- **Gmail channel `396cff08` went to `requires_reauth` at 15:23:03.** That was after case 3 had finished. The IMAP run-2 workers had no fake-Google preload, so they polled the Gmail channel against the **real** Google endpoints with the fabricated token and client id, and Google rejected them ("OAuth client was not found" / invalid credentials).
  - No real account, token or data was involved.
  - If this harness is reused, give every worker the preload, or delete the Gmail channel before running other channel tests.
- The first app build failed because of a stale Turbopack cache: it was started before `yarn generate` had run once, so `module-package-sources.css` was cached as missing. Deleting `apps/mercato/.mercato/next` fixed it.

## What this run does not show

- Outlook/MS365 (see case 3).
- The forced disconnect still has no HTTP or UI caller in OSS. As in the final run, it was driven through the DI service from a separate process.
- Recovery after the outage took about 57 s (IMAP) and 58 s (Gmail) from unpause to ingest with a 10 s poll interval. That is a poll-tick or backoff interval, not a failure; the timing was not investigated further.
