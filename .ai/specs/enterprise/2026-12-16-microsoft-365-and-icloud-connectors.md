# Enterprise Microsoft 365 and iCloud connectors

**Status:** Proposed

**Date:** 2026-12-16

## TLDR

Add independently enabled Microsoft 365 Calendar, iCloud Calendar, and iCloud Mail connectors in Enterprise provider packages. A Microsoft 365 Enterprise bundle links to the existing Graph Mail setup and adds a separately authorized calendar connection. Each connection shows its setup and sync status in the existing hubs and can be retried or disconnected independently.

## Overview

| Capability | Commercial workspace | Initial support |
| --- | --- | --- |
| Microsoft 365 Calendar | `@open-mercato/enterprise-channel-ms365-calendar` | Delegated work or school accounts, primary calendar, incremental import and eligible write-back |
| Microsoft 365 Mail and Calendar setup | `@open-mercato/enterprise-channel-ms365-suite` | Integration bundle linking the existing Mail adapter and the new Calendar adapter. The bundle tracks both capabilities independently. |
| iCloud Calendar | `@open-mercato/enterprise-channel-icloud-calendar` | App-specific password and one owned calendar per connection, polling and eligible write-back after provider verification |
| iCloud Mail | `@open-mercato/enterprise-channel-icloud-mail` | App-specific password, selected-folder IMAP polling, bounded history import, authenticated SMTP send |

This document gives all four capabilities a common connection and error model. Implementation ships in independent phases. Mail support in this design covers Microsoft 365 and iCloud. Future Enterprise mail providers can use the same Communication Channels adapter and admission contracts.

## Problem Statement

The Calendar Hub supports Google Calendar and defines a provider adapter boundary. Teams using Microsoft 365 or iCloud need a connection through the same workflow, including an explanation when consent, discovery, or the first sync fails. Mail users need to see which folders are checked, what was imported, and why an empty result or failure occurred.

## Prior spec drift

- **Extends** [Calendar Sync Hub and Google Calendar](../2026-11-19-calendar-sync-hub-google-calendar.md). The hub has provider registration, connect widgets, setup status, and a conformance suite. Its second-provider tests use fake profiles. Microsoft and Apple transport behavior needs independent verification.
- **Extends** [Microsoft 365 Graph email channel](../2026-09-04-ms365-graph-email-channel.md). `@open-mercato/channel-ms365` already owns the `ms365` provider, delegated Graph authentication, Inbox polling, history and MIME send. The Enterprise bundle links to that connector where installed and displays how to enable it where absent.
- **Extends** [Inbound email admission providers](../2026-11-30-inbound-email-admission-providers.md). Provider transport supplies a message to the existing admission flow. [Issue #12763](https://github.com/open-mercato/open-mercato/issues/12763) tracks opt-in delivery to Messages with Customers disabled.

## Proposed Solution

An admin enables the provider in Integrations and sees the prerequisites, available capabilities, and health check result. A user connects a calendar in Calendar Hub or a mailbox in Communication Channels. Connecting an account records the authorized remote identity, starts setup, and exposes what is pending. Users select the applicable calendar or mail folders before enabling sync. Mail ingestion follows the configured admission policy. Health distinguishes configuration, account authorization, remote read access, and write eligibility. A health check can run before the first sync and leaves provider data untouched.

## Delta

| Kind | Requirement | Scenario |
| --- | --- | --- |
| ADDED | Enterprise provider discovery | WHEN the Enterprise runtime, provider, integration, and actor permissions are enabled, THEN the corresponding setup appears in the correct hub. |
| ADDED | Independently authorized capabilities | WHEN a user already has an Outlook mailbox and enables Microsoft 365 Calendar, THEN the calendar consent flow creates its own connection and the mailbox continues using its original grant. |
| ADDED | Credential-based calendar setup | WHEN a permitted user supplies an iCloud app-specific password, THEN the setup discovers eligible calendars, records the chosen collection, and reports a terminal error with a retry or reconnect action on failure. |
| ADDED | Calendar sync | WHEN an eligible source completes initial import, THEN the Calendar Hub displays imported events and lets the user run an incremental sync. Eligible linked events can sync back under the configured notification and privacy settings. |
| ADDED | iCloud Mail transport | WHEN a selected folder receives an eligible message, THEN Communication Channels delivers it once through the configured admission path. A send or import failure names the failed operation and provides the appropriate recovery action. |
| ADDED | Scoped connection recovery | WHEN a grant is revoked, a cursor expires, or a worker misses its deadline, THEN the hub displays the corresponding failure or recovery state and retains the last successful sync time. |

## Architecture

Each workspace declares `private: true`, `license: "SEE LICENSE IN LICENSE.md"`, restricted `publishConfig.access`, Enterprise edition metadata and a package license. Register packages in the Enterprise catalog and supported app presets, with runtime discovery and execution gated on `OM_ENABLE_ENTERPRISE_MODULES=true` plus scoped integration state. Runtime gates cover workers and direct API requests. The suite links to the independently registered Mail integration through an Enterprise setup widget. The widget resolves Mail availability using the current Integrations catalog and links to its existing setup. The Mail integration keeps its current bundle and credential configuration. The suite owns setup navigation only. The Community application can boot and use the existing Microsoft 365 and generic IMAP connectors independently of Enterprise packages.

Calendar providers register a calendar-only `ChannelAdapter` for account lifecycle and a `CalendarProviderAdapter` for transport and normalization. Provider modules contribute connect widgets through `calendar_sync:providers:connect`. Calendar Hub owns linking, progress, reconciliation, and privacy. Mail providers implement the Communication Channels adapter contract. Reuse IMAP/SMTP authentication, parsing, polling, history and threading through existing shared primitives where available. Any extraction from the generic connector preserves its exports and registration. The transport delivers to the existing provider-neutral admission interface, and module consumers subscribe through existing scoped events. CRM is an optional calendar linking target and an optional mail consumer.

### Microsoft 365 Calendar and Mail

Use Graph v1.0 and delegated Entra authorization code with PKCE. Bind callback state to the initiating user, tenant, organization, and provider. Restrict Entra tenants to the Integration configuration, verify tenant and subject on reconnect, and bind refresh tokens to the issuing client. Request `offline_access` for background sync and calendar write grants only for the calendar capability. A read-only release may use `Calendars.Read` after the hub exposes an enforceable read-only state. Mail retains its existing scopes and callbacks. [Microsoft authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) · [Microsoft Graph permissions](https://learn.microsoft.com/en-us/graph/permissions-reference)

Poll the primary calendar through bounded `calendarView/delta` windows. Use immutable Graph event IDs and bind each continuation to its mailbox, window, and provider. Advance the cursor only after its changes are durable. An expired cursor starts a reconciliation scan. Calendar Hub horizon rotation opens a new bounded baseline for the new window. An out-of-window removal expires the projection for that window. Confirm provider deletion before propagating a cancellation into a linked record. Use a stable Graph `transactionId` for create retries. Persist the provider revision and gate update or delete on a proven conflict check. [Calendar delta](https://learn.microsoft.com/en-us/graph/api/event-delta?view=graph-rest-1.0) · [Immutable IDs](https://learn.microsoft.com/en-us/graph/outlook-immutable-id) · [Graph event model](https://learn.microsoft.com/en-us/graph/api/resources/event?view=graph-rest-1.0)

Graph sends invitations on event creation with attendees. Require explicit permission for attendee notifications on operations that send mail. With notifications off or uncertain provider behavior, block the operation and explain it before any outbound request. Apply the same rule to edits and cancellations based on verified provider semantics. Polling is the initial sync mechanism. Graph subscriptions, Teams meeting generation, shared calendars, and personal Microsoft accounts are separate release candidates. [Graph event creation](https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-1.0)

### iCloud Calendar and Mail

Ask users to enable Apple Account two-factor authentication and create a distinct app-specific password for each connection. Store it in the scoped credential store and display instructions for revocation in Apple Account settings. Apple Account authorization for approved apps can be evaluated once availability and scope for Open Mercato are verified. [Apple app-specific passwords](https://support.apple.com/en-us/102654)

For mail, use Apple's fixed IMAP endpoint on port 993 and authenticated SMTP on port 587 with TLS. Identify the selected folders through the existing inbound source interface. Use the existing IMAP UID and UIDVALIDITY checkpoint. When UIDVALIDITY changes, rescan a bounded overlap since the last durable checkpoint and deduplicate replays. Surface a history gap when the available overlap cannot establish continuity. Advance across definitively skipped messages and preserve the cursor on retryable failures. Offer bounded history import using the same scope and admission policy as polling. Verify send identity against the configured account and report provider rejection. An ambiguous send outcome shows a delivery-status-unknown error. Suppress automatic retry until there is authoritative evidence of acceptance or failure. [Apple Mail server settings](https://support.apple.com/en-us/102525)

For calendar, use HTTPS CalDAV discovery from a provider-owned, verified Apple service origin. Discover the authenticated principal, calendar home, then eligible collections. Follow restricted provider URLs and validate each hop before attaching credentials. Validate actual Apple discovery and collection privileges with disposable accounts before shipping. Prefer a server-advertised sync token and persist it after durable application. Use bounded calendar-query reconciliation with ETags when tokens are unavailable or invalid. Infer deletion only where a complete, authoritative result covers that resource. Gate writes on collection rights and use conditional requests to preserve concurrent provider edits. Verify attendee scheduling effects before enabling any write that can notify an attendee. Enable conditional delete or cancel only after the hub propagates an optional expected revision from the persisted event link to the adapter and the provider enforces it. [Apple iCloud security overview](https://support.apple.com/en-us/102651) · [CalDAV discovery](https://www.rfc-editor.org/rfc/rfc6764) · [CalDAV](https://www.rfc-editor.org/rfc/rfc4791) · [WebDAV collection sync](https://www.rfc-editor.org/rfc/rfc6578) · [CalDAV scheduling](https://www.rfc-editor.org/rfc/rfc6638)

### Calendar normalization and recovery

Both calendar adapters normalize all-day dates with an exclusive end, time zones, recurrence identity, exceptions, cancellation, privacy and availability through the existing provider contract. Keep a stable series plus occurrence key across edits, including a moved exception. Preserve privacy when projecting to the hub. An unsupported event remains visible within its permissions with an explanation if it cannot be written back. On conflicts, refresh provider state and surface the conflict for resolution before retrying. [iCalendar format](https://www.rfc-editor.org/rfc/rfc5545)

## Data Models

Reuse scoped channel credentials, Calendar Hub connection and link records, and provider cursor storage. The existing tenant, organization and connection IDs scope every read, job, and mutation. Store remote account and source identifiers in the current connection metadata. Use versioned provider cursors for Graph continuation and window, CalDAV sync token or reconciliation checkpoint, and IMAP folder checkpoint. Treat remote continuation data and connection secrets as sensitive. Use existing credential encryption and encrypted entity queries where applicable. OAuth tokens, app-specific passwords, provider URLs carrying opaque cursors, and raw provider payloads stay out of responses and diagnostics.

The design needs no new entity or migration. Source selection and connection settings use existing mutation guards and optimistic locking where a versioned record is editable. Workers serialize checkpoints by scoped connection and source, and re-check the connection generation before applying a response to a reconfigured or disconnected connection.

## API Contracts

Reuse the existing endpoints with additive, provider-neutral capability data. Calendar adapters with automatic source selection retain `resolvePrimaryCalendar`. For a provider that requires a choice, add an optional source-discovery method and an `awaiting_selection` setup state. Return scoped opaque source IDs with allowed operations. A guarded source-selection mutation revalidates the setup revision, owner, provider enablement and source privilege, then activates the connection and queues initial sync. Keep existing status and error codes stable and map new ones to localized messages.

| Existing API family | Contract and affected behavior |
| --- | --- |
| Integrations Hub detail, credentials, enable and health | Scoped user-visible setup instructions, separate per-capability results, read-only health probes and retry guidance |
| `/api/communication_channels/oauth/{provider}/initiate`, `callback`, `status` | Microsoft Calendar consent and scoped connection setup. Microsoft Mail keeps its existing OAuth contract. |
| `/api/communication_channels/channels/connect/credentials` | iCloud credential validation and setup. Apply calendar connect permission and provider enablement checks before accepting calendar secrets, with parity to OAuth. |
| `/api/calendar_sync/providers`, `setups`, `setups/retry`, `connections`, `connections/run` | List sources and capabilities, track setup result, and submit or retry a bounded manual sync. Add source selection under the setups API for adapters that require it. |
| `/api/calendar_sync/events`, `events/{id}`, `events/{id}/promote`, `interactions/{interactionId}/link`, `settings` | Reuse projections, optional CRM linking and existing sync controls. Enforce supported operations and notification policy server-side. |
| `/api/communication_channels/channels/{id}`, `health`, `inbound-sources`, `poll-now`, `import-history`, `test-send`, `visibility`, `set-primary`, `/me/channels` and `/send-as-user` | Gate mailbox operations by owner and feature, distinguish admission from transport status, and keep source selection and send results scoped. |

Keep a bounded deadline for setup and provider I/O. Invalid grants require reconnect. Misconfigured integrations link to the applicable admin setting. Temporary network or throttling failures retry with bounded backoff and provider retry hints. Expired setup jobs move to a recoverable failed state with a retry action. Retry and disconnect affect only the targeted connection and reject stale responses. Use the shared error reporting and locale mechanisms.

## UI/UX

Reuse the Integration credentials and Health tabs, Calendar Hub connection cards, and Communication Channels mailbox page. Calendar cards show the selected source, supported write behavior, current setup or sync state, and last success. Mail shows selected sources and a scoped summary of checked, admitted, skipped, and failed messages where available. An empty successful fetch and a successful fetch with admission skips have distinct copy. Reuse existing status, error, form, and mutation components.

- Microsoft setup names the Entra redirect URI and the consent required by each capability. Connecting Calendar keeps the Mail connection independent.
- iCloud setup names two-factor authentication and the app-specific password. Fixed mail server settings appear as help text. The user selects an eligible calendar or folders before sync.
- A failed connection shows the operation and the next action together, such as **Reconnect** for revoked authorization or **Retry setup** for transient discovery failure.
- If an event write would send invitations without permission, the editor explains the provider behavior before the user saves or retries.

Provider widgets and localized help text supply the UI additions. Existing route, layout, and server/client boundaries cover the flow. [Current Hub and mailbox QA evidence](https://github.com/open-mercato/open-mercato/pull/12649#issuecomment-7771081267)

[Illustrative setup and reconnect mockup](assets/microsoft-365-and-icloud-connectors/mockup-01-provider-setup.html)

![Proposed calendar sign-in options and iCloud Mail reconnect state](assets/microsoft-365-and-icloud-connectors/mockup-01-provider-setup.png)

## Edge Cases & Failure Scenarios

| Failure | Required behavior |
| --- | --- |
| Account changed during reconnect | Compare verified remote identity, keep the current connection and prompt the user to create a separate one if appropriate. |
| Remote calendar removed or permission lost | Stop sync for that source, show a specific access error, and retain existing records until the user resolves the source or retention policy applies. |
| Provider cancels, moves or excludes an event from a window | Apply cancellation only after verifying its meaning and ownership. Reconcile or expire the source projection for a window change. |
| Checkpoint invalidated or import partly fails | Resume the durable page or rebuild in a bounded window. Keep prior data during incomplete scans and deduplicate replays. |
| Expired or revoked credential | Pause the connection and provide the relevant reconnect instructions. |
| Customers disabled | Mail setup, transport, and health continue. Inbox delivery for first-contact mail depends on a configured admission destination. Full selected-source delivery is tracked in #12763. |
| Integration disabled or Enterprise entitlement removed | Halt jobs, probes and provider calls. Preserve records under existing retention rules. Resume through the normal connection flow once eligible. |

## Risks & Impact Review

| Severity | Area and scenario | Mitigation and residual risk |
| --- | --- | --- |
| High | Calendar writes could send unexpected invitations, cancellations or responses. | Gate writes before the provider call and validate exact semantics in disposable accounts. Unproven write modes stay disabled. |
| High | A compromised discovery or continuation URL could disclose a credential or access a foreign source. | Scope all connections and enforce provider-owned origins, TLS, bounded redirects and safe protocol parsing. Provider endpoint changes can temporarily interrupt sync. |
| High | A partial scan could delete valid calendar events or skip mail. | Commit cursors after durable application, reconcile scoped tombstones, and test resets and replay against the database. Large remote accounts may take multiple runs. |
| Medium | Users might interpret zero admitted messages as a failed mailbox connection. | Report source, admission and transport status separately with privacy-safe counts. Pre-existing paths may have limited historical diagnostics. |
| Medium | An existing Outlook mailbox might be offered twice in the suite. | Resolve one canonical `ms365` connection, preserve its settings and use its installed capability from the suite. |
| Medium | Apple deployment behavior may differ across accounts. | Verify discovery, source privileges, recurrence and authentication in disposable Apple accounts. Evidence gates iCloud Calendar release independently of iCloud Mail. |

## Migration and Backward Compatibility

Existing Microsoft 365 Mail, Gmail, Google Calendar, and generic IMAP integrations retain their IDs, routes, grants, defaults and data. Enabling the suite uses the existing Microsoft Mail connection and requests new calendar consent. Respect the current duplicate-mailbox guard for iCloud accounts already connected through generic IMAP and direct owners to that connection or an explicit reconnect. Disabling a commercial provider stops future jobs and preserves existing projections under current retention policy. Disconnect deletes or revokes the relevant local grant under existing lifecycle rules and provides provider-side revocation guidance where required. Importing mail into Messages without Customers is an explicitly selected source policy covered by [#12763](https://github.com/open-mercato/open-mercato/issues/12763).

## Resolved assumptions (autonomous defaults)

| Question | Decision | Rationale |
| --- | --- | --- |
| One design or multiple specs? | One requested design with separate packages, implementation stages and release gates. | Teams can ship each connector independently while implementing one consistent setup and diagnostic contract. |
| How does Microsoft Mail fit the Enterprise offering? | The commercial suite composes the existing Graph Mail adapter and the new calendar adapter. | Existing mail users keep their current grants and one ingestion path. |
| What calendar scope ships first? | Primary work or school calendar for Graph, and a verified owned collection for iCloud. Polling ships first, with writes enabled per proven operation. | This limits required consent and makes write behavior verifiable. |
| What happens to unrelated inbound email? | Existing admission policy applies. A selected-source Messages mode can adopt #12763 once available. | Users retain control over which mail enters Open Mercato. |

## Phasing and Implementation Plan

1. **Foundation.** Add restricted workspace metadata, provider discovery gates, capability-aware setup guidance and bounded failure states. Prove Community boot, Enterprise gating, and existing Google and mail compatibility. Verify feature parity between calendar OAuth and credential connect.
2. **Microsoft 365.** Register the Graph calendar provider and the commercial suite. Ship delegated calendar consent and primary-calendar polling, then enable verified write operations. Cover the existing Mail grant, independent disconnect and the invitation gate.
3. **iCloud Mail.** Register the dedicated IMAP/SMTP connector, verify setup, source selection, folder polling, history, send and error messages. Show admission and first-sync outcomes across Communication Channels.
4. **iCloud Calendar.** Register authenticated discovery and sync using the verified CalDAV sequence. Prove a bounded reconciliation and conditional writes before enabling outbound operations.
5. **Archive.** Record completed provider capabilities and evidence, update package and setup documentation, and archive this design after the shipped scope is reflected in implementation specs.

### Integration coverage

| Surface | Required coverage |
| --- | --- |
| Installation and Integrations | Package discovery and preset boot with Enterprise off and on, provider integration off and on, denied actors, separate capability health and rollback. Run `yarn generate` for registration changes. |
| OAuth, credential connect, setup and retry | Calendar-only permission and tenant/organization isolation, consent denial, wrong account reconnect, credential revocation, provider errors, expired job, Retry setup, and disconnect isolation. |
| Calendar API and hub | Catalog and source selection, events list and detail, manual sync, import, editor and CRM link/promotion when CRM is installed. Exercise inbound and outbound, attendee notification guard, stale update, recurring exceptions, all-day dates, DST, and privacy. |
| Provider transport | Run `runCalendarProviderConformanceSuite` against both real adapters with deterministic HTTP fixtures. Make conformance capability-aware so each enabled write operation is exercised and Google retains its existing write coverage. Use real database Testcontainers for checkpoint and replay coverage. Cover Graph immutable IDs, delta page failure and removal semantics, CalDAV ETags, discovery, restricted redirects, token expiry and reconciliation. |
| Mailbox API and UI | Owner and organization guards, source selection, primary/send routes, independent Mail grant, polling, history, delivery and deduplication, SMTP rejection, ambiguous send, successful-empty vs rejected mail, and revoked credentials. Use deterministic Graph and IMAP/SMTP fixtures. |
| Inbox admission | Characterize default CRM admission and ensure transport and health work with Customers disabled. When #12763 is available, prove opted-in first-contact delivery to authorized Messages users with Customers disabled and a single scoped consumer event. |
| Provider acceptance | Use disposable provider accounts to establish real Microsoft invitation and revision behavior and Apple discovery, collection rights, revocation, and SMTP behavior. CI uses synthetic fixtures. Record provider-only release gates and evidence before enabling the affected capability. |

Use fixture-owned accounts and records with teardown. Keep credentials, personal mail, and real invitations out of CI artifacts. [Integration test policy](../../qa/AGENTS.md)

## Final Compliance Report

The design uses provider workspaces and the current adapter, credential, policy, event, and UI boundaries. Its implementation changes are additive. No implementation or live-provider acceptance is included in this design commit. Real provider behavior and the Inbox admission dependency have explicit phase gates.

## Changelog

- 2026-12-16 — Proposed Microsoft 365 and iCloud Enterprise connector packages, setup, sync, recovery, release gates, and integration coverage.
