# `@open-mercato/channel-gmail` — Agent Guidelines

Gmail email channel provider for the Communications Hub (`communication_channels`). Connects per-user Gmail accounts via OAuth2. Outbound uses `gmail.users.messages.send`; inbound uses the History API (polling by default, optional Pub/Sub push).

- **Package**: `@open-mercato/channel-gmail` ⇒ **module id**: `channel_gmail`
- **Provider key**: `gmail` (registered in the hub's channel adapter registry)
- This is an integration provider package — keep all Gmail-specific logic here. Do NOT add it to `packages/core`.

## Key Files (`src/modules/channel_gmail/`)

| File | Purpose |
|------|---------|
| `integration.ts` | `IntegrationDefinition` (credentials fields, `healthCheck.service`, detail widget spot) |
| `di.ts` | `register(container)` — registers the adapter AND `channelGmailHealthCheck` under the exact `healthCheck.service` name |
| `setup.ts` | Registers the adapter at import time; declares `defaultRoleFeatures` |
| `acl.ts` | `channel_gmail.view`, `channel_gmail.configure` |
| `lib/adapter.ts` | `GmailChannelAdapter` — implements the `ChannelAdapter` contract |
| `lib/credentials.ts` | Zod schemas: OAuth client config + per-user tokens + channel sync state |
| `lib/oauth.ts` | `GoogleOAuthClient` (authorize URL, code exchange, refresh, userinfo) |
| `lib/gmail-client.ts` | `GmailApiClient` (history.list, messages.list/get/send, labels.list, watch/stop) |
| `lib/inbound-sources.ts` | Selected-label helpers: selectable labels, SENT/DRAFT rule, cursor rebase on change |
| `lib/health.ts` | `channelGmailHealthCheck` liveness probe |
| `lib/convert-outbound.ts` / `lib/normalize-inbound.ts` | RFC2822 outbound build / inbound MIME normalization |
| `lib/capabilities.ts` | `ChannelCapabilities` (`realtimePush: false`, `deleteMessage: true`) |

## Adapter Contract

`lib/adapter.ts` implements `ChannelAdapter` from `@open-mercato/core/modules/communication_channels/lib/adapter`. Key methods: `sendMessage`, `normalizeInbound`, `convertOutbound`, `buildOAuthAuthorizeUrl`, `exchangeOAuthCode`, `refreshCredentials`, `fetchHistory`, `registerPush`/`unregisterPush`/`applyPushNotification`, `deleteMessage`, `resolveContact`, `importHistory`.

- Tenant OAuth client config (`{ clientId, clientSecret, scopes? }`) lives on `IntegrationCredentials` for provider `gmail`; per-user tokens live on `CommunicationChannel.credentials`.
- `fetchHistory` is cursor-driven via `channelState.historyId`. The terminal `historyId` MUST only advance over messages actually normalized; a transient (non-404/410) fetch failure pins the cursor and re-fetches next tick (see the L3 fix in `fetchAndNormalize`).
- `importHistory` is the operator-triggered BACKLOG sweep and is independent of `fetchHistory`: it walks `users.messages.list?q=after:<epochSeconds>[ from:(… OR …)]` backwards and MUST NOT read or write `channelState.historyId`. Its cursor carries Gmail's `nextPageToken`, the frozen query, the group index and the collected counter. A split also retains consumed IDs from the current provider page and the current import batch's label deduplication state. Senders are chunked into groups of 25 and walked sequentially across pages.
- Import calls use `GMAIL_IMPORT_REQUEST_OPTIONS` (more retries, `Retry-After` honoured up to 60 s); live sync keeps the default 8 s budget. A rate limit or quota refusal that outlasts those retries (`GmailApiError.quota`, or a 429) never skips a message: `importHistory` stops the page where it is (the refused message and every later one stay unconsumed in the cursor's page token and `pageProgress`, as for a size split) and returns `throttled` (`rate_limit` or `daily_limit`) so the hub waits or stops resumably. Only a 401 or a 403 without a quota reason aborts the page.
- Inbound scope follows the channel's optional `inboundSources` (Gmail label ids, `.ai/specs/2026-11-29-channel-inbound-sources.md`). Without the setting every call is unchanged: `history.list` with `labelId=INBOX` + `historyTypes=messageAdded`, `messages.list` / `importHistory` with `labelIds: ['INBOX']`, `users.watch` with `labelIds: ['INBOX']` + `labelFilterAction`. So for a default channel archived mail outside the inbox is NOT swept by `importHistory`.
- With selected labels: `history.list` runs without `labelId` and with `labelAdded`; candidates are kept only when `messages.get` labels intersect the set; a message carrying `SPAM` or `TRASH` is always skipped, and one carrying `SENT` or `DRAFT` is skipped unless it is also in INBOX and INBOX is selected. The `messages.list` fallback and `importHistory` walk the labels one by one (`labelIds` is AND-ed); the fallback keeps `pendingMessagesLabelIndex`, the import cursor is version 2 with `labels` / `labelIndex`. `registerPush` watches the selected labels with `labelFilterBehavior`; `applyPushNotification` passes `inboundSources` to `fetchHistory`. Deleted labels are reported in `HistoryPage.sourceIssues`; the fallback drain skips a deleted label with its page token, and `importHistory` skips a label that `messages.list` rejects (400/404) once `labels.list` confirms it is gone; labels missing when the import starts or deleted during it are reported in `ImportHistoryPage.sourceIssues`, which fails the import job. Changing the scope again: update this note and `.ai/qa/scenarios/TC-CHANNEL-EMAIL-032-gmail-import-history.md`.
- RAW response reads and decoded MIME are size-limited. Each returned batch charges the larger of the MIME size and the serialized normalized size, including attachments. A split re-reads the same provider page and excludes consumed IDs until that page is drained.
- The clients are swappable via `setGmailApiClient` / `setGoogleOAuthClient` (test-only hooks).

## Health Check

`lib/health.ts` exports `channelGmailHealthCheck`, registered in `di.ts` under the name declared in `integration.ts` (`healthCheck.service`). The hub passes the tenant-scoped OAuth client config (no access token at this layer), so the probe validates the client config against `gmailClientCredentialsSchema` rather than calling the API. Missing/invalid config ⇒ `unhealthy`.

## Env Vars

| Var | Purpose |
|-----|---------|
| `OM_GMAIL_PUBSUB_TOPIC` | Fully-qualified Pub/Sub topic for `registerPush` (optional; polling works without it) |
| `OM_CHANNEL_GMAIL_REQUEST_TIMEOUT_MS` | Per-attempt Gmail REST timeout (default 30000) |
| `OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE` | Messages fetched per `importHistory` page (default 100, hard max 500 — Gmail's `maxResults` ceiling) |
| `OM_CHANNEL_GMAIL_IMPORT_CONCURRENCY` | Parallel `messages.get` calls inside one `importHistory` page (configured default 5, inbound memory cap 2 concurrent reads) |

## After Changes

- Run `yarn generate` after adding/modifying module files (DI, setup, acl, integration).
- Run unit tests: `yarn test` (jest specs live under `lib/__tests__/`).
- If you change the `healthCheck.service` name, update both `integration.ts` AND `di.ts` so the hub can resolve it.
