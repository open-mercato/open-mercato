---
pr: 13130
spec: .ai/specs/2026-09-22-assisted-selling.md
---

## Assisted selling: conversation tables and staff open/list routes (#13130)

Run `yarn db:migrate`. The `assisted_selling` module adds four tables: `assisted_selling_threads`, `assisted_selling_participants`, `assisted_selling_messages` and `assisted_selling_proposals`. A second migration adds the encryption maps for message bodies, participant display names and proposal rejection reasons to every tenant and organization scope that already has active encryption maps. If a scope already has one of these maps, the migration appends only the missing fields and keeps fields that admins added. Its `down()` does nothing on purpose: deleting the maps by entity id would also remove maps seeded at tenant creation or edited by admins, and that would switch encryption off.

Two new routes are available: `GET /api/assisted_selling/threads` lists conversations in the caller's organizations, and `POST /api/assisted_selling/threads` lets staff open a conversation about a basket. Opening answers `409 assisted_selling_unavailable` while the store's mode is `off`, which is the default, so nothing changes for a store until an admin sets its mode to `rep`.

The module registers the DI key `assistedSellingPrivacyHandler` and the privacy class `assisted_selling.conversations`. The class supports export only for now; erasure follows in a later release.

Opening a thread emits `assisted_selling.thread.opened` and `assisted_selling.participant.joined`. When the request includes a non-blank opening message, it also emits `assisted_selling.message.posted`.

If your app replaces `cartService` with an implementation that lacks `getForOrganizations`, both routes still load, but opening a thread answers `503 cart_read_unavailable`.

No ACL change: the features used by these routes already exist, and no role sync is needed.
