# Microsoft 365 email channel via Microsoft Graph — `@open-mercato/channel-ms365`

- **Status**: Phase 1 implemented on branch `feat/channel-ms365` (2026-09-04); pending PR review, manual QA against a real Entra tenant, and phase 2 (push)
- **Date**: 2026-09-04
- **Scope**: OSS
- **Hub**: `communication_channels` (SPEC-045d)
- **Related specs**:
  - `.ai/specs/implemented/2026-05-27-crm-email-integration.md` (email channel foundation: per-user
    channels, OAuth routes, credential storage, polling worker)
  - `.ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md`
    (cursor semantics, threading, push architecture — Gmail)
  - `.ai/specs/implemented/SPEC-045a-foundation.md` § 8 (integrations OAuth requirement)
- **Reference implementation**: `packages/channel-gmail` (OAuth + REST provider),
  `packages/channel-imap` (MIME pipeline reuse)

---

## TLDR

**Key points**

- Add a **Microsoft 365 email channel provider** package `@open-mercato/channel-ms365`
  (module id `channel_ms365`, provider key `ms365`) under the existing `communication_channels`
  hub. It implements the existing `ChannelAdapter` contract; **no new framework primitives and no
  `packages/core` changes in phase 1**.
- **Transport is Microsoft Graph**, not IMAP/SMTP. Auth is the standard Entra ID OAuth 2.0
  authorization-code flow (v2.0 endpoints, PKCE S256, confidential client) through the hub's existing
  `/oauth/[provider]/initiate` + `/oauth/[provider]/callback` routes, exactly like Gmail.
- **Inbound** uses the Graph **delta query** on the Inbox folder as the incremental cursor (the
  Microsoft counterpart of Gmail `historyId`), polled by the hub's existing `poll-channel` worker
  (5-minute default). Messages are fetched as **raw MIME** (`/messages/{id}/$value`) and normalized
  through the shared `email-mime` helpers already used by Gmail and IMAP, so threading, attachments,
  and contact resolution behave identically across email providers.
- **Outbound** builds RFC 2822 bytes with the shared `assembleRfc2822` helper, creates a Graph draft
  from MIME (`POST /me/messages`) and sends it (`POST /me/messages/{id}/send`). Graph saves the copy
  to Sent Items itself — no Sent-folder append.
- **Phase 1 = polling only.** Graph change notifications (push) are phase 2 and are scoped in
  § Phase plan, including the small core generalisation they need.

**Concerns**

- Microsoft **rotates refresh tokens on every refresh**. The adapter MUST persist the new refresh
  token from each refresh response; the hub's in-process single-flight in `credential-refresh.ts`
  covers the concurrent-refresh race for the single-process case (same as Gmail).
- Delta tokens **expire** (Graph returns `410 Gone` / `syncStateNotFound`). The adapter re-bootstraps
  from a persisted `receivedDateTime` watermark so no mail is lost — see § Inbound sync model.
- The tenant admin may have **disabled the mailbox for REST/Graph access** or restricted user
  consent. Both surface as actionable, permanent errors (never as silent retries).
- `SocialButton` has no `microsoft` brand today. Phase 1 uses the plain DS `Button` (as IMAP does) to
  avoid touching design-system governance files; a `microsoft` brand is an optional follow-up.

---

## Overview

Open Mercato's Communications Hub connects per-user mailboxes so CRM users can send and receive
email from inside the platform. Two email providers exist today:

| Provider | Package | Auth | Inbound | Outbound |
|---|---|---|---|---|
| Gmail | `channel-gmail` | OAuth 2.0 (Google) | History API polling (+ optional Pub/Sub push) | `users.messages.send` |
| IMAP + SMTP | `channel-imap` | username/password (app password) | IMAP UID polling | SMTP + IMAP APPEND |

Microsoft 365 / Outlook mailboxes are the most common corporate mailbox after Gmail, and the user
guide currently says: *"There is no dedicated Microsoft 365 / Outlook connector; connect those
mailboxes through IMAP + SMTP using an app password."* That advice no longer works in practice:
Microsoft retired Basic authentication for IMAP/SMTP in Exchange Online, "app passwords" only exist
for personal accounts with legacy settings, and Security Defaults disable authenticated SMTP
tenant-wide. Corporate Microsoft 365 users therefore **cannot connect a mailbox today**.

This spec adds a first-class Microsoft 365 provider built on Microsoft Graph, mirroring the Gmail
provider's shape so the hub, the UI, the docs, and the operational model stay symmetrical.

---

## Problem statement

1. **No working path for Microsoft 365 mailboxes.** IMAP/SMTP with passwords is blocked by
   Microsoft; the hub has no OAuth-capable Microsoft provider.
2. **IMAP + XOAUTH2 was evaluated and rejected** (see § Design decisions). It would still depend on
   the IMAP protocol and on "Authenticated SMTP" being enabled per mailbox — both are routinely
   disabled by tenant security baselines and are outside our control.
3. **Parity with Gmail.** Users and operators expect the same experience: an admin registers an
   OAuth app once in Integrations, each user clicks *Connect*, consents, and the mailbox syncs
   without further configuration.

---

## Proposed solution

Ship `@open-mercato/channel-ms365` as a provider package that:

1. Registers a `ChannelAdapter` with `providerKey: 'ms365'`, `channelType: 'email'`,
   `channelScope: 'user'` (per-user mailbox, same as Gmail/IMAP).
2. Implements `buildOAuthAuthorizeUrl` / `exchangeOAuthCode` / `refreshCredentials` against Entra
   ID v2.0 endpoints, packing the PKCE verifier into the hub's signed state cookie via
   `BuildOAuthAuthorizeUrlResult.extra`.
3. Implements `fetchHistory` (delta polling), `importHistory` (operator back-fill), `sendMessage`,
   `convertOutbound`, `normalizeInbound`, `deleteMessage`, `resolveContact`, `getStatus`,
   `verifyWebhook` (returns `eventType: 'other'` — no webhook in phase 1).
4. Declares an `IntegrationDefinition` (`channel_ms365`) whose tenant-level credential fields are
   the OAuth client app config (Client ID, Client Secret, Directory/tenant ID, optional scopes) and
   whose health check validates that config (`makeClientConfigHealthCheck`).
5. Injects a *Connect Microsoft 365* button into the existing
   `profile:communication-channels:connect` widget spot using the shared `useConnectChannel` hook.
6. Ships unit tests (jest, stubbed Graph + OAuth clients), integration tests (Playwright, route
   wiring + tenant config + UI), a user-guide page, and this spec.

### Design decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | **Graph over IMAP/SMTP + XOAUTH2** | Graph needs only standard delegated permissions (`Mail.ReadWrite`, `Mail.Send`). IMAP requires the IMAP protocol *and* Authenticated SMTP to be enabled per mailbox, which Security Defaults and most conditional-access baselines turn off. Graph delta is one request per tick versus a full TLS+LOGIN+SELECT+SEARCH+FETCH cycle on Microsoft's slow IMAP front-ends. Graph is also the path to push (phase 2), shared mailboxes, and calendar/contacts reuse of the same token. The maintainer's own reliability spec records the same conclusion for Gmail ("native APIs are dramatically more reliable than IMAP-XOAUTH2"). |
| D2 | **Separate package, not an `authMethod` switch in `channel-imap`** | One `integration_id` would otherwise carry two credential schemas (tenant OAuth client config vs per-user IMAP passwords) and the IMAP health check parses the tenant row as passwords. A separate provider mirrors the Gmail/IMAP split already in the repo. |
| D3 | **Raw MIME in both directions** | `GET /messages/{id}/$value` and draft-from-MIME let the provider reuse `normalizeMimeInbound`, `assembleRfc2822`, `mailparser`, header sanitisation, and the contact-resolution path shared with Gmail and IMAP. No Graph-JSON-to-hub mapping layer to maintain. |
| D4 | **Draft-from-MIME + `/send` instead of `/me/sendMail`** | `sendMail` returns `202` with no body, so the `internetMessageId` Exchange actually stamps is unknown and may differ from the one we generate. Creating the draft first returns the authoritative `internetMessageId` and `conversationId`, which become `externalMessageId` / `conversationId` on the send result. One extra request per send is acceptable for a CRM send volume. |
| D5 | **Immutable IDs** | Every Graph call sends `Prefer: IdType="ImmutableId"`. Default Graph message ids change when a message moves folders, which would break `deleteMessage` and metadata lookups. |
| D6 | **`receivedDateTime` watermark next to the delta link** | The watermark is seeded at connect (2 minutes before it) and is the floor for a bootstrap or a re-sync after `410`, so mail received before a late first poll or mail received while a delta token was dead is not lost. It is not an ingest filter: incremental pages have no client-side cutoff, because mail moved into the Inbox keeps its original `receivedDateTime` and would be lost for good. Two different dates are in play: the Graph baseline filter (`receivedDateTime ge {floor}`), fixed when the delta starts and applied by Graph to every page, and the watermark, the latest `receivedDateTime` seen, which is only used when the next delta starts. Delta also reports flag updates on existing mail, so each costs one `$value` fetch before the hub dedups it. |
| D7 | **Confidential client with client secret, plus PKCE** | Matches the Gmail pattern (secret stored encrypted at tenant scope). PKCE is cheap, supported by Entra, and hardens the code exchange. Certificates are out of scope. |
| D8 | **`tenantId` field defaults to `organizations`** | Personal Microsoft accounts (Outlook.com, Hotmail) are **not** accepted by default: `organizations` restricts consent to work/school accounts in any Entra directory. Admins pin a directory (tenant) GUID to allow only their own directory, or set `common` to also accept personal accounts (Outlook.com uses the same Graph mail API, so the adapter works unchanged). The value is only used to build the authority URL. |
| D9 | **Phase 1 polling only** | Push (Graph change notifications) requires a provider-owned webhook route with the validation-token handshake, subscription renewal (≤ 3 days lifetime), and generalising three `provider === 'gmail'` hardcodes in the hub. Kept in phase 2 to keep phase 1 core-change-free. |
| D10 | **No DS changes** | Connect button uses `Button variant="outline"` like IMAP. Adding a `microsoft` `SocialButton` brand touches design-system governance files and is deferred. |

---

## Architecture

### Package layout (`packages/channel-ms365/`)

Same scaffold as `channel-gmail` (`build.mjs`, `watch.mjs`, `jest.config.cjs`, `tsconfig.json`,
`package.json` with the `./*` export map, `AGENTS.md`).

| File (`src/modules/channel_ms365/`) | Purpose |
|---|---|
| `index.ts` | Module `metadata` (`id: 'channel_ms365'`) |
| `integration.ts` | `IntegrationDefinition` — `providerKey: 'ms365'`, tenant credential fields, `healthCheck.service: 'channelMs365HealthCheck'`, detail widget spot |
| `di.ts` | `register(container)` — registers the adapter (idempotent) and `channelMs365HealthCheck` under the exact `healthCheck.service` name |
| `setup.ts` | Registers the adapter at import time; `defaultRoleFeatures` (`channel_ms365.view`, `channel_ms365.configure` for `superadmin`/`admin`) |
| `acl.ts` | `channel_ms365.view`, `channel_ms365.configure` |
| `lib/credentials.ts` | Zod schemas: tenant OAuth client config, per-user tokens, channel sync state, default scopes |
| `lib/oauth.ts` | `MicrosoftOAuthClient` — authorize URL (PKCE), code exchange, refresh, `/me` profile; swappable via `setMicrosoftOAuthClient` |
| `lib/graph-client.ts` | `GraphMailClient` — delta, list, get MIME, create draft from MIME, send draft, move to Deleted Items; `GraphApiError` with `status`, `code`, `retryAfterMs`; swappable via `setGraphMailClient` |
| `lib/adapter.ts` | `Ms365ChannelAdapter` — implements `ChannelAdapter` |
| `lib/convert-outbound.ts` | Hub payload → RFC 2822 bytes via shared `assembleRfc2822` (Gmail-equivalent) |
| `lib/normalize-inbound.ts` | Raw MIME + Graph metadata → `NormalizedInboundMessage` via shared `normalizeMimeInbound` |
| `lib/capabilities.ts` | `baseEmailCapabilities` + `deleteMessage: true` |
| `lib/health.ts` | `channelMs365HealthCheck = makeClientConfigHealthCheck(...)` |
| `lib/errors.ts` | Graph error → hub classification (`requires_reauth` sentinel, `transient`, `status`) |
| `widgets/injection-table.ts` | Spot `profile:communication-channels:connect`, priority `110` |
| `widgets/injection/connect/widget.ts` / `widget.client.tsx` | *Connect Microsoft 365* button → `useConnectChannel({ providerKey: 'ms365' })`; disabled with the hub's `OAuthProviderSetupHint` until `useOAuthProviderStatus('ms365')` reports the workspace set up (same flow as Gmail) |
| `lib/__tests__/*.test.ts` | Jest unit tests (stubbed clients) |
| `__integration__/TC-CHANNEL-MS365-*.spec.ts` | Playwright integration tests |

Registration touch-points (every place the existing channel packages are listed — verified by
`grep -rn channel-gmail` outside the package itself):

| Touch-point | Change |
|---|---|
| `apps/mercato/package.json` | dependency `"@open-mercato/channel-ms365": "workspace:*"` |
| `apps/mercato/src/modules.ts` | `{ id: 'channel_ms365', from: '@open-mercato/channel-ms365' }` next to `channel_gmail` |
| `packages/create-app/template/src/modules.ts` | same entry so standalone apps scaffold with the provider |
| `Dockerfile` (3× `COPY packages/<pkg>/package.json`) | add `channel-ms365` lines beside `channel-gmail` |
| `.github/workflows/package-previews.yml` | add `./packages/channel-ms365` to the preview package list |
| `eslint.ds.config.mjs` | strict `error`-severity `om-ds/*` override block for the new package (new modules start with zero DS debt) |
| `apps/docs/sidebars.ts` | new user-guide page entry |
| `packages/core/src/modules/communication_channels/i18n/*.json` | `communication_channels.profile.connect.ms365` label (en, pl, de, es, ko) |

`CHANGELOG.md` is release-managed (CONTRIBUTING → Releasing, Stage 0) and is not edited by the
feature PR. Publishing needs nothing extra: `scripts/publish-packages.sh` discovers every
non-private workspace under `packages/`. After wiring, run `yarn generate`.

### OAuth flow (Entra ID v2.0)

Reuses the hub routes unchanged:

```
POST /api/communication_channels/oauth/ms365/initiate   → adapter.buildOAuthAuthorizeUrl
GET  /api/communication_channels/oauth/ms365/callback   → adapter.exchangeOAuthCode → channel row
```

| Step | Detail |
|---|---|
| Authority | `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0` where `tenantId` comes from the tenant client config (default `organizations`; see D8). |
| Authorize URL | `/authorize?client_id&redirect_uri&response_type=code&response_mode=query&scope&state&code_challenge&code_challenge_method=S256&prompt=select_account[&login_hint]`. `state` is the hub-minted value verbatim. |
| PKCE | Adapter generates a 43–128 char verifier, returns `{ extra: { codeVerifier, scopes } }`; the hub encrypts it into the state cookie and hands it back as `stateExtra` on the callback. |
| Scopes (default) | `offline_access openid profile email https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send`. Admin may override via the optional `scopes` field; `offline_access` is always re-added (no refresh token without it). |
| Code exchange | `POST /token` form: `grant_type=authorization_code, code, redirect_uri, client_id, client_secret, code_verifier, scope`. Uses shared `requestOAuthToken` (timeout, error mapping). |
| Identity | `GET https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName`. `externalIdentifier = (mail ?? userPrincipalName).toLowerCase()`. Fallback when `/me` fails: `preferred_username` from the `id_token` payload (decoded, not verified — it only seeds a display value; the hub already binds the session). |
| Refresh | `POST /token` form: `grant_type=refresh_token, refresh_token, client_id, client_secret, scope`. Microsoft returns a **new** `refresh_token` on every call; the adapter persists it (fallback to the previous one only if absent). `expiresAt` computed via shared `tokenResponseToExpiresAt`. Missing refresh token or `invalid_grant` ⇒ throw `requires_reauth`. |
| Client config resolution | Tenant row `integration_credentials(integration_id='channel_ms365', user_id=NULL)` resolved by the hub (`resolveOAuthClientCredentials`) for initiate, callback, and `RefreshCredentialsInput.oauthClient`. The adapter reads only the trusted `oauthClient` slot; a missing or invalid `oauthClient` fails the refresh (no per-user `credentials._client` fallback, so a user-scoped row can never supply its own client secret). |

### Inbound sync model (delta polling)

Executed by the hub's `poll-channel` worker through `adapter.fetchHistory` with the persisted
`channelState`; the adapter returns `nextCursor` = base64 JSON of the new state (shared
`encodeCursor`/`decodeCursor`).

All Graph requests carry `Authorization: Bearer`, `Prefer: IdType="ImmutableId"`, and on delta
`Prefer: odata.maxpagesize=<limit>`.

```
                       channelState
  ┌──────────────────────────────────────────────────────────────────────┐
  │ no link            → BOOTSTRAP                                        │
  │ nextLink           → CONTINUE (mid-drain page)                        │
  │ deltaLink          → INCREMENTAL                                      │
  └──────────────────────────────────────────────────────────────────────┘

CONNECT (exchangeOAuthCode)
  initialChannelState := { receivedWatermark: now - 2 min }   // BOOTSTRAP_OVERLAP_MS
  the hub stores it only when the channel has no channelState

BOOTSTRAP (no deltaLink and no nextLink)
  floor := receivedWatermark ?? now - 2 min
  GET /me/mailFolders/inbox/messages/delta
      ?$select=id,internetMessageId,receivedDateTime,isDraft,conversationId
  state := { deltaFloor: floor, receivedWatermark: floor }
  the first page is ingested like any other page (INCREMENTAL / CONTINUE below);
  further initial pages resume through nextLink on the following ticks

  Why the 2-minute overlap: a mail received a second before the delta token is
  minted is neither in a `receivedDateTime ge now` initial page nor in any later
  change page (it never changes again). Filtering from `now - 2 min` and
  ingesting those pages closes the race; the price is importing at most two
  minutes of already-present mail on connect (the hub dedups by message id).
  The floor is fixed at connect, so a first poll that runs late or fails and
  retries still picks up everything received since the connect.
  The delta query omits $filter to avoid Graph’s 5,000-message cap. The adapter
  applies the fixed floor before downloading MIME on every page. Bootstrap and
  token recovery can traverse the full Inbox metadata over multiple polls.
  Beyond that window there is deliberately no back-fill on connect (Gmail
  parity); operators use Import history.

INCREMENTAL / CONTINUE
  GET {deltaLink | nextLink}
  for each item:
     skip if "@removed" | isDraft
     skip when receivedDateTime is known and predates deltaFloor
     (legacy links already carry their original filter in the Graph token)
     GET /me/messages/{id}/$value  → raw MIME
     normalize → NormalizedInboundMessage (channelMetadata: graphMessageId, conversationId)
  on page success:
     if @odata.nextLink  → state := { ...state, nextLink, deltaLink,
                                      pendingWatermark: max(pending, seen) }   ; hasMore: true
     if @odata.deltaLink → state := { deltaLink, deltaFloor, nextLink: undefined,
                                      receivedWatermark: max(prev, pending, seen) }
  on transient $value failure (hardFailed):
     state pinned (same link re-read on the next scheduled poll), hasMore: false
```

Invariants (carried over from the Gmail L3 rule in the reliability spec):

- The stored link only advances **after every message of the page was normalized**. A transient
  failure mid-page keeps the current cursor and returns the already normalized messages.
  The next poll re-fetches the same page. Hub-level dedup on `(channel_id, external_message_id)` makes the replay idempotent.
- A `$value` fetch that returns `404` (message deleted between delta and fetch) is skipped, not
  fatal.
- `410 Gone` (`syncStateNotFound`, `resyncRequired`, `syncStateInvalid`) ⇒ re-bootstrap with
  a new unfiltered delta sequence with `deltaFloor = receivedWatermark` so
  mail received while the token was dead is still picked up. The watermark is never moved
  backwards.
- **Retry policy**: only `GET`/`DELETE` are retried (429/5xx/timeouts, bounded, `Retry-After`
  honoured). `POST`s (`createDraft`, `/send`, `/move`) are never re-issued because they are not
  idempotent; a lost `/send` response is resolved by reading the draft's state instead (see
  Outbound).
- `429` ⇒ throw `GraphApiError` with `transient: true` and `status: 429`; the hub's classifier
  retries with backoff. `Retry-After` is surfaced in the error for logging.
- `401` ⇒ throw with the `requires_reauth` sentinel; the hub flips the channel and emits
  `communication_channels.channel.requires_reauth` (existing behaviour).
- `403` with Graph codes `ErrorAccessDenied`, `MailboxNotEnabledForRESTAPI`,
  `ErrorInvalidUser` ⇒ permanent error with an operator-actionable message (mailbox not licensed /
  REST disabled / consent missing). Not retried.

Known limitation (documented in the user guide): a message *moved* into the Inbox whose
`receivedDateTime` predates the current delta's baseline filter (connect time, or the floor of the
last re-sync) is skipped before MIME download. `importHistory` covers it.
A message moved in that is older than the watermark but newer than the baseline filter is ingested.

### Historical import (`importHistory`)

Operator-triggered via the existing `/import-history` endpoint and `channel-import-history` worker.

```
GET /me/mailFolders/inbox/messages
    ?$select=id,internetMessageId,receivedDateTime,isDraft
    &$filter=receivedDateTime ge {now - sinceDays} and receivedDateTime le {until}[ and (from/emailAddress/address eq 'a' or ...)]
    &$orderby=receivedDateTime desc&$top={pageSize}&$count=true
    ConsistencyLevel: eventual
```

- `contactEmails` chunked into OR groups of at most 15 addresses per request (Graph filter length
  limits); pages are merged and capped by `maxMessages`.
- `sinceDays` is clamped to the hub-wide ceiling `OM_IMPORT_HISTORY_MAX_SINCE_DAYS`
  (`getImportHistoryMaxSinceDays()`, default 3650 days), not a fixed year.
- `until` is pinned to the time of the first page and kept in the cursor, so mail arriving while
  an import runs never shifts a re-listed page (incremental polling covers it). The look-back start
  (`since`) is pinned the same way, so every page and sender chunk covers one window.
- `cursor` = base64 JSON `{ nextLink, chunkIndex, fetched, since, until, doneKeys }`; `totalCandidates`
  from `@odata.count` on the first page when available. The cursor lives only in the hub worker's
  memory for the duration of the import.
- `doneKeys` holds a short digest (16 characters of SHA-256) of every stub already imported or
  skipped in this import, kept across pages and sender chunks. Digests rather than Graph ids keep
  the cursor near 1.3 MB at the hub's 50,000-message ceiling.
- A transient `$value` failure after some progress re-runs the same page. If a call makes no
  progress at all, the error is thrown, so the job fails with the real cause (an operator can re-run
  it; the hub dedups). Senders without mail are passed over within one call, so they do not count as
  the hub's empty pages. Progress is tracked by identity, not by
  position, so a message is never re-fetched or counted twice, whether a replay shifted or mail
  moved into the Inbox (which `until` cannot exclude, since it keeps its old `receivedDateTime`)
  pushed it onto a later page.
- Known limits: a message moved *out* of the Inbox during an import can make Graph's paging skip a
  neighbour, and re-running the import picks that up (the hub dedups). Ten consecutive
  all-duplicate pages trigger the hub's empty-page stop, which reports the import as truncated.
- Each candidate is fetched as MIME and normalized exactly like polling.

### Outbound (`sendMessage`)

```
convertOutbound → assembleRfc2822 (shared) → MIME bytes
POST /me/messages            Content-Type: text/plain   body = base64(MIME)
  → { id, internetMessageId, conversationId }
POST /me/messages/{id}/send  → 202
result: { externalMessageId: internetMessageId, conversationId, status: 'sent',
          metadata: { graphMessageId, graphConversationId } }
```

- `From` is the connected mailbox (`credentials.email`); Graph rejects a mismatch, which surfaces as
  a permanent `ErrorSendAsDenied` message.
- Reply threading: `In-Reply-To` / `References` from `channelMetadata` are written into the MIME as
  today for Gmail; Exchange also threads on them and assigns the `conversationId`.
- `401` ⇒ throws the `requires_reauth` sentinel (`transient: false`, `status: 401`), same
  hub outcome as Gmail.
- When `/send` throws for any other reason, the adapter first reads the draft's state
  (`GET /me/messages/{id}?$select=isDraft,sentDateTime`; immutable ids keep the id across the
  send). `isDraft: false` means the send went through and the response was lost ⇒ report `sent`
  (no duplicate from the hub's retry). Otherwise: a permanent failure deletes the still-existing
  draft (best-effort, no orphans in Drafts). A `429` on a draft that still reads as a draft is a
  definite rejection: the draft is deleted and the error rethrown so the hub retries. After a
  timeout, dropped connection or `5xx` the send may be in flight, because `/send` only queues the
  mail (`202`) and the draft can read as a draft until Exchange has processed it: the draft is left
  in place and the delivery fails without a retry, so a user may have to resend by hand, but the
  mail is never sent twice. Every other outcome — permanent, or a send that could not be
  verified — is **thrown** with an explicit `transient: false` and the Graph error code. It is never
  returned as `{ status: 'failed', error }`: the hub classifies such text by pattern, and a
  "timed out" or "Too Many Requests" message would be re-enqueued and could send the email twice.
- A connection failure before the response (`TypeError('fetch failed')` with `ECONNRESET` / DNS /
  socket codes) or while reading its body (`TypeError('terminated')`) is normalized to a transient
  `GraphApiError` (status `599`, code `om.networkError`), like a timeout: GETs retry, POSTs do not,
  and the `/send` outcome check still applies. An error response whose body is lost keeps its real
  status (a 401 stays reauth, a 403 stays permanent). A 2xx `/send` whose body is lost is a success.
  A 2xx with empty or malformed JSON is a transient `502`.
- A draft created on the server whose response was lost stays behind as an orphan, because its id
  was never learned. The hub's retry creates a new draft; nothing is sent twice.
- Known limit: the per-request timeout stops once headers arrive (`fetchWithTimeout`), so a body that
  stalls is ended by undici's own body timeout rather than ours. That timeout then counts as a
  transient failure, so a stall costs time (a few minutes per attempt) but no mail. A flat limit on
  the whole body is deliberately not added, because it could cut off a slow but healthy download of
  a large message.
- Attachments: `fileSharing: false` in phase 1 (same as Gmail/IMAP — the shared converter does not
  stitch attachment bytes yet). Re-enable together with the other providers.

### Delete (`deleteMessage`)

Mirrors Gmail's trash semantics: look up the Graph id
(`channelMetadata.graphMessageId` when present, else
`GET /me/messages?$filter=internetMessageId eq '{externalMessageId}'&$select=id`), then
`POST /me/messages/{id}/move { destinationId: 'deleteditems' }`. A `404` is swallowed (already gone).

### Contact resolution

`resolveContact` returns `{ email, displayName }` from the normalized sender — identical to Gmail.

### Health check

`makeClientConfigHealthCheck({ schema: ms365ClientCredentialsSchema, providerLabel: 'Microsoft 365',
healthyDetails: ({ tenantId }) => ({ tenantId }) })`. The hub passes the tenant-scoped client config,
so no network call; per-user token validity surfaces on the channel (`requires_reauth`).

### UI

- Connect button widget in spot `profile:communication-channels:connect`, feature
  `communication_channels.connect_user_channel`, priority `110`. Label key
  `communication_channels.profile.connect.ms365` (`Connect Microsoft 365`), plus the existing
  `connecting` / `notConfigured` / `oauthFailed` keys already used by `useConnectChannel`.
- Integrations page: `channel_ms365` appears in the Communication category with the tenant
  credential form generated from `integration.credentials.fields`.
- i18n keys are added to `packages/core/src/modules/communication_channels/i18n/*.json` (the same
  files that hold the Gmail and IMAP connect labels) for `en`, `pl`, `de`, `es`, `ko`.

### Adapter method map

| `ChannelAdapter` method | Implemented | Notes |
|---|---|---|
| `sendMessage` | ✅ | draft-from-MIME + send |
| `verifyWebhook` | ✅ (no-op) | returns `eventType: 'other'` — polling provider, no webhook in phase 1 |
| `getStatus` | ✅ | `{ status: 'sent' }` placeholder (Graph has no per-message delivery status), same as Gmail |
| `convertOutbound` | ✅ | shared `assembleRfc2822` |
| `normalizeInbound` | ✅ | shared `normalizeMimeInbound` |
| `fetchHistory` | ✅ | delta polling |
| `importHistory` | ✅ | date/sender-filtered list |
| `deleteMessage` | ✅ | move to Deleted Items |
| `resolveContact` | ✅ | email + display name |
| `buildOAuthAuthorizeUrl` / `exchangeOAuthCode` / `refreshCredentials` | ✅ | Entra v2.0 + PKCE |
| `validateCredentials` | ❌ | OAuth provider — callback proves validity (Gmail parity) |
| `registerPush` / `unregisterPush` / `applyPushNotification` | ❌ (phase 2) | Graph change notifications |
| `listSenders`, reactions, edit, `normalizeInboundReaction` | ❌ | not applicable to email |

---

## Data models

**No database schema changes.** Everything lives in existing JSONB columns.

### Tenant OAuth client config — `integration_credentials` (`integration_id = 'channel_ms365'`, `user_id IS NULL`)

```ts
export const ms365ClientCredentialsSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  /** Entra directory (tenant) id, `organizations`, `common`, or `consumers`. Default `organizations`. */
  tenantId: z.string().min(1).default('organizations'),
  /** Space/comma-separated scope override; blank = defaults. */
  scopes: z.string().optional(),
}).strict()
```

### Per-user tokens — `integration_credentials` (`integration_id = 'channel_ms365'`, `user_id = <user>`)

```ts
export const ms365UserCredentialsSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().optional(),      // absent ⇒ requires_reauth at first refresh
  expiresAt: z.string().datetime().optional(),
  scopes: z.array(z.string()).optional(),
  email: z.string().email().optional(),     // mail ?? userPrincipalName
  displayName: z.string().optional(),
  /** Entra tenant the user authenticated against (`tid` claim) — diagnostics only. */
  tenantId: z.string().optional(),
}).passthrough()
```

### Channel sync state — `communication_channels.channel_state`

```ts
export const ms365ChannelStateSchema = z.object({
  /** Opaque Graph delta link — terminal cursor, advanced only after a full page drain. */
  deltaLink: z.string().optional(),
  /** Opaque Graph next link — present only while a multi-page drain is in progress. */
  nextLink: z.string().optional(),
  /** Fixed lower timestamp bound for the current unfiltered delta sequence. */
  deltaFloor: z.string().datetime().optional(),
  /** ISO receivedDateTime; floor for the next bootstrap / re-sync after 410. */
  receivedWatermark: z.string().datetime().optional(),
  /** Highest receivedDateTime seen mid-drain; promoted to receivedWatermark at the deltaLink. */
  pendingWatermark: z.string().datetime().optional(),
  lastSyncedAt: z.string().datetime().optional(),
}).partial().passthrough()
```

`preservePushState` in the poll worker keeps unrelated keys, so phase 2 can add push fields
additively.

### Normalized message metadata

`channelMetadata` on ingested messages: `{ graphMessageId, graphConversationId, internetMessageId }`.
`externalMessageId` = MIME `Message-ID` (fallback `ms365:<graphMessageId>@<account>`);
`externalConversationId` = root of the `References` chain (shared helper) — Graph `conversationId`
is stored as metadata, not used as the hub conversation key, so cross-provider threading semantics
stay uniform.

---

## API & adapter contracts

### Reused hub routes (no change)

| Route | Use |
|---|---|
| `POST /api/communication_channels/oauth/ms365/initiate` | start consent (requires `communication_channels.connect_user_channel`) |
| `GET /api/communication_channels/oauth/ms365/callback` | exchange code, persist tokens, create channel |
| `GET /api/communication_channels/me/channels` | list the user's channels |
| `POST /api/communication_channels/channels/[id]/test-send` | outbound smoke |
| `POST /api/communication_channels/channels/[id]/import-history` | back-fill |
| `POST /api/communication_channels/channels/[id]/poll-now` | manual poll trigger |
| `DELETE /api/communication_channels/channels/[id]` | disconnect |
| `PUT /api/integrations/channel_ms365/credentials` (Integrations UI) | tenant OAuth client config |

### Microsoft endpoints used

| Endpoint | Purpose |
|---|---|
| `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize` | consent |
| `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token` | code exchange, refresh |
| `GET https://graph.microsoft.com/v1.0/me` | identity |
| `GET /v1.0/me/mailFolders/inbox/messages/delta` | incremental cursor |
| `GET /v1.0/me/mailFolders/inbox/messages` | historical import |
| `GET /v1.0/me/messages/{id}/$value` | raw MIME |
| `GET /v1.0/me/messages?$filter=internetMessageId eq …` | id lookup for delete |
| `POST /v1.0/me/messages` (MIME body) | create draft |
| `POST /v1.0/me/messages/{id}/send` | send draft |
| `POST /v1.0/me/messages/{id}/move` | delete (to Deleted Items) |
| `DELETE /v1.0/me/messages/{id}` | orphan draft cleanup |

### New provider-owned surface

| Surface | Value |
|---|---|
| Package | `@open-mercato/channel-ms365` |
| Module id | `channel_ms365` |
| Provider key | `ms365` |
| Integration id | `channel_ms365` |
| ACL features | `channel_ms365.view`, `channel_ms365.configure` |
| DI keys | `channelMs365Adapter`, `channelMs365HealthCheck` |
| Widget id / spot | `channel_ms365.injection.connect` @ `profile:communication-channels:connect` |
| i18n keys | `communication_channels.profile.connect.ms365` (+ reuse of existing connect keys) |
| Env vars (optional) | `OM_CHANNEL_MS365_GRAPH_BASE_URL` (default `https://graph.microsoft.com/v1.0`, for sovereign clouds), `OM_CHANNEL_MS365_LOGIN_BASE_URL` (default `https://login.microsoftonline.com`), `OM_CHANNEL_MS365_DELTA_PAGE_SIZE` (default `50`, max `200`), `OM_CHANNEL_MS365_MAX_MIME_BYTES` (default 50 MB; larger messages are skipped), `OM_CHANNEL_MS365_MAX_PAGE_BYTES` (default 100 MB; raw MIME bytes one sync call holds before returning `hasMore: true`) |

### Error contract (adapter → hub)

| Graph / OAuth condition | Adapter behaviour | Hub outcome |
|---|---|---|
| `401` on any call, `invalid_grant` on refresh, missing refresh token | throw / return `requires_reauth` sentinel | channel `requires_reauth`, event emitted |
| `429`, `5xx`, network timeout, dropped connection / DNS failure | throw `GraphApiError { transient: true, status }` (`599` when no HTTP response or its 2xx body was lost) | retry with backoff, cursor pinned |
| `403 ErrorAccessDenied` / `MailboxNotEnabledForRESTAPI` / `ErrorInvalidUser` | throw `{ transient: false, status: 403 }` with actionable message | permanent failure, operator-visible |
| `410 syncStateNotFound` / `resyncRequired` | internal re-bootstrap from watermark | none (self-healing) |
| `404` on `$value` | skip item | none |
| Send `ErrorSendAsDenied` / `ErrorMessageSizeExceeded`, or a send whose outcome cannot be verified | throw `{ transient: false, status }` with the Graph code | outbound failed, no retry |

---

## Microsoft 365 configuration (run & test)

### 1. Register the application in Entra ID

1. Entra admin center → **App registrations** → **New registration**.
2. Supported account types: *Accounts in any organizational directory and personal Microsoft
   accounts* (multi-tenant; matches `tenantId = common`), or single-tenant if you will pin
   `tenantId` to your directory id.
3. Redirect URI, platform **Web**:
   `https://<your-open-mercato-host>/api/communication_channels/oauth/ms365/callback`
   (must match byte-for-byte; `toAbsoluteUrl` derives it from the configured app URL, so set
   `NEXT_PUBLIC_APP_URL` / forwarded headers correctly behind a proxy).
4. **API permissions** → *Microsoft Graph* → **Delegated**: `Mail.ReadWrite`, `Mail.Send`,
   `User.Read`, `offline_access`, `openid`, `email`, `profile`. Grant admin consent if the tenant
   disallows user consent.
5. **Certificates & secrets** → new client secret; copy the *value* (not the id).
6. Note the *Application (client) ID* and *Directory (tenant) ID*.

### 2. Register the credentials in Open Mercato

Integrations → **Microsoft 365** → Client ID, Client Secret, Tenant ID (`common` or your directory
id), optional scopes → Save. The card should report *healthy* (client config valid).

### 3. Connect a mailbox

Profile → Communication channels → **Connect Microsoft 365** → Microsoft consent → redirected back
with the channel in *Connected* state. First poll runs within `pollIntervalSeconds` (default 300).

### 4. Run and test locally

```bash
yarn install
yarn generate
yarn dev            # app + workers (poll-channel picks up ms365 channels automatically)
```

- Send yourself a mail from another account → appears in Messages after the next poll.
- Reply from Open Mercato → arrives threaded; a copy appears in the mailbox's Sent Items.
- Channel page → *Import history* → older Inbox mail lands in Messages.
- Revoke the app in the Microsoft account's *Apps and services* → next poll flips the channel to
  *Requires re-auth*; *Reconnect* restores it.
- For a local callback URL use ngrok/Cloudflare tunnel and register that HTTPS redirect URI
  (Entra rejects plain `http://` except `http://localhost`).

---

## Integration test coverage

Tests ship in the implementing PR, are self-contained, and make **no live Microsoft calls**. Unit
tests stub the Graph and OAuth clients through `setGraphMailClient` / `setMicrosoftOAuthClient`.
Integration tests exercise hub wiring (the same depth the Gmail suite has, since a real consent
flow cannot run in CI).

### Playwright (`packages/channel-ms365/src/modules/channel_ms365/__integration__/`)

| ID | Path / behaviour | Asserts |
|---|---|---|
| TC-CHANNEL-MS365-001 | `POST /oauth/ms365/initiate` | provider is registered: never `404`/`5xx`; without tenant config returns `409` with `code: 'oauth_client_not_configured'` |
| TC-CHANNEL-MS365-002 | Tenant client config via Integrations API + health check | saving `clientId/clientSecret/tenantId` yields `healthy`; missing `clientId` yields `unhealthy` with `reason: 'invalid_oauth_client'`; cleanup deletes the row |
| TC-CHANNEL-MS365-003 | `GET /oauth/ms365/status` + `POST /oauth/ms365/initiate`, client ID only, then full config | Client ID only: status `configured: false`, initiate `409 oauth_client_not_configured`. Full config: status `configured: true`, initiate `200` with `authorizeUrl` on `login.microsoftonline.com/<tenantId>/oauth2/v2.0/authorize`, containing `state`, `code_challenge_method=S256`, all default scopes; state cookie set `HttpOnly` |
| TC-CHANNEL-MS365-004 | `GET /oauth/ms365/callback` with tampered/missing state | `302` back to the profile page with `oauth=error` and a state error code; no channel row created |
| TC-CHANNEL-MS365-005 | Profile → Communication channels (UI), status route stubbed | *Connect Microsoft 365* button rendered for both default roles carrying `connect_user_channel` (admin, employee): disabled with the setup hint while unconfigured (admin gets the *Open provider setup* link to `channel_ms365`, employee does not), enabled once configured |
| TC-CHANNEL-MS365-006 | Integrations detail API + list (UI) | `GET /api/integrations/channel_ms365` declares the four credential fields and `providerKey: ms365`; the Integrations page lists *Microsoft 365* |

### Jest (`lib/__tests__/`)

| File | Covers |
|---|---|
| `credentials.test.ts` | schemas, `tenantId` default + charset guard, scope parsing always re-adds `offline_access`, channel-state passthrough |
| `oauth.test.ts` | authority/base-URL resolution (sovereign-cloud overrides, https only), PKCE pair + RFC 7636 vector, authorize URL shape (PKCE, `select_account`, `login_hint`), exchange with `code_verifier`, refresh at the home tenant, `/me` profile, `id_token` claim decoding |
| `graph-client.test.ts` | headers (`ImmutableId`, page size), `$select`/`$filter`, same-origin link guard, `$value` bytes, draft-from-MIME + send, lookup escaping, move/delete, permanent vs transient classification, native transport failures before the response (`fetch failed` + socket/DNS cause) and while reading its body (`terminated`) mapped to a transient `599` (GET retried, POST not), real status kept for an error response whose body is lost, a 2xx with an unused body stays a success, empty or malformed 2xx JSON is a transient `502`, programming `TypeError`s rethrown, `429` retry with `Retry-After`, `410` resync mapping, list with `$count` |
| `adapter.test.ts` | wiring (providerKey, capabilities, exported/omitted methods); OAuth flow (extra carries verifier/scopes/tenant, exchange resolves mailbox + home tenant, claim fallback, missing verifier rejected); refresh (rotated token persisted, missing/revoked ⇒ `requires_reauth`, secret required); `fetchHistory` (bootstrap overlap ingests its first page, incremental pages ingest every non-removed non-draft item the delta reports (no client-side `receivedDateTime` cutoff), mid-drain `nextLink` + `pendingWatermark`, `410` re-sync ingests from watermark, `404` skip + transient pin, `401` sentinel, permanent `403` message); `importHistory` (filter shape incl. the pinned `until` bound, `nextLink` paging + count, sender chunking, `maxMessages`, identity-based resume when the re-listed page gained or lost messages, consumed messages displaced onto a later page with and without a replay, no-progress failure surfaced, empty sender chunks passed over in one call); `sendMessage` (MIME headers, authoritative `internetMessageId`, `401` sentinel, orphan-draft cleanup, missing mailbox; every failure path asserted through the hub's real `classifyOutboundError` / `isReauthError` — unverifiable sends never retried, a draft still reading as a draft after a timeout or `5xx` neither retried nor deleted, a `429` on an unsent draft retried, a native network failure and a lost draft-creation response body through the real Graph client retried, a lost body on a 2xx `/send` reported as sent); `deleteMessage`; `resolveContact`; `normalizeInbound` |
| `normalize-inbound.test.ts` / `convert-outbound.test.ts` | MIME ↔ hub mapping parity with the Gmail/IMAP providers |
| `health.test.ts` | healthy (tenant echoed, blank tenant defaults) / unhealthy |

Unit coverage at implementation time: 7 suites, 76 tests, all green (`yarn workspace @open-mercato/channel-ms365 test`).

---

## Risks & impact review

| Risk | Severity | Affected area | Mitigation | Residual |
|---|---|---|---|---|
| **Refresh-token rotation race** — two workers refresh the same channel; the second exchange invalidates the first's new token. | High | poll + outbound workers | Persist the rotated token on every refresh; hub single-flight per `channelId` (in-process). Document that multi-process deployments should keep `refreshWindowMs` default so refreshes are rare and short. | Multi-process race remains theoretically possible (same as Gmail); recovers via `requires_reauth` + reconnect. |
| **Delta token expiry / `410`** | Medium | inbound | Re-bootstrap from `receivedWatermark`; watermark never moves back. | Mail moved into Inbox with a `receivedDateTime` older than the re-sync floor is skipped (documented; `importHistory` covers). |
| **Tenant disables Graph mail access / blocks user consent** | Medium | connect | `403` mapped to an actionable message; docs list admin-consent step. | None beyond operator action. |
| **`preferred_username` ≠ primary SMTP** | Low | identity/dedup | Prefer `/me.mail`; UPN only as fallback. | Rare mismatch changes the dedup key vs an IMAP channel of the same mailbox. |
| **Message-ID rewritten by Exchange** | Medium | threading | Draft-from-MIME returns the authoritative `internetMessageId`, which is what we store. | None. |
| **Graph throttling (429)** on large tenants | Low | inbound/outbound | Transient classification + backoff; page size cap. Each non-removed delta item costs one `$value`, including flag updates on existing mail (the hub then dedups). | Bursty tenants may lag one tick; mass flag changes cost extra `$value` calls. |
| **Duplicate mailbox via IMAP and ms365** | Low | connect | Existing `MailboxAlreadyConnectedError` check (case-insensitive email) already blocks it. | None. |
| **Sovereign clouds (21Vianet, GCC High)** | Low | config | Base URLs overridable via env. | Untested in phase 1. |
| **Secret handling** | High | security | Client secret and tokens only in encrypted `integration_credentials`; never logged; PKCE on exchange; state cookie bound to user + tenant by the hub. | None new. |
| **Tenant isolation** | High | security | All Graph calls use the per-user token resolved from the channel's own credentials row; tenant scope comes from the hub's signed state / channel row. No cross-tenant lookups. | None new. |

---

## Migration & Backward Compatibility

- The optional `deltaFloor` is written when bootstrapping a new Graph cursor. Existing
  delta and continuation links remain readable and retain their original Graph filter
  until token recovery starts a new sequence. No database migration is needed.

- **Additive only.** New package, new provider key `ms365`, new module id, new ACL features, new DI
  keys, new widget id, new i18n keys, optional new env vars. No existing event ids, API routes, DB
  schema, DI names, widget spot ids, or adapter interface members change.
- The Gmail and IMAP providers are untouched. The IMAP user guide keeps working for non-Microsoft
  providers; its Microsoft paragraph is replaced by a link to the new page.
- Phase 2 (push) will need three additive core edits (see below); they are deliberately excluded
  from phase 1 so this spec ships with zero `packages/core` changes.

---

## Phase plan

### Phase 1 — this spec

OAuth + polling + import + send + delete + docs + tests. Zero core changes.

### Phase 2 — Graph change notifications (push)

- Provider-owned route `POST /api/channel_ms365/webhooks/graph` handling the `validationToken`
  handshake (respond `200 text/plain` within 10 s) and `clientState` verification (fail-closed),
  enqueueing to the hub's push workers.
- `registerPush` → `POST /subscriptions` on `/me/mailFolders('inbox')/messages` (`created`),
  lifetime ≤ 4230 minutes; `unregisterPush` → `DELETE /subscriptions/{id}`;
  `applyPushNotification` → delegate to `fetchHistory` (drain since delta link).
- Renewal worker (analogous to `gmail-renew-watch`).
- **Core generalisation (additive):** replace the `provider === 'gmail'` checks in
  `api/get/oauth/[provider]/callback/route.ts`, `commands/push-register.ts`, and
  `commands/connect-credential-channel.ts` with "adapter implements `registerPush`". Gmail
  behaviour unchanged.

### Phase 3 — optional

- Shared mailboxes (`/users/{shared}/…`, `Mail.Read.Shared`).
- `microsoft` brand for `SocialButton`.
- Attachment stitching (shared across email providers).

---

## Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Provider key: `ms365` vs `outlook` vs `microsoft`. | `ms365` — matches the product name used in docs and admin UIs; `outlook` suggests the consumer client. |
| Q2 | Should personal Microsoft accounts be allowed by default? | **Decided 2026-09-04: no.** Default `tenantId = organizations` (work/school accounts only); admins may pin a directory id or opt into `common`. |
| Q3 | Bootstrap without back-fill (Gmail parity) vs seeding the last N days. | No back-fill; operators use *Import history*. Keeps first-poll cost bounded. |

None block implementation; defaults apply unless the maintainer objects in review.

---

## Final compliance report

- **Module boundaries**: all Microsoft-specific code in `packages/channel-ms365/`; nothing added to
  `packages/core` in phase 1. ✅
- **Reuse over reinvention**: OAuth routes, state cookie, credential refresh, polling worker,
  import worker, MIME normalisation, RFC 2822 assembly, cursor encoding, health-check factory, and
  connect hook are all reused from the hub. ✅
- **Tenant isolation & security**: per-user tokens under per-user credential rows; tenant OAuth
  client config at tenant scope; PKCE; no secret logging; fail-closed on state verification (hub). ✅
- **RBAC**: `channel_ms365.view` / `.configure` in `acl.ts` + `setup.ts` defaults. ✅
- **i18n / DS**: strings via `useT` + locale JSON; DS `Button`; no hardcoded status colours. ✅
- **Generated files**: `yarn generate` after adding the module; nothing generated edited by hand. ✅
- **Backward compatibility**: additive only; `BACKWARD_COMPATIBILITY.md` contract surfaces
  untouched. ✅
- **Tests**: TC-CHANNEL-MS365-001..006 + jest suites listed above, shipped with the implementing
  PR; no live external calls. ✅
- **Docs**: new `apps/docs/docs/user-guide/communication-channels-ms365.mdx`, sidebar entry,
  updates to `communication-channels.mdx` and `communication-channels-imap.mdx`, package
  `AGENTS.md`. ✅
- **Dependencies**: no new third-party runtime dependency (Graph and Entra via `fetch`;
  `mailparser` already used by the email providers). ✅

---

## Changelog

### 2026-12-05 — Connect-time watermark (#11718)

- `exchangeOAuthCode` returns `initialChannelState.receivedWatermark`, so a first poll that runs
  late no longer skips mail received after the connect. `ExchangeOAuthCodeResult` gains the optional
  `initialChannelState` field. Channels connected before this change and never polled keep no seed.
- Bootstrap and recovery drain unfiltered Graph delta pages and apply a fixed local cutoff before MIME
  fetch. Existing cursors retain their original Graph filter until re-bootstrap. Adapter coverage
  exercises continuation and MIME retry. The PostgreSQL callback test exercises the hub's persisted
  watermark, delayed poll, retry, and reconnect with a fake provider.

### 2026-09-04 — Initial draft

- Scoped the Microsoft 365 provider on Microsoft Graph with polling (phase 1), documented the
  IMAP/XOAUTH2 alternative and why it was rejected, defined delta-cursor semantics, outbound
  draft-from-MIME flow, error contract, configuration steps, test coverage, and the phase 2 push
  plan including the core generalisation it requires.
- Review decision: personal Microsoft accounts are not accepted by default — `tenantId` defaults
  to `organizations` (D8, Q2).
- Added the full list of repo registration touch-points for a new provider package.

### 2026-09-04 — Phase 1 implementation

- Added `packages/channel-ms365` (module `channel_ms365`, provider `ms365`): credentials schemas,
  Entra OAuth client with PKCE, Graph mail client (delta, list, `$value`, draft-from-MIME, send,
  move, delete) with retry/backoff and a same-origin link guard, adapter (`fetchHistory`,
  `importHistory`, `sendMessage`, `deleteMessage`, OAuth + refresh, contact resolution), health
  check, DI/setup/ACL, connect widget, package `AGENTS.md`.
- Wired the package into `apps/mercato`, the create-app template, `Dockerfile`, the package
  preview workflow, the strict DS-lint escalation block, and the five `communication_channels`
  locale files. No `packages/core` code changes.
- Implementation deltas vs the draft: bootstrap uses a 2-minute overlap window instead of
  `receivedDateTime ge now` (closes the race for mail received just before the delta token);
  channel state gained `pendingWatermark` for multi-page drains; refresh calls the user's home
  tenant (`tid` claim captured at exchange) rather than the configured alias; send failures keep
  the Graph error code in the operator-visible message; `CHANGELOG.md` is left to the release flow.
- Docs: new `communication-channels-ms365.mdx`, sidebar entry, overview page updated (no more
  "no Microsoft connector" guidance).
- Verification (Docker one-off container, dev server paused): `yarn generate`, package build,
  typecheck, app lint, 76 unit tests, i18n sync check; live smoke on the dev stack confirmed the
  adapter is registered (`initiate` → 409 `oauth_client_not_configured` without tenant config,
  `GET /api/integrations/channel_ms365` → 200). Integration specs TC-CHANNEL-MS365-001..006 ship
  in `__integration__/` and all passed against the Docker dev stack (Playwright + Alpine Chromium
  inside the app container): 001, 002, 003, 004 ×2, 005 ×2, 006 ×2. Note for local runs: the
  dev-mode Turbopack compile of the backend UI peaks at ~8 GB, so the Docker VM needs ≥ 16 GB
  when it also hosts another stack. Not verified: an end-to-end consent + mail round-trip against
  a real Entra tenant (requires an app registration).

### 2026-09-08 — Strict review fixes (PR #5898, `om-auto-review-pr-multi-strict`)

- Standalone template now installs `@open-mercato/channel-ms365` (it already enabled the module);
  a create-app test asserts module/dependency parity for every unconditionally enabled module.
- Outbound: transient Graph failures on draft creation, and on `/send` when the draft is confirmed
  unsent, are thrown as structured errors so the hub retries with backoff (the unsent draft is
  removed first); permanent failures and unverifiable outcomes are still reported without retry.
- Inbound: permanent per-message MIME failures (e.g. 403) propagate to the hub instead of pinning
  the cursor forever; only transient ones pin. `importHistory` resumes a page at the failed
  message (`pageOffset`) so replayed messages are never re-fetched or counted twice.
- Threading: the converter maps the hub's trusted `replyToExternalId` to `In-Reply-To`.
- OAuth: the full requested scope list is persisted (`requestedScopes`) and replayed on refresh
  (sovereign clouds); the exchange fails when no mailbox address can be resolved; refresh
  failures log the Entra error code (never tokens).
- A channel without a mailbox address reports the `requires_reauth` sentinel (translated by the
  hub) instead of an English string, with a stable diagnostic code in the log.
- Integration specs 002/003 run in a per-test organization/user sandbox and never touch the
  shared organization's credentials.

### 2026-10-26 — Rebase onto `main` after `develop` was retired, 0.10.0 (PR #5898)

- `develop` was merged into `main` and retired (#7772); the PR now targets `main`.
- Package and integration manifest are now `0.10.0` to match the monorepo version.
- Conflicts were line-adjacent only: `profile.connect.ms365` sits next to the new
  `profile.connect.notAvailable` key in the five `communication_channels` locale files, and the
  CRM starter preset is now 25 modules (`main` added `api_keys` to the empty preset).
- `TC-CHANNEL-MS365-004` asserts `oauth=error`: the hub's OAuth callback reports its result in
  `?oauth=` instead of `?flash=` since #6521.

### 2026-11-27 — Merge `main`: provider setup check (#10365), 0.11.0 (PR #5898)

- `main` opened 0.11.0 (#9895); the package version follows (the version-alignment CI gate).
- #10365 added a workspace OAuth setup check to the hub (`GET /oauth/<provider>/status`,
  `useOAuthProviderStatus`, `OAuthProviderSetupHint`; initiate now requires complete credentials)
  and wired it into the Gmail button only. The *Connect Microsoft 365* button now follows the same
  flow: disabled with the setup hint until Microsoft 365 is set up, a failed check offers *Retry*,
  and a `409 oauth_client_not_configured` from initiate flips it back to the hint. No hub change.
- Tests: widget unit tests (mirroring Gmail's), TC-CHANNEL-MS365-003 covers the status route and
  the incomplete-config `409`, TC-CHANNEL-MS365-005 covers both button states. The Gmail
  TC-CHANNEL-EMAIL-034 locators are scoped to the Gmail button, since the Microsoft 365 button
  now renders the same hint text on the same page.

### 2026-11-03 — Second re-review fixes (PR #5898)

- A connection lost while reading a response body is now classified like one lost before the
  response: `TypeError('terminated')` maps to a transient `599`, GETs retry, POSTs do not. An error
  response whose body is lost keeps its real status, a 2xx with an unused body (`/send`, delete,
  move) is a success without reading it, and a 2xx with empty or malformed JSON is a transient
  `502`. A draft created on the server whose
  response was lost stays behind as an orphan (its id was never learned); nothing is sent twice.
- `importHistory` keeps identity for the whole import: `doneKeys` (digests) replaces the per-page
  `pageDoneIds`, so messages displaced onto a later page are not counted twice. A call with no
  progress throws the real error instead of repeating its cursor, and senders without mail no
  longer count as the hub's empty pages. The look-back start is pinned in the cursor next to `until`.
- `/send`: only a `429` on a draft that still reads as a draft is retried. After a timeout,
  connection loss or `5xx` the send may be in flight, so the draft is kept and nothing is retried.
- The watermark is described everywhere as a bootstrap / re-sync floor, separate from the Graph
  baseline filter (D6, the moved-mail limitation, the state schema, the throttling row).

### 2026-10-31 — Fresh re-review fixes (PR #5898)

- Outbound: every non-retryable send failure (permanent, or a `/send` whose outcome could not be
  verified) is thrown with an explicit `transient: false` instead of being returned as
  `{ status: 'failed', error }`. The hub classifies returned error text by pattern, so an
  unverifiable "timed out" send was re-enqueued and could deliver the email twice. Tests now run
  every failure path through the hub's real classifier.
- Graph client: native transport failures (`TypeError('fetch failed')` with `ECONNRESET`, DNS or
  socket causes) become a transient `GraphApiError` (`599`, `om.networkError`) instead of an
  unclassified error the hub treated as permanent. POSTs are still never retried.
- `importHistory`: the first page is pinned with a `receivedDateTime le {until}` bound, and a
  replayed page resumes by Graph id (`pageDoneIds`) instead of a numeric `pageOffset`, so mail
  arriving or disappearing between attempts can no longer replay or skip a message.
- Spec and user guide brought in line with the implemented behaviour: `organizations` default
  authority, trusted `oauthClient` slot only, no incremental watermark cutoff, the
  `OM_IMPORT_HISTORY_MAX_SINCE_DAYS` import ceiling. Integration fixture uses `node:crypto`.
- `module-facts.bc-guard` caps re-measured on the merged tree for the additive module.

### 2026-10-06 — Second CI run: profile "Connect channel" menu (PR #5898)

- CI on the 2026-10-05 rebase: the create-app harness job and `TC-CHANNEL-MS365-003` pass with
  the 09-19 fixes; the only red spec was `TC-CHANNEL-MS365-005`.
- Cause: #5735 moved the `profile:communication-channels:connect` spot into the page's
  "Connect channel" disclosure, whose panel stays mounted but hidden until the trigger is
  clicked. The provider widget is unchanged; the spec now opens the menu before asserting the
  Microsoft 365 button.
- Rebased onto `develop` again (spec index row next to the new OAuth2 grant lifecycle spec).

### 2026-09-19 — First upstream CI run: harness catalog coverage, OAuth state key, 0.8.0 (PR #5898)

- Rebased onto `develop` after the 0.8.0 release bump; package and integration manifest are now
  `0.8.0` to match the monorepo version.
- `create-app` harness (new on develop): every module the standalone template enables must have
  its generated fact-sheet required by an evaluation case. `OMH-039` (mailbox provider routing)
  now requires `.ai/guides/modules/channel_ms365/index.md` and names `channel_ms365` as installed
  precedent next to Gmail/IMAP; the integrations guide and provider-families reference follow.
- `TC-CHANNEL-MS365-003` is the first spec to drive a happy-path `/oauth/<provider>/initiate`.
  The ephemeral runner starts the app under `NODE_ENV=production`, where the hub fails closed
  without `OM_HUB_OAUTH_STATE_KEY` / `KMS_MASTER_KEY` (no `JWT_SECRET` fallback), so the route
  returned 500 in CI only. The ephemeral app-server env now carries a test-only default for
  `OM_HUB_OAUTH_STATE_KEY`, next to the other production-mode test secrets.

### 2026-09-14 — Rebase onto develop + jest mailparser warm-up (PR #5898)

- Rebased onto `develop` after the `phone_calls` / `tillio` DS-lint blocks and a new spec index
  row landed next to ours (`eslint.ds.config.mjs`, `.ai/specs/README.md`); no logic changes.
- Aligned the package's pinned dev dependencies with the develop-wide bumps (#5835) so the
  lockfile carries one resolution per package.
- Ported the Gmail/IMAP jest `mailparser` warm-up (#6040/#6052): `jest.setup.ts` loads
  `mailparser` once per test file in a root `beforeAll` so the cold module-graph load is not
  billed to the first MIME-parsing test, plus the `mailparser-warmup.test.ts` guard (94 tests).
- Re-verified on the Docker instance: unit tests, typecheck, eslint, DS lint, template parity
  test, all nine Playwright specs, and a live Inbox poll after the rebuild.

### 2026-09-05 — Review fixes (PR #5898, `om-auto-review-pr`)

- Blockers: `auth.acl.features.channel_ms365.*` + `auth.acl.modules.channel_ms365` added to the
  five auth locale files (repo-wide ACL catalog guard); `@open-mercato/channel-ms365` added to
  `scripts/package-peer-deps-allowlist.json`.
- Majors: Graph client no longer retries non-idempotent `POST`s; a failed `/send` is verified via
  the draft's `isDraft` state before being reported (prevents duplicate sends); `ConsistencyLevel:
  eventual` is now a real request header on the `$count` import query.
- Minors/nits: the bootstrap overlap window is now actually ingested (the earlier drain-only path
  could not re-read it), the framework doc lists the provider, `resourcenotfound` dropped from the
  permanent-403 set (Graph returns it with 404).

### 2026-09-04 — First live run against a real Entra tenant

- Single-tenant app registration (`http://localhost:3100/...` redirect URI, delegated Graph
  permissions with admin consent, assignment-required so only chosen users can connect) →
  tenant credentials saved in Integrations → *Connect Microsoft 365* completed: channel created
  with the mailbox address and display name from Graph, first poll persisted a real Inbox
  `deltaLink` + watermark, no errors.
- Fix found by the live test: the hub calls `adapter.convertOutbound` **without** recipients
  (test-send only passes `to` on `sendMessage.metadata`), so `convertOutbound` now only shapes
  the body and defers the RFC 2822 assembly to `sendMessage` (unit test added, 77 tests).
- Test-send through Graph (draft-from-MIME + `/send`) returned `status: sent` with the
  `internetMessageId` Exchange kept from our MIME (`<uuid>@<your-domain>`).
