---
surface: POST /api/communication_channels/send-as-user channelMetadata crmPersonId and crmVisibility keys
classification: STABLE API behavior
pr: 13194
spec: .ai/specs/2026-12-18-send-as-user-crm-metadata-hints/bug.md
---

## Send-as-user CRM anchoring hints (2026-12-18)

**Status: waiver of deprecation steps 1-3 requested; core-team acknowledgment pending. Steps 4-5 apply.**

### Protected surface and qualifying argument

The HTTP send-as-user route (`communication_channels.manage`) persisted caller-supplied `channelMetadata` verbatim. The customers `link-channel-message-sent` subscriber trusts `crmPersonId` (re-checked only for tenant/organization) and `crmVisibility`, so any holder of `communication_channels.manage` could anchor an email to any Person in the tenant with a chosen visibility, without `customers.email.compose` or access to that Person (CWE-441 / CWE-862). The same hint also chose the Person the outbound policies evaluated. Accepting the two keys from an HTTP caller is the vulnerability; a bridge, flag or opt-in that keeps accepting them keeps the hole open.

The change removes only that: the HTTP route drops `crmPersonId` and `crmVisibility`. Other keys, the route URL, the request and response schemas, and the in-process DI facade used by the Person-authorized customers compose route are unchanged.

### Client migration

Use `POST /api/customers/people/{id}/emails` to send an email anchored to a Person. Server-side callers of the `communicationChannelsSendAsUser` facade may still pass the hints after authorizing the Person themselves.

### Operator migration

No settings, data migration or restart. Previously stored links keep their metadata; review outbound `MessageChannelLink` rows carrying `crmPersonId` that did not come from the customers compose route if abuse is suspected.

### Required human acknowledgment

A human listed in `.github/core-team.json` must personally comment or review on PR #13194 acknowledging the named surface, the qualifying argument and the waiver of steps 1-3. Then record `waiver_by` and the comment link here. An agent operating a core member's account cannot supply that acknowledgment.
