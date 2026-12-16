# Calendar Hub provider setup

Proposed · 2026-12-15 · Pre-merge amendment to [calendar sync](2026-11-19-calendar-sync-hub-google-calendar.md) for [#12649 at 43a87d8](https://github.com/open-mercato/open-mercato/pull/12649).

## TLDR

In **Profile → Calendar Hub**, choose **Connect calendar → Google Workspace → Continue with Google**. Return to the same page to see the primary Google Calendar, adjust privacy or resolve setup. A user can do this without a Gmail mailbox.

[Proposed interactive mockups](../prototypes/discovery/calendar-hub/revision-001/index.html) · [Walkthrough](../prototypes/discovery/calendar-hub/revision-001/README.md). Download the HTML and open locally. Approval pending.

## Overview and problem statement

At the reviewed revision, CalendarConnectionsSettings sends first-time and expired accounts to My communication channels. The provider injects its consent dialog there. This splits a single task across two pages and makes it easy to mistake Gmail access for calendar access. Moving only the empty-state button would strand returning users.

## Proposed solution

| Surface | User action and result |
| --- | --- |
| CRM calendar | Link Connect calendar to the hub for eligible users. With an active connection, show Calendar connected and queue incremental sync with Sync now using the same default connection as the event editor. Preserve schedule filters when navigating back. |
| Profile · Calendar Hub | Keep /backend/profile/calendar-sync. Show connected accounts first, then available providers. Keep Connect calendar available after first success. |
| Provider selection | One row per eligible provider, with suite, product and availability. Google Workspace includes Google Calendar. Another installed suite renders through the same contract. Never advertise uninstalled providers. |
| Consent | Explain primary calendar, read and write effects, sharing default and separate email access. Cancel leaves data unchanged. Continue opens provider consent. |
| Return | Refresh authoritative setup and connection lists. Show Finishing setup until provisioning completes. Bound polling to 30 seconds, then offer Refresh. Denial offers Try again without creating a row. |
| Account | Show suite, calendar identity, status, last sync and notification health. Preserve Sync now, confirmed Full resync, sharing, activity type, push and notification defaults, privacy warnings and failure counts. |
| Recovery | Retry setup for transient provisioning failures. For missing organization, explain how to select a home organization before retry. For expired grants offer Reconnect on the exact account. Disable sync while paused or unauthorized. |
| Communication Channels | Keep messaging and Gmail setup. Remove calendar provider actions and calendar-only rows from this presentation. Offer a single Calendar Hub link for existing users. |
| Organization | Keep /backend/calendar-sync/settings for policy. Missing provider configuration shows Contact your administrator, with an integration link only for authorized admins. |

Use Page, PageBody, Card, Button, StatusBadge, Alert, LoadingMessage, ErrorMessage and Dialog from the backend UI kit. Collapse action rows on phones. Localize all copy in the five PR locales. Announce status updates, restore trigger focus and support Escape and Cmd/Ctrl+Enter. Distinguish loading, fetch failure with Retry, no installed providers and no accounts.

## Architecture

1. In calendar_sync use listCalendarProviderAdapters() as the catalog source. Join by providerKey with enabled integration metadata and the OAuth adapter. Keep suite labels, icons, scopes and configuration lookup in provider packages. Exclude disabled offerings but retain previously connected accounts with unavailable status.
2. Replace the calendar provider's registration at profile:communication-channels:connect with a provider action at a new calendar_sync:providers:connect injection spot, scoped to the selected key. Reuse its consent widget and useConnectChannel. Supply a constant hub returnUrl. Use the same action for recovery. Retain the generic channel spot for messaging providers. Filter calendar-only providers via declared metadata at the presentation boundary. Core must work with calendar-sync absent.
3. Keep the existing OAuth channel, encrypted credentials, lifecycle subscribers, workers and cleanup. Do not fork OAuth or introduce a suite-wide grant. A Gmail connection grants no calendar rights. Before merge verify the same provider subject reuses its channel. Bind reconnect intent server-side to the owned channel and reject a different provider subject before persistence. Never match by display email alone.
4. Refresh both lists after return, grouping by channelId. Prefer a provisioned row over stale setup state. Keep each externalCalendarId distinct. Use the current owner-scoped disconnect command behind a confirmed hub action. Stop future sync and preserve CRM interactions. Never disconnect sibling mailboxes. Verify cleanup retry on remote failure.

## Data models and API contracts

No new persisted model or schema change proposed. Provider → authorized account (channelId) → calendar connection (id, externalCalendarId). Use the existing primary calendar scope. No multi-calendar picker, additional adapter, event editor redesign or sync algorithm changes.

| Contract | Expected behavior |
| --- | --- |
| Proposed GET /api/calendar_sync/providers | Require calendar_sync.connect. Return items with providerKey, suiteLabelKey, labelKey and availability (ready, setup_required or forbidden). Never return credentials. Empty list is valid. |
| POST /api/communication_channels/oauth/[provider]/initiate and GET callback | Preserve communication_channels.connect_user_channel and existing state validation. Require calendar_sync.connect additionally for calendar providers through provider policy. Extend initiate with optional reconnectChannelId bound to state if needed. Validate owner, tenant, organization and provider on both legs. Preserve messaging defaults. |
| GET /api/calendar_sync/{connections,setups} | Keep existing payloads and redaction. Scope by authenticated owner and tenant with applicable organization checks. The CRM calendar uses `connections?scope=organization` to list only the organization its sync actions can modify. Never infer success from URL parameters. |
| POST /api/calendar_sync/{setups/retry,connections/run} and PUT /api/calendar_sync/connections | Preserve channelId retry, id and mode for sync, and current preferences payload. Use shared apiCall helpers, guarded mutations and conflict handling with each available updatedAt. |
| DELETE /api/communication_channels/channels/[id] | Reuse the channel deletion path with both permissions and ownership checks. Confirm account identity and explain retained records. |

Users missing the channel permission see a disabled authorization action with an access explanation. Never silently grant messaging rights. calendar_sync.view alone cannot manage accounts. calendar_sync.configure controls organization settings independently. Validate new inputs with zod and document routes with OpenAPI.

## Migration & backward compatibility

Retain profile URLs, feature IDs, provider keys, callback URLs and stored channel IDs. Existing accounts appear without reauthorization unless grants have expired. Keep pending callbacks returning to the former page usable via the hub link. Roll back by restoring the previous widget registration and channel presentation together. No data rewrite.

## Implementation and integration coverage

Ship in #12649 before merge. Recheck its head first.

1. Add provider metadata, catalog and policy tests. With isolated tenants, test empty, disabled, misconfigured and ready catalogs, separate connect permissions, direct initiate denial, callback cancellation, replay, wrong subject, wrong owner and organization switch. Test duplicate callbacks produce one connection.
2. Move the widget, navigation and recovery together. Playwright with fake provider fixtures covers first connect without Gmail, second account, denied consent, slow setup, reload, missing organization, retry, expired grant and reconnect. Verify keyboard and narrow layouts. Check no duplicate entry in Channels and uninterrupted Gmail setup.
3. Exercise both list routes, preference save, paused run rejection, incremental and full run, confirmed disconnect and cleanup retry. Assert other accounts and promoted CRM records survive. Verify organization settings permissions and existing redacted event tests. Create fixtures per test and clean them in finally. Require real provider smoke evidence before release.
4. The Google Calendar credentials form explains which API to enable and which OAuth redirect URI to register. If calendar discovery records an error, the account card shows localized guidance and a retry action before the attempt limit is reached. The Calendar Hub component test covers a failure after the first attempt, and the Google provider tests distinguish a disabled API from other forbidden responses.
5. Discovery and sync workers read a user-owned OAuth grant through the channel's credential reference. Test that they can read the referenced grant, require reconnection when it is missing, and preserve provider-scoped credential lookup for tenant-wide channels.
6. The CRM event editor renders the Calendar sync controls for meetings and events. After the CRM save returns an interaction ID, the editor applies the selected calendar intent to that interaction. Verify the header action and the create-to-provider flow.

## Risks & impact review

| Severity and area | Failure | Mitigation | Residual risk |
| --- | --- | --- | --- |
| High · account identity | Reconnect replaces another account | Bind subject and owner before write | Changed provider identity requires fresh setup |
| Medium · navigation | Hidden entry strands an existing account | Keep hub link and unavailable rows | Old screenshots need refreshing |
| Medium · provisioning | Callback precedes worker | Bounded refresh and idempotent retry | Worker outage delays sync |

## Final compliance report

Design only. The prototype simulates provider responses. Implementation must verify permission checks, provider registration, rollback and the integration matrix above. No runtime or public contract changes in this document PR.

## Changelog

- 2026-12-15 — Proposed provider selection and account recovery in Calendar Hub.
- 2026-12-16 — Implemented in PR #12649: calendar provider catalog (`GET /api/calendar_sync/providers`), provider connect UMES spot (`calendar_sync:providers:connect`), OAuth policy + subject-bound reconnect in `communication_channels`, Calendar Hub setup/recovery/disconnect UX, UMES entry widgets for CRM calendar header and Communication Channels notice, 5-locale i18n, and unit + Playwright coverage.
