# Phase 3 QA: token refresh and outbound send during a Vault outage (PR #11817)

**Code tested:** `4344ca651a` (head of #11817, checked with `gh pr view` during the run). No source file was changed.

**Verdict: changes.** The token refresh cases (A, A2) pass. Outbound send during the outage (B) fails closed for both channels: nothing is sent with missing credentials, no channel changes status, and a cold server answers a clear 503. But when the server still has the tenant key cached, the API accepts the send (202). The cold outbound worker then drops the job after about 13 seconds of retries, and the message stays `pending` forever. It is never delivered after Vault returns.

| Case | Result | Evidence (`refresh-send/logs/`, `refresh-send/shots/`) |
|---|---|---|
| A. MS365 token expires during the outage, cold worker | **PASS** | `caseA-cold.txt` |
| A (variant). Same, but the worker still has the tenant key cached | **PASS** | `caseA-warm.txt` |
| A2. Token expires right after unpause | **PASS** | `caseA-a2.txt` |
| B. IMAP/SMTP send, server cold (restarted during the outage) | **PASS**: 503, nothing stored or sent | `caseB-cold-server.txt` |
| B. MS365 send, server cold | **PASS**: 503, nothing stored or sent | `caseB-cold-server.txt` |
| B. IMAP/SMTP send, server warm (key cached), outbound worker cold | **FAIL**: accepted (202), then dropped; stuck `pending`, never delivered | `caseB-warm-server.txt`, `worker-outbound.log`, shot `outage-send-stuck-pending-imap.png` |
| B. MS365 send, server warm, outbound worker cold | **FAIL**: the same | `caseB-warm-server.txt` |

## Environment

The previous stack (`qa1720-*`) and its private secrets were gone, so this run used a new, separate stack with the same shape:

- **Code and app:**
  - My own worktree at `4344ca651a`. It ran `yarn install`, `build:packages`, `generate`, `build:packages` again, then `next build` with `NODE_ENV=production` (`BUILD_ID` 16:52 CET).
  - `mercato server start` on **port 5095**. Port 5001 was not used.
- **Containers:**
  - Postgres `qa4be3-pg` (pgvector pg17) on 55491.
  - Vault 2.2.2 dev `qa4be3-vault` on 58261, with the `om-app`/`om-readonly` policies, an app token, and the audit device.
  - GreenMail `qa4be3-mail`: SMTP on 53051, IMAP on 53171, auth disabled.
- **Tenants:** A was created by `mercato init` and B by `auth setup`. Both ran with Vault only, so both have Vault keys.
- **Profile:** every process ran with **Vault+fallback**, `OM_ENCRYPTION_UNAVAILABLE_POLICY=reject`, `VAULT_RECOVERY_COOLDOWN_MS=5000` and `OM_HUB_OAUTH_STATE_KEY` set.
- **Outage:** `docker pause qa4be3-vault`. Recovery: `docker unpause`.
- **Fake Microsoft** (`scripts/fake-ms.mjs` + `ms-preload.cjs`, the outlook run's harness, extended):
  - Tokens use a configurable `expires_in`, set through `/__ctl/expires`.
  - **Expiry is enforced:** an expired access token gets 401 "Lifetime validation failed".
  - **Send endpoints:** `POST /me/messages` (draft from base64 MIME), `POST /me/messages/{id}/send`, `GET/DELETE /me/messages/{id}`.
  - **Every** server and worker process loaded the preload. This was checked per pid with `ps eww` and is listed in each transcript.
  - No real Microsoft endpoint was called.
- **Workers:** 5 separate processes: `scheduler`, `communication-channels-poll-tick`, `communication-channels-poll`, `events` (for the `outbound-bridge` persistent subscriber) and `communication-channels-outbound`. No manual poll was used.
- **Channels:** tenant B got two per-user channels:
  - MS365 `7e0b1cae`, connected through the real OAuth initiate/callback (PKCE S256, state cookie).
  - IMAP/SMTP `6f185317`, connected with `POST /api/communication_channels/channels/connect/credentials` (GreenMail).
  - Both credential rows are user-scoped and sealed with **B's Vault key**, outer and inner blob.
- **Secrets:** kept in a private 0700 directory and never printed. Every log was redacted, and a scan of `refresh-send/` found 0 secret values and 0 fake-token strings.

**Baseline with Vault up** (`baseline.txt`): both channels ingested a test mail, and a `send-as-user` through each channel was delivered: GreenMail inbox `alice.sender@qa.local`, and the fake Microsoft draft + `/send`.

**How the key state was read:** `dec.mjs` reports which key opens the stored credentials (`vault` = B's Vault KV key, `derived` = the env fallback key). It also gives a 10-character SHA-256 fingerprint of each token, so a token change is visible without printing the token.

## Case A: the token expires during the outage (cold worker): PASS

**Setup:** the fake was set to issue 90 s tokens, and the channel was reconnected through the real OAuth flow. The stored token expired at **16:00:17**.

**Outage:** Vault was paused at 16:01:50, then the tick and poll workers were restarted while Vault was paused, so B's key was not cached in them. One mail was added to the fake mailbox. The outage ran 16:01:50–16:05:34.

| Moment | MS365 channel | Credentials row | Microsoft calls |
|---|---|---|---|
| Before | `connected`, `last_error=null`, cursor `qa-1` | md5 `74d59eb0d2`, opens with vault/vault, `expiresAt` 16:00:17 | — |
| During (15 checks) | `connected`; from 16:03:16, `last_error=credentials_unavailable`; cursor and `last_polled_at` unchanged | **unchanged** (same md5 and `updated_at` the whole time) | **0** |
| After unpause | 16:06:01: `connected`, `last_error=null`, cursor `qa-2`, outage mail ingested | new md5 `4c3b8047ce`, **vault/vault**, `expiresAt` 16:07:31, new token fingerprints | 16:06:01.559 `grant_type=refresh_token`, then 16:06:01.569 delta `auth=ok`, then `$value auth=ok` |

**Poll worker during the outage:**

- It logged `channel credentials unavailable; skipping poll | reason=no-dek` 3× for MS365 and 4× for IMAP, plus `Vault read error | VaultRequestTimeoutError`.
- No refresh was attempted, so no refresh write happened.
- There were 0 dead letters and 0 `requires_reauth` notifications.

## Case A (variant): the worker still has the key cached: PASS

The poll worker had B's Vault key cached from a poll just before the outage. The driver caches it for 15 min (`DEFAULT_VAULT_DEK_TTL_MS`). The outage ran 16:08:06–16:10:39.

- **Refreshes:** the worker refreshed the 90 s token **during** the outage, at 16:09:08 and 16:10:08. It polled with the new token and ingested the outage mail at 16:09:08.
- **Channel state:** `connected`, `last_error=null` throughout.
- **Stored credentials:** the row written during the outage opens with **vault/vault** (checked after unpause). The cached key is the Vault key, so no derived-key write happened.

## Case A2: the token expires right after unpause: PASS

**Setup:** the token lifetime was 150 s. The channel was reconnected at 16:10:47, so its token expires at **16:13:17**.

**Outage:** Vault was paused at once and the tick and poll workers were restarted cold. During the outage there was one MS365 skip (`no-dek`, `credentials_unavailable` from 16:11:13), the credentials row did not change, and no poll called Microsoft. The two Microsoft calls in the window are the reconnect's own token exchange and `/me`, at 16:10:47.198, just before the pause.

**After unpause** (Vault returned at 16:11:58):

1. **16:12:11, first poll:** the token still had 66 s left, outside the 60 s refresh window. The poll used it (delta `auth=ok`) and ingested the outage mail.
2. **16:13:11, next poll:** with 6 s left, it refreshed (`grant_type=refresh_token`), then ran delta `auth=ok`.
3. **Stored result:** the new tokens are stored sealed with **vault/vault**, `expiresAt` 16:15:41, with new fingerprints.

There was no derived-key write and no error status.

## Case B: outbound send during the outage

B's send path:

1. `POST /api/communication_channels/send-as-user` stores the message.
2. `messages.message.sent` goes to the `events` worker (`outbound-bridge`).
3. That enqueues a job on `communication-channels-outbound`.
4. The `deliver_outbound_message` command calls the adapter.

The test-send diagnostic route (`POST /api/communication_channels/channels/{id}/test-send`) was also tried with the server cold.

### Server cold (restarted while Vault was paused): PASS

The outage ran 16:18:24–16:20:17.

- **`send-as-user` IMAP:** **HTTP 503 `{"error":"api.errors.serviceUnavailable"}`** (1.07 s). No message row was created.
- **`send-as-user` MS365:** **HTTP 503**, the same.
- **Outcome during the outage:**
  - GreenMail still had only the earlier mails.
  - No Graph send call was made. The 2 Graph calls in the window are delta polls by the poll worker, which still had the key cached from case A2.
  - Both credentials rows were unchanged, and both channels stayed `connected`.
- **After unpause:** new sends at 16:22:17 were delivered. GreenMail got `imap-send-after-cold-server-…`, and the fake logged `SENT … ms-send-after-cold-server-…`.

### Server warm (key cached), outbound worker cold: FAIL

This is the normal production shape: the web process has served the tenant recently, while a worker was restarted or the key is cold in it. The `events` and `outbound` workers were restarted after Vault was paused. The outage ran 16:13:31–16:15:14.

1. **The send is accepted.** At 16:13:42 `send-as-user` answered **HTTP 202** with `"enqueuedForDelivery": true` for both channels (messages `ede30087` IMAP and `a480b8ee` MS365). Their `message_channel_links` rows are `pending`.
2. **The outbound worker fails closed.** Every attempt fails before the command runs. The command bus's `runWithPinnedWriteDek`, through `requireStrictWriteDek`, throws `EncryptionUnavailableError: api.errors.serviceUnavailable` ("Vault could not be reached for the key read"). The adapter is never called:
   - 0 Graph draft or send calls.
   - No GreenMail delivery.
   - Credentials rows unchanged.
   - Both channels stay `connected` with `last_error=null`.
3. **The job is dropped within 13 seconds.** The worker's own re-enqueue runs attempts 1–3 (backoff about 1 s and 2 s), and the queue then retries the last attempt. All of it ran 16:13:43–16:13:56. Then:
   `Job exhausted all attempts; dropping it (no dead-letter store)` ×2 (`worker-outbound.log`).
4. **Nothing recovers it.** For 2 min after unpause and at the end of the run, both links are still **`pending`**, never sent. No retry, sweep or failure status appears. The message detail page shows "Status pending" (`shots/outage-send-stuck-pending-imap.png`). The user was told the mail was enqueued, and it is silently lost.
5. **New sends work.** New sends after unpause (16:17:15) were delivered on both channels.

**Is this new in #11817?** No. The command-bus write-key pin (`writeKeyPin.ts`, `runWithPinnedWriteDek`) is already on `main` from the earlier Phase 3 parts. The outbound retry budget (`OUTBOUND_DELIVERY_MAX_ATTEMPTS = 3`, `computeBackoffMs` 1 s/2 s) is older still. But it is squarely the Phase 3 outage policy's behaviour. Any Vault outage longer than about 10 s turns an accepted send into a silently lost one.

**Fix direction** (for the authors, not done here):

- Option 1: treat `EncryptionUnavailableError` (`no-dek`) in the outbound worker as a long-backoff transient. Keep re-enqueueing with a delay of minutes rather than seconds, without counting the attempts against the 3-attempt budget.
- Option 2: mark the link `failed` with `transient=true` and add a sweep that re-sends it.

Either way the link must not stay `pending` with no job behind it.

### Test-send route during the outage (side observations, not part of the verdict)

| Channel | Vault up (control, `caseB-testsend-control.txt`) | Vault paused, server cold |
|---|---|---|
| IMAP | 502 "Email outbound conversion requires at least one recipient (channelMetadata.to)" | the same 502 |
| MS365 | 200 `sent` | 502 "Invalid Microsoft 365 credentials: Access token required" |

- **MS365 test-send during the outage:** nothing was sent and nothing changed status. But the route swallows the key error (`resolveChannelCredentials(...).catch(() => null) ?? {}`), calls the adapter with empty credentials, and reports a misleading "invalid credentials" 502 instead of a 503.
- **The same swallow exists in `commands/deliver-outbound-message.ts`** (the `try { resolveChannelCredentials } catch { credentials = {} }` block). In these runs it was never reached, because the command-bus pin fails first. That path was **not** exercised live.
- **IMAP test-send fails even with Vault up.** The route does not pass `to` into `convertOutbound`. This is a separate bug, unrelated to KMS.

## Harness notes (not product results)

- **Reconnect resets the poll interval.** An OAuth reconnect sets the channel's `poll_interval_seconds` back to the 300 s default. In case A (cold), the "refresh while Vault is up" pre-step therefore saw no poll before the outage. This does not change the result: the token expired before the outage and the first refresh came after unpause. Later runs reset the interval to 10 s after reconnecting.
- **The scheduler fires B's 10 s poll-tick row about every 60 s**, the same as in the outlook run.
- **Pre-existing warnings, also seen at baseline with Vault up:** `thread token unavailable` (no `OM_THREAD_TOKEN_SECRET`/`KMS_MASTER_KEY` in this env) and `failed to append outbound message to Sent folder` (GreenMail has no Sent folder). They are unrelated to the outage.

## What this run does not show

- The outbound worker's credentials-swallow path with a warm worker during an outage. The write-key pin runs first. A worker that has the key cached would simply send.
- A Vault outage longer than the 15 min cached-key lifetime for a warm worker.
- Real Microsoft or Entra behaviour, and a real SMTP provider. Everything was local fakes and GreenMail.
- Gmail outbound (not in scope).
