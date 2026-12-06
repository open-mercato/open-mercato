# Phase 3 QA: per-user Outlook / Microsoft 365 channel during a Vault outage (PR #11817)

**Code tested:** `4344ca651a` (head of #11817, checked with `gh pr view` at the time of the run). No source file was changed.

**Verdict: PASS (2 live runs).** A per-user Outlook channel, connected through the real OAuth initiate/callback, keeps `status=connected` during a Vault outage. Its polls are skipped with `last_error=credentials_unavailable`. **0 Microsoft calls** go out during the outage. After Vault comes back, the same worker processes fetch the mail that arrived during the outage and clear the error. No manual poll was used.

| Run | Outage | Tenant B poll-ticks during the outage | Polls skipped (`no-dek`) | Microsoft calls during the outage | After unpause |
|---|---|---|---|---|---|
| 1 (channel `755c2b48`) | 15:36:47–15:39:20 (2 min 33 s) | 2 (15:37:33, 15:38:33) | 2 | **0** | outage mail ingested at 15:39:34 (14 s); `connected`, `last_error=null` |
| 2 (channel `841d3068`) | 15:40:48–15:45:53 (5 min 5 s) | 4 (15:41:41, 15:42:46, 15:43:51, 15:44:56) | 4 | **0** | outage mail ingested at 15:46:01 (8 s); `connected`, `last_error=null` |

Evidence is in `outlook/` (also pushed to `qa-evidence-pr-11817` under `pr-11817/recheck-4344ca651a/outlook/`):
- `logs/P3-S11-outlook-user-channel-run1.txt` and `-run2.txt`: the full run transcripts, with DB channel state before, during and after the outage.
- `logs/fake-ms-run1.log` and `-run2.log`: every request that reached the fake Microsoft.
- `logs/worker-S11o-{sched,poll-tick,poll}-run{1,2}.log` and `logs/server-S11-outlook-run{1,2}.log`: worker and server logs.
- `shots/outlook-channel-connected-after-recovery.png`: the screenshot after recovery.

## Environment

The earlier `qaed98-*` stack and its private secrets were gone, so this run used a new, separate stack with the same shape:

- Worktree at `4344ca651a`. It ran `yarn install`, `yarn build:packages`, `yarn generate`, `yarn build:packages` again, then `next build` with `NODE_ENV=production` (fresh `BUILD_ID` 16:32 CET). The app ran with `mercato server start` on **port 5094**. Port 5001 was not used.
- Postgres `qa1720-pg` (pgvector pg17) on 55481. Vault 2.2.2 dev `qa1720-vault` on 58251, with the `om-app`/`om-readonly` policies, an app token, and the audit device.
- Tenants A (`mercato init`) and B (`auth setup`) were both created with **Vault only**, so both have Vault keys (`secret/tenant_key_<id>`). All test processes ran with the **Vault+fallback** profile, `OM_ENCRYPTION_UNAVAILABLE_POLICY=reject` and `VAULT_RECOVERY_COOLDOWN_MS=5000`.
- Outage = `docker pause qa1720-vault`. Recovery = `docker unpause`.
- Secrets were kept in a private 0700 directory and never printed. The logs were redacted, and a scan of `outlook/` found 0 secret values. The fake issues random tokens and never logs them.

## Fake Microsoft (`scripts/fake-ms.mjs`, `scripts/ms-preload.cjs`)

The endpoints were taken from the adapter source (`packages/channel-ms365/src/modules/channel_ms365/lib/oauth.ts`, `graph-client.ts`, `adapter.ts`):
- **Entra:** `login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize` and `/token`.
  - The token endpoint handles the `authorization_code` grant (it requires a `code_verifier`) and the `refresh_token` grant.
  - It returns an `id_token` with `preferred_username` and `tid`.
- **Graph:**
  - `GET /v1.0/me` for the profile lookup at connect.
  - `GET /v1.0/me/mailFolders/inbox/messages/delta`, plus following the returned `@odata.deltaLink` on the `graph.microsoft.com` origin, as the adapter's origin check requires.
  - `GET /v1.0/me/messages/{id}/$value` for the raw MIME.
- Unknown Microsoft paths answer 404 `NotFaked`. None were hit.
- `ms-preload.cjs` (`NODE_OPTIONS=--require`) reroutes `fetch()` for exactly two hosts, `login.microsoftonline.com` and `graph.microsoft.com`, to the fake. All other hosts are untouched. Both adapter clients use global `fetch` (`fetchWithTimeout`, `requestOAuthToken`), so the preload covers every call. No `OM_CHANNEL_MS365_*_BASE_URL` override was used.
- **Every process had the preload,** checked per pid with `ps eww`:
  - server group: 2 node pids
  - scheduler: 2
  - poll-tick worker: 2
  - poll worker: 2
  - the restarted poll-tick and poll workers before each outage: 2 each
  - All of them showed `NODE_OPTIONS … ms-preload.cjs` and `QA_FAKE_MS=http://127.0.0.1:58852`.
- `NODE_TLS_REJECT_UNAUTHORIZED` was **not** set. The fake is plain HTTP on loopback, and no TLS endpoint was involved.

## Steps (each run)

1. **Connect through the real OAuth flow**, as `adminb`:
   - `PUT /api/integrations/channel_ms365/credentials` set B's tenant OAuth client (fake id and secret, tenant `organizations`).
   - `POST /api/communication_channels/oauth/ms365/initiate` returned an authorize URL on `login.microsoftonline.com/organizations/oauth2/v2.0/authorize` with a `state` and `code_challenge_method=S256`.
   - `GET /api/communication_channels/oauth/ms365/callback?code&state`, sent with the state cookie, answered `302 /backend/profile?oauth=connected&provider=ms365&channelId=…`.
   - The fake log shows the code exchange with `has_code_verifier=true` and the requested scopes `offline_access openid profile email https://graph.microsoft.com/{User.Read,Mail.ReadWrite,Mail.Send}`, then `GET /me`.
   - Result: a **per-user** channel (`user_id` set, `credentials_ref` set, `external_identifier=b-outlook@qa.local`). Its `channel_ms365` credentials row is user-scoped and is sealed with **B's Vault key**, outer and inner blob (fields accessToken, refreshToken, expiresAt, scopes, requestedScopes, email, displayName, tenantId, userId).
   - The poll interval was set to 10 s in the DB. B got a poll-tick schedule row (a copy of A's module row; `auth setup` registers none). B got a CRM person for the sender, because inbound e-mail admission skips unknown senders.
2. **Start the scheduler, a `communication-channels-poll-tick` worker and a `communication-channels-poll` worker** as 3 separate processes, all with the preload.
3. **Baseline, Vault up:** the fake mailbox got `outlook-base`. It was ingested by the workers (run 1 at 15:36:33, run 2 at 15:40:36). The delta cursor moved `qa-0 → qa-1`.
4. **Outage:**
   - Both workers were restarted, so tenant B was cold in them.
   - `outlook-outage` was added to the fake mailbox, and Vault was paused.
   - The state was checked every 15 s.
5. **Recovery:** Vault was unpaused. The same scheduler, tick and poll pids kept running, and no manual poll was used.

## Results

DB channel state, from the run transcripts (`deltaLink` shows only the fake's delta token number):

| Moment | Run 1 | Run 2 |
|---|---|---|
| Before the outage | `connected`, `last_error=null`, `last_polled_at` 15:36:33, `deltaLink=qa-1`, 1 msg | `connected`, `null`, 15:40:36, `qa-1`, 1 msg |
| During the outage, before the first tick | unchanged | unchanged |
| During the outage, from the first B tick on (about +60 s) to the end | `connected`, **`last_error=credentials_unavailable`**, `last_polled_at` unchanged (15:36:33), cursor unchanged `qa-1`, 1 msg, 0 dead letters | `connected`, **`credentials_unavailable`**, unchanged 15:40:36, `qa-1`, 1 msg, 0 dead letters (16 checks over about 4 min) |
| After unpause | 15:39:35: `connected`, `last_error=null`, `last_polled_at` 15:39:34, `qa-2`, **2 msgs** | 15:46:04: `connected`, `null`, 15:46:01, `qa-2`, **2 msgs** |

- **Graph calls:**
  - `fake-ms-run{1,2}.log` has **no** `graph.microsoft.com` or `login.microsoftonline.com` request between pause and unpause (the counter in each transcript is `0`).
  - Over each whole run there were 0 requests with a bad token (`auth=bad`) and 0 refresh-token grants. So the adapter was never called with empty or unreadable credentials, and no token refresh was attempted during the outage.
- **Worker logs during the outage:**
  - The poll worker logs only `channel credentials unavailable; skipping poll | reason=no-dek | <channel>` and `Vault read error | VaultRequestTimeoutError`, 2× each in run 1 and 4× each in run 2, one pair per tick.
  - The poll-tick worker logs `enqueued 1` for B on every tick, with no warnings.
  - Each poll job ends `Job completed`, not failed.
- **Never** `error` or `requires_reauth`: both channel rows ended `connected` with `last_error=null`.
- **Ingested messages:** `outlook-base-…@qa.local` and `outlook-outage-…@qa.local` in both runs.
- **UI:** the channel detail page for `841d3068` shows "B Outlook · ms365 · b-outlook@qa.local", **Active**, 2 messages (`shots/outlook-channel-connected-after-recovery.png`).

## Harness notes (not product results)

- **Attempt 1 aborted before connect.**
  - Initiate answered `{"code":"missing_secret"}` because my production env had no `OM_HUB_OAUTH_STATE_KEY` (or `KMS_MASTER_KEY`). Production requires one of them by design (`oauth-state.ts`).
  - I added the key to the private env and re-ran. The log is kept as `logs/ATTEMPT1-missing-oauth-state-key.txt`.
  - That attempt had already created B's CRM person and poll-tick schedule row, and both runs reused them.
- **Between the runs,** the run-1 channel was soft-deleted directly in the disposable DB. The run-2 fake starts with an empty mailbox, so the old delta cursor would not have matched it. Run 2 then connected a new channel through the same OAuth flow.
- **The scheduler fired B's 10 s poll-tick row about every 60 s.** That is the scheduler's cadence, not something this PR changes. It is why run 2 used a 5-minute outage to cover 4 ticks.
- **The scheduler logs a generic warning** that the local scheduler strategy has no cross-process lock. Only one scheduler process ran.

## What this run does not show

- Token refresh during or right after an outage. The fake's tokens last 1 h, so no refresh was due. The refresh path reads the same credentials through the same resolver, but it was not exercised.
- Outbound send through Graph during an outage. This case covers inbound polling only.
- Real Microsoft or Entra behaviour. Everything Microsoft-side is the local fake described above.
