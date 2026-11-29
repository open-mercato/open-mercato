# Trusted shared mailbox sending

- Status: Proposed
- Issue: #7100
- Extends: `.ai/specs/2026-05-21-email-integration-foundation.md`

## TLDR

An in-process caller can authorize an employee to send through another employee's connected mailbox. Gmail can display the acting employee's name next to the connected mailbox address.

## Overview

A team can work an address such as `orders@` while the employee who connected it retains the OAuth grant. Open Mercato attributes the outgoing message to the employee who wrote it. The caller supplies the team membership policy. The broader department-mailbox proposal is tracked in #6293 and thread reassignment in #10270.

## Problem Statement

`sendAsUser` currently requires the channel owner to be the acting user, even when the caller has already confirmed access to a shared mailbox. The Gmail MIME converter accepts a display name, but the delivery pipeline does not supply one.

## Proposed Solution

- Accept an optional `SendAsUserOptions.authorizeNonOwner` callback as a fourth argument to `sendAsUser`. The existing DI registration exposes the same function. Call the policy only for a non-owner and pass the actor plus the resolved channel ID, owner ID, provider and channel type. Require an explicit `true` before continuing.
- Resolve the active tenant and organization from the actor, and resolve the channel in that scope before consulting the caller. Refuse an ownerless channel before any policy or write. Preserve the existing status and mutation checks.
- Preserve `channelMetadata.fromName` when preparing Gmail metadata. When composing the MIME From header at delivery, prefer an explicit display name, collapse line breaks and tabs, and escape quotes and backslashes. Keep the existing address resolution. Gmail uses the address from the owner's credentials, looks up the authenticated profile if the address is absent, and fails delivery if it cannot establish a valid mailbox address.

## Architecture

The in-process caller owns the membership check. The hub owns tenant and organization scope, channel mutation guards, composing and queuing. The compose command continues to record the actor as the sender. The delivery command resolves and refreshes credentials under the connected channel owner. For attachments, both the facade and delivery check read access as the message sender. Delivery reads that identity from the persisted message.

## Data Models

Existing `CommunicationChannel.userId`, `Message.senderUserId` and `MessageChannelLink.channelMetadata` carry the identities and display name. No migration or new entity is required.

## API Contracts

The direct send endpoint (`POST /api/communication_channels/send-as-user`), the Messages composer (`POST /api/messages` with a selected channel), and CRM person email (`POST /api/customers/people/{id}/emails`) call the facade without the options argument. All three continue to reject a different owner's channel with HTTP 403. The direct endpoint already accepts arbitrary channel metadata. Gmail treats `fromName` as display text and derives the address independently. Request and response schemas and the DI key are unchanged.

## Migration & Backward Compatibility

The fourth argument is optional and the existing `SendAsUserInput` and result types stay intact. Existing programmatic callers without a callback follow the existing owner-only path.

## Risks & Impact Review

| Risk | Mitigation |
| --- | --- |
| Untrusted requests try to grant sending authority | The authorization argument is supplied only by the in-process call site, after scoped lookup. Denied sends create no rows or queue job. |
| Credentials are written at tenant scope | Require a channel owner even when the caller supplies a policy. Keep the worker's existing channel-owner credential scope. |
| An attachment policy evaluates the wrong employee on retry | Revalidate using the persisted sender on every attempt. A denied attachment fails delivery. |
| A display name changes the mailbox address or adds headers | Collapse line breaks, escape quoted text, and assemble the From header with the credential address. |

## Implementation Plan

1. Add regression coverage for the owner-only default, policy opt-in, ownerless and out-of-scope channels, sender attribution, and all three existing HTTP entry points.
2. Add the programmatic policy and verify the delivery worker retains mailbox-owner credential scope and checks attachments as the actor.
3. Normalize Gmail display names and verify the actual outgoing MIME header, default behavior, and metadata round trip.
4. Record the shipped behavior in the capability spec and validate the affected packages and existing HTTP integration flows.

## Integration coverage

Extend `TC-CHANNEL-EMAIL-HUB-004.spec.ts` to verify that Messages and the direct send endpoint reject a non-owner, including when the JSON claims authorization. Extend `TC-CRM-EMAIL-001.spec.ts` with a caller who can compose email for the person and a channel owned by a different user in the same organization. Expect HTTP 403 and verify that no message was composed or queued. Create and clean up each test’s own channel, users and CRM fixtures.

The service and delivery suites should cover actor attribution, owner-scoped credentials, and attachment revalidation on retry. Verify with scoped PostgreSQL fixtures that a foreign tenant or organization is rejected before the policy runs or a message is written. Exercise the outgoing MIME header with stored credentials and with an authenticated profile lookup using a mocked Gmail client.

## 📝 Delta

### Capability: shared-mailbox-sending

#### ADDED Requirement: Authorize a programmatic send through a user-owned mailbox

The hub SHALL accept a non-owner send through a connected mailbox when the in-process policy approves the actor in the same tenant and organization. The actor is the message author and the mailbox owner supplies the credentials.

##### Scenario: A colleague replies for the shared mailbox

- WHEN the policy explicitly approves the actor and the scoped channel has an owner
- THEN the send is accepted and the actor is recorded as the author

#### ADDED Requirement: Preserve a named Gmail sender through delivery

Gmail SHALL use the per-message display name in the From header when supplied, keeping the mailbox credential address.

##### Scenario: An employee supplies a display name for a reply

- WHEN a message specifies `channelMetadata.fromName`
- THEN the Gmail message carries the normalized display name and the connected mailbox address

## Final Compliance Report

The proposed authorization option is additive and defaults closed. Existing scoped lookups, mutation guards, credential resolution and persisted message attribution remain the authority for their respective operations. The implementation must cover HTTP authorization and the delivery path before it ships.

## Changelog

- 2026-11-29 — Included CRM person email in the ownership contract and clarified the Gmail address lookup and planned coverage.
- 2026-11-21 — Proposed a per-call authorization policy and Gmail From display names for #7100.
