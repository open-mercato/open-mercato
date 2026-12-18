# Public send-as-user route lets callers forge CRM person and visibility hints

A user holding only `communication_channels.manage` can call `POST /api/communication_channels/send-as-user` with `channelMetadata: { crmPersonId: <any Person in the tenant>, crmVisibility: 'shared' }`. The hub persists those keys on the outbound `MessageChannelLink`, and the customers `link-channel-message-sent` subscriber trusts them: it creates a `CustomerInteraction` on that Person's timeline with the caller-chosen visibility. The caller never needed `customers.email.compose` or read access to the Person (confused deputy, CWE-441 / CWE-862).

## Reproduction

Test: `packages/core/src/modules/communication_channels/__tests__/send-as-user-crm-hints.route.test.ts` (`AC-1`). It posts to the route with `{ crmPersonId, crmVisibility: 'shared', fromName: 'Orders' }` and asserts the metadata handed to the `sendAsUser` facade is `{ fromName: 'Orders' }`.

Command recorded with `repro`: `cd packages/core && npx jest src/modules/communication_channels/__tests__/send-as-user-crm-hints.route.test.ts`

On origin/main the facade receives `crmPersonId` and `crmVisibility` unchanged, so they reach the persisted link.

## Root cause

`packages/core/src/modules/communication_channels/api/post/send-as-user/route.ts` validates `channelMetadata` as `z.record(z.string(), z.unknown())` and passes the body to `sendAsUser` as is. `lib/send-as-user.ts` (`omitHubOwnedMetadataKeys`) strips only the hub's own keys (`outboundAttachments`, `outboundRequiredPolicyIds`, `outboundPolicyContext`) and spreads the rest into `MessageChannelLink.channelMetadata`. `customers/lib/link-channel-message-handler.ts` then reads `crmPersonId` (only re-checked for tenant/org membership) and, for outbound links, `crmVisibility` (`resolveVisibility`). These hints are meant to be written only by the customers compose route (`customers/api/people/[id]/emails/route.ts`), which requires `customers.email.compose`, checks organization read access to the Person, and calls the facade in-process via DI. The HTTP route of the hub has no way to authorize them, yet forwards them. The same `crmPersonId` also seeds the outbound policy context (`send-as-user.ts` `metadataPersonId`), so a forged value also changes which Person the outbound policies evaluate.

## Blast radius

Searched: `grep -rn "crmPersonId\|crmVisibility"` and `grep -rn "channelMetadata"` over `packages/` (excluding tests/dist), and every caller of `sendAsUser` / `communicationChannelsSendAsUser`.

- `communication_channels/api/post/send-as-user/route.ts`: affected, the only HTTP entry point that accepts caller `channelMetadata` for an outbound link. Fixed here.
- `customers/api/people/[id]/emails/route.ts`: not affected, the legitimate writer; sets the hints itself from the authorized `personId` in-process.
- `messages/lib/composeSenderDelegation.ts`: not affected, never passes `channelMetadata`.
- `communication_channels/data/validators.ts` `channelMetadata` (inbound normalized message): not affected, built by provider adapters; no adapter (`packages/channel-*`) writes `crmPersonId`/`crmVisibility`, and `resolveVisibility` ignores `crmVisibility` on inbound.
- `communication_channels/api/post/test-seed/route.ts`: not affected, test-only seeding route.
- `communication_channels/commands/deliver-outbound-message.ts` reads `crmPersonId` for policy evaluation: fixed by the same change (the value can no longer come from the HTTP caller).
- `customers/lib/link-channel-message-handler.ts`: the subscriber trusts any persisted hint after a tenant/org check only. Defense-in-depth (authorizing the hint against the channel owner) is a wider change: follow-up.

##### AC-1: The HTTP send-as-user route does not forward CRM anchoring hints
- WHEN a caller posts to `/api/communication_channels/send-as-user` with `channelMetadata` containing `crmPersonId` and/or `crmVisibility`
- THEN those keys are dropped before the `sendAsUser` facade persists the link, and the other caller-supplied metadata keys are kept

## Follow-ups
- Customers link subscriber trusts persisted `crmPersonId`/`crmVisibility` hints without checking the sender may access the Person (defense-in-depth): https://github.com/open-mercato/open-mercato/issues/13193
