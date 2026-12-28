---
pr: 13853
spec: .ai/specs/2026-09-22-assisted-selling.md
---

## Assisted selling: staff thread detail, join, leave, assign and messages (#13853)

No migration and no ACL change. Five staff routes are added under `/api/assisted_selling/threads/:id`:

- `GET /api/assisted_selling/threads/:id` returns the thread with its participants, messages and proposals. It requires `assisted_selling.threads.view` and `cart.proposals.view` in the thread's organization, because proposal lines carry the buyer's resolved unit prices. Each participant has a `displayLabel` that is never empty: the stored name, or "Guest", "Customer", "Team member" or "Former team member".
- `POST /api/assisted_selling/threads/:id/join`, `/leave` and `/assign` require `assisted_selling.threads.participate`. Joining answers `409 assisted_selling_unavailable` while the store's mode is `off` (the default) and `409 thread_closed` on a closed thread; the first rep to join an unassigned thread becomes its assignee. Leaving and assigning also work on a closed thread.
- `POST /api/assisted_selling/threads/:id/messages` requires `assisted_selling.messages.post`. Bodies are plain text, 1 to 2000 characters. A rep who has not joined is joined first, under the same mode check.

A staff open (`POST /api/assisted_selling/threads`) now assigns the opener to the new thread.

`assign` needs the thread version: send `updatedAt` in the body or the optimistic-lock header. A request without it answers `400 version_required`, and a stale version answers `409`. Another assignee must be an active staff user of the same tenant holding `assisted_selling.threads.participate` in the thread's organization; otherwise the route answers `400 invalid_assignee`.

Joining emits `assisted_selling.participant.joined`, leaving emits `assisted_selling.participant.left`, and posting emits `assisted_selling.message.posted` (after `assisted_selling.participant.joined` when the post joined the rep). Assigning writes an audit log entry and emits no event.

The list route (`GET /api/assisted_selling/threads`) now returns `assignedActorName: null` when the assignee's user account was deleted.

If your app replaces `cartService` with an implementation that lacks `getProposalCartPricedLines`, the detail route still answers, and each proposal carries `lines: []` and `linesAvailable: false`.
