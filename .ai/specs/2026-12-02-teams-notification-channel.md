# Microsoft Teams notification channel

**Status:** implemented in `@open-mercato/channel-teams` (module `channel_teams`). **Not verified against a real Microsoft tenant.** All Microsoft behavior comes from Microsoft Learn, unit tests and the in-repo fake connector. Admin guide: `apps/docs/docs/framework/modules/teams-notifications.mdx`.

## TLDR

A new notification channel, `teams`, delivers Open Mercato notifications as Adaptive Cards in a user's personal chat with a bot. Each organization brings its own single-tenant Azure Bot. A user connects their Teams account through a one-time link that they confirm while signed in to Open Mercato. The channel is contributed entirely by the package; the `notifications` module is not edited.

## Overview

The module is registered in `apps/mercato/src/modules.ts` and ships commented out in the create-app template. It adds an integration (`channel_teams`, category `communication`), the `teams` notification channel and delivery strategy, a send queue and worker, a public bot messaging endpoint, setup and account-linking APIs, one backend page and two injected widgets. It is not a communication-hub channel: there is no `ChannelAdapter` and no inbound message ingestion.

## Problem Statement

Notifications reach users in-app, by email and by push. Organizations that work in Microsoft Teams have no way to receive them there.

## Proposed Solution

### Decisions taken by the user

| Decision | Choice |
|---|---|
| Bot ownership | Bring your own: one single-tenant Azure Bot per tenant, configured per organization in Integrations. |
| Dependencies | `jose` (inbound JWT verification) and `jszip` (app package) approved. Outbound calls use plain HTTP; no Bot Framework or Agents SDK. |
| Eligibility | Teams is off by default per notification type. A tenant admin enables it per type, like push. |
| Account linking | A one-time link sent by the bot and confirmed in Open Mercato. No automatic linking by email address. |

"Off by default" holds for every type that declares `channels`. A type that omits `channels` is eligible for every registered channel in the core gate. The `teams` strategy narrows that fallback without a core change: it accepts an unrestricted type only when the type is registered and not `hiddenFromSettings`. Hidden types (the two `push_notifications` admin custom types, `admin.custom_message` and `admin.custom_silent`) and unregistered type ids reach Teams only through an operator override that lists `teams`. `sendCustomPush` itself is a direct push fan-out and never enters the notification pipeline; the rule covers a `notificationService.create` with those type ids.

### Non-goals

- Teams Store distribution or a central multi-tenant bot.
- Installing the app for users through Microsoft Graph.
- Government and sovereign clouds.
- Actions from Teams (`Action.Submit`); cards only open links.
- Group chats and team channels. Only personal conversations are handled.
- A reaper for deliveries stuck in `sending` (deferred to v1.1).

## Architecture

```
Teams user -> Bot Connector -> POST /api/channel_teams/bot/{tenantId}/{organizationId}
                                 JWT verify -> store conversation reference -> reply with connect card
Browser    -> /backend/channel_teams/connect?token=... -> preview -> confirm -> link active

notificationService.create -> gate -> `teams` strategy -> delivery row + job on `teams-deliveries`
                                       worker `channel_teams:send-teams` -> Entra token -> Connector REST
```

### Inbound

1. Reject a non-JSON content type (415), a body over 256 KB (413), and invalid JSON or an invalid activity (400).
2. Load credentials for the tenant and organization in the path, only when the integration is enabled there. The JWT verifier always runs, so an unknown scope, a disabled integration and a bad token all answer 401.
3. Verify the Bot Framework JWT (below), then require the activity's Entra tenant to equal the configured Tenant ID.
4. Handle `installationUpdate`, `conversationUpdate` (bot added or removed) and `message`, in personal conversations with an `aadObjectId` only. Everything else answers 200 and does nothing.
5. Reject a `serviceUrl` outside the allowlist (400).
6. A removal sets the link to `uninstalled` and clears its token. An already active link refreshes its conversation reference and gets an "Already connected" card. Otherwise the link becomes `pending` with a new token and the bot sends a connect card.
7. A Teams account that already has a link row in another organization of the same tenant is ignored.

### Linking

- The token is 32 random bytes, valid 30 minutes, stored only as a SHA-256 hash, and compared in constant time.
- Preview and confirm are limited to the caller's tenant and organization (`auth.orgId`: the user's home organization, or the one a superadmin has switched to). Everything else is a uniform 404.
- Confirm claims the token atomically and soft-deletes the caller's previous link in the tenant. It rejects API keys, and, while the integration is disabled, answers 409 `integration_disabled` without claiming for a token that would otherwise link (any other token keeps the uniform 404).
- The connect page sends the preview's `updatedAt` as the optimistic-lock header.
- The token is lost across the login redirect. A signed-out user signs in and opens the link from Teams again.

### Delivery

- `isConfigured` requires an eligible type (see Decisions), an active link for the recipient and an enabled integration with valid credentials in the link's organization. Otherwise no delivery row is written.
- Disabled means off everywhere at runtime: the bot route, link confirm, the test message, `GET /me` (`enabled: false`, no `botChatUrl`) and delivery all use the enabled-gated credential loader. Only `GET /setup` and the app package read credentials while disabled, so an admin can prepare the Teams app first; `GET /setup` returns `enabled` and the setup widget warns while it is off. This matches payment gateways, where a disabled integration reads as unconfigured.
- `deliver` writes one `pending` row per notification and link, then enqueues. It never sends inline. A failed enqueue marks the row `failed` (`enqueue_failed`).
- The worker claims the row (`pending` to `sending`, `attempts + 1`), rebuilds the card from the notification, and sends. It marks the row `skipped` when the link is no longer active or the notification is gone, and `failed` when credentials are unavailable.
- Cards are Adaptive Card 1.5 with escaped text, a 60 KB build budget and an `Action.OpenUrl` button for `http(s)` links. Relative links resolve against the integration's public base URL, then `APP_URL`, then `NEXT_PUBLIC_APP_URL`.

| Connector result | Delivery | Link |
|---|---|---|
| 2xx | `sent`, `activity_id` stored | unchanged |
| 403 `MessageWritesBlocked`, `ConversationBlockedByUser`, `BotNotInConversationRoster`; any 404 | `failed` | `blocked` |
| 429, 412, 5xx, network error, timeout | retried, up to 3 attempts, honoring `Retry-After`; then `expired` | unchanged |
| Entra token endpoint 400 or 401 | `failed` | unchanged |
| Other Entra token failures | retried as above | unchanged |
| 401, other 403, 413, redirect, other 4xx | `failed` (401 also drops the cached token) | unchanged |

## Data Models

Both tables are tenant and organization scoped. There are no cross-module ORM relations.

### `channel_teams_user_links` (`TeamsUserLink`)

`id`, `tenant_id`, `organization_id`, `user_id` (null while pending), `status` (`pending` | `active` | `blocked` | `uninstalled`), `teams_tenant_id`, `aad_object_id`, `teams_user_id`, `conversation_id`, `service_url`, `display_name` (encrypted), `link_code_digest`, `link_code_expires_at`, `last_error`, `linked_at`, `created_at`, `updated_at`, `deleted_at`.

Unique among live rows: `(tenant_id, aad_object_id)`, and `(tenant_id, user_id)` where `user_id` is set. Index on `link_code_digest`.

### `channel_teams_notification_deliveries` (`TeamsNotificationDelivery`)

`id`, `tenant_id`, `organization_id`, `notification_id`, `notification_type_id`, `user_id`, `link_id`, `status` (`pending` | `sending` | `sent` | `failed` | `expired` | `skipped`), `attempts`, `last_error`, `next_retry_at`, `sent_at`, `activity_id`, `created_at`, `updated_at`. It stores no card payload. Transitions are server-driven, so the table is exempt from user-facing optimistic locking.

Migration: `Migration20261202120000_channel_teams`.

## API Contracts

| Route | Auth | Behavior |
|---|---|---|
| `POST /api/channel_teams/bot/{tenantId}/{organizationId}` | Bot Framework JWT; 120/min | 200, 400, 401, 413, 415, 429 |
| `GET /api/channel_teams/setup` | `channel_teams.configure` | `configured`, `enabled`, `messagingEndpoint`, `appPackageFileName`, link counts; 400 without an organization |
| `GET /api/channel_teams/app-package` | `channel_teams.configure`; 10/min | ZIP; 400 invalid input or no organization; 409 `credentials_missing` |
| `GET /api/channel_teams/link[?token=]` | `channel_teams.connect`; 60/min | With a token: preview (`linkId`, `displayName`, `expiresAt`, `updatedAt`) or 404. Without: own link status |
| `POST /api/channel_teams/link/confirm` | `channel_teams.connect`; 20/min | Body `{ token }`; 200, 404, 409 `already_linked`, `integration_disabled` or stale version |
| `GET /api/channel_teams/me` | `channel_teams.connect` | Own link status plus `configured`, `enabled` and `botChatUrl` (null while disabled) |
| `DELETE /api/channel_teams/me` | `channel_teams.connect` | Soft-deletes the own link; 404 `no_link`; 409 stale version |
| `POST /api/channel_teams/me/test` | `channel_teams.connect`; 5/min per user | Sends a test card; 404 `no_link`; 409 `link_not_active`, `credentials_missing`, `integration_disabled` or blocked; 502 permanent; 503 retryable |

Credentials: `appId` (GUID), `clientSecret` (secret), `entraTenantId` (GUID), optional `publicBaseUrl` (https) and `botDisplayName` (30 characters). Health check `channelTeamsHealthCheck` acquires a token: `healthy`, `unhealthy` (invalid or rejected credentials) or `degraded` (token endpoint unavailable, or fake mode).

App package: `manifest.json` (manifest version 1.21, personal-scope bot, deterministic app id derived from the bot App ID), `color.png`, `outline.png`. The public base URL must be https with no path.

Default role features: `superadmin` and `admin` get `channel_teams.view`, `.configure`, `.connect`; `employee` gets `.connect`.

## UI/UX

- Setup widget on the integration detail page: messaging endpoint with copy, steps, package download, link counts.
- "Connect Microsoft Teams" widget at `profile:communication-channels:connect`: status, instructions, bot chat link, send test, disconnect.
- Confirm page `/backend/channel_teams/connect` (hidden from navigation, `Cmd/Ctrl+Enter` confirms).
- Strings in `en`, `pl`, `de`, `es`, `ko`.

## Configuration

| Variable | Effect |
|---|---|
| `OM_CHANNEL_TEAMS_SERVICE_URL_HOSTS` | Comma-separated extra `serviceUrl` hosts (subdomains included), added to `smba.trafficmanager.net` and `botframework.com`. |
| `OM_CHANNEL_TEAMS_FAKE_CONNECTOR` | Tests only. Records outbound activities under `QUEUE_BASE_DIR` instead of sending them. Gated by the flag alone in any `NODE_ENV`, like `OM_PUSH_FAKE_PROVIDERS` (the integration runner boots the app with `NODE_ENV=production`); logs a warning and the health check reports `degraded`. It does not change inbound trust. |
| `OM_CHANNEL_TEAMS_TEST_JWKS_PATH` | Tests only. Path to a public JWKS file that replaces the Bot Framework keys. Honored only together with `OM_CHANNEL_TEAMS_FAKE_CONNECTOR`. |

Worker concurrency is the `send-teams` worker metadata (4) or `mercato queue worker --concurrency`; there is no Teams-specific concurrency variable. `OM_CHANNEL_TEAMS_SERVICE_URL_HOSTS` is listed, commented, in `apps/mercato/.env.example` and the create-app template.

## Security

- The bot route is the only unauthenticated route. Verification fails closed: RS256 only; issuer `https://api.botframework.com`; audience equal to the App ID of the path scope; 5 minute clock skew; signing key from the Bot Framework JWKS (https, fixed host, cached 24 hours, refetch throttled) endorsed for `msteams`; `serviceurl` claim equal to the activity's; a `tid` claim, when present, equal to the configured tenant.
- `serviceUrl` must be https on an allowlisted host with no port, credentials, query or fragment. It is checked on receipt and again before every send, so a bot token cannot be sent elsewhere.
- Account linking needs both possession of the personal chat and an authenticated Open Mercato session. The confirm page names the Teams account and warns the user to confirm only a link they requested. A user who is tricked into confirming someone else's link would send their notifications to that account; the warning and the 30 minute single-use token are the controls.
- The client secret is stored by the integrations credential service and is not returned by module APIs or logged.
- Test trust anchor: no signing key is committed and the app never holds a private key. The integration runner sets `OM_CHANNEL_TEAMS_TEST_JWKS_PATH` to a file in the queue directory that it wipes on every fresh environment; the first Teams spec generates an RSA key pair there (private half in a sibling `0600` file read only by the specs) and publishes the public JWKS. A production deployment trusts Bot Framework only, unless an operator sets both test variables, in which case it trusts whoever can write that file.

## Migration & Backward Compatibility

Additive only. New package, module id, auto-discovery files, API routes, two tables, ACL features, DI key `channelTeamsHealthCheck`, integration id, channel id `teams`, queue `teams-deliveries` and worker id. The existing spot `profile:communication-channels:connect` is consumed, not changed. No existing contract is renamed or removed, and no notification type declaration changes.

To enable on an existing installation: register the module, run `yarn generate` and the migration, grant the new features to existing roles (`yarn mercato auth sync-role-acls`), then configure and enable the integration. Removing the registration disables the channel; the tables can stay.

## Implementation Plan

Delivered in one change: package and registration, entities and migration, outbound client, inbound verification, bot endpoint and linking, strategy and worker, admin and user APIs, UI, tests and docs.

## Test Coverage

Unit tests (Jest, in the package): JWT verification, token acquisition, connector error mapping, `serviceUrl` allowlist, link tokens, activity handling, adaptive card, app package, health check, delivery strategy and worker, user and admin routes, connect page and both widgets.

Integration tests (`src/modules/channel_teams/__integration__/TC-CHANNEL-TEAMS-*`, self-contained fixtures, fake connector). Required scope; the spec files and their results are the evidence for what is covered:

1. Credentials, `GET /setup`, app package download, 403 for non-admins.
2. Inbound authentication failures, oversize body, install event producing a connect card.
3. Preview, confirm, token reuse, cross-tenant 404, `GET /me`.
4. Delivery after the admin enables the type; nothing when the user preference is off.
5. No delivery for a type that was not enabled.
6. Blocked and throttled sends.
7. Test message, disconnect, stale-version 409.
8. UI: profile widget, confirm page, preference matrix.
9. Disabled integration: bot 401, confirm and test 409 `integration_disabled`, `enabled: false` in `/me` and `/setup`, no delivery row; the hidden `admin.custom_message` type gets no delivery row while an enabled type is sent.

All specs run under the stock ephemeral runner (`yarn test:integration:ephemeral`) with no self-skips.

## Risks & Impact Review

| Failure scenario | Severity | Area | Mitigation | Residual risk |
|---|---|---|---|---|
| Real Microsoft behavior differs from the documented behavior (token claims, install events, manifest acceptance, `serviceUrl` hosts) | High | Whole channel | Constants isolated; hosts extendable by env | Unverified until tried on a real tenant |
| Forged inbound request | High | Public route | Full JWT checks, fail closed, rate limit | Depends on Bot Framework signing keys |
| A user confirms another person's link | High | Privacy | Named preview, warning, single use, 30 minutes | Social engineering remains possible |
| Worker crashes mid-send | Low | Delivery | In-app and email are unaffected | Row stays `sending`; that Teams message is not retried until v1.1 adds a reaper |
| Admin disables the integration | Medium | Operations | Bot endpoint, confirm, test message and delivery stop; setup widget and connect dialog say it is off | Notifications created while disabled are not sent later |
| Client secret expires | Medium | Delivery | Health check reports `unhealthy` | Deliveries fail until rotated |
| Outage of the Bot Framework key endpoint | Medium | Inbound | 24 hour key cache | New keys cannot be fetched; requests answer 401 |

## Final Compliance Report

| Rule | State |
|---|---|
| Tenant and organization scoping | Applied on both tables and all authenticated routes. Delivery selects the recipient's link by tenant and user and uses that link's organization. |
| No cross-module ORM relations; core `notifications` untouched | Met |
| Input validation with zod; routes export `openApi` | Met |
| Encryption of personal data | `display_name` encrypted |
| Optimistic locking | Confirm and disconnect enforce it; delivery rows exempt |
| i18n and design-system primitives | Five locales; shared UI components |
| Verification against a real Microsoft tenant | **Not done** |

## Changelog

- 2026-12-02: Test fixes. Removed the committed test signing key: inbound test trust now comes from a per-environment public JWKS file (`OM_CHANNEL_TEAMS_TEST_JWKS_PATH`); the outbound fake follows the push flag precedent, so all Teams integration specs run under the production-mode ephemeral runner. A disabled integration now turns off the bot route, linking, test message and delivery, with `enabled` in `/me` and `/setup` and UI hints. Removed `TEAMS_QUEUE_CONCURRENCY` (it never reached the worker). Hidden and unregistered types need an explicit override for Teams. `[internal]` prefixes on JWKS errors. `OM_CHANNEL_TEAMS_SERVICE_URL_HOSTS` documented in `.env.example`.
- 2026-12-02: Initial implementation of the `teams` notification channel (`@open-mercato/channel-teams`). Not verified against a real Microsoft tenant.
