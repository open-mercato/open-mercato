---
surface: Record Locks acquire, heartbeat, validate and conflict notification target-read authorization
classification: STABLE API authorization behavior
pr: 12984
waiver_by: pkarw
spec: .ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md
---

# Record-lock target-read authorization

**Status: Deprecation steps 1–3 waived by core-team member [@pkarw on PR #12984](https://github.com/open-mercato/open-mercato/pull/12984#issuecomment-7838919816). Steps 4–5 still apply.**

## Protected surface and qualifying argument

Previously, a caller with `record_locks.view` could acquire a lock and consult validation/conflict information for a target without permission to read that target. The lock-only acceptance itself exposes record existence, participants and potentially conflict history, and can obstruct authorized editors. A bridge retaining lock-only access, including behind a compatibility flag, would leave that same vulnerability reachable. The repair therefore requests a waiver of deprecation steps 1–3 only; steps 4–5 remain required.

The change removes only that authorization bypass: acquire and validate return the same generic 404 `record_not_found` for missing and unreadable targets, heartbeat does not renew an unreadable target, and queued notifications recheck the recipient at delivery. Tenant/organization boundaries, target coarse features and the canonical optional row-access provider all apply. Registered provider errors deny; absent optional providers retain ordinary scoped/coarse authorization. Existing legitimate host aliases and staff owner/manager access remain supported. Public route names, successful response schemas, lock tokens and stored record versions are unchanged; the OSS optimistic-lock floor remains enforced.

## Client migration

Clients must send an authenticated session authorized for both `record_locks.view` and the target's actual read policy in the selected tenant/organization. Staff self-service leave readers may access only their own member's request. Treat generic 404 as target unavailable, clear local presence state, stop renewal and avoid displaying cached conflict details. Never retry under a broader identity or infer existence from the denial. The platform widget degrades to ordinary save handling while preserving optimistic-write conflicts.

## Operator migration

Before rollout, audit custom roles/integrations using lock-only grants. Add only the intended target read grants, organization visibility and row-level access; revoke lock access where target access is unintended. Verify the supported business-rules sets, sync schedules and staff hosts with narrow owner/manager roles, cross-org actors and notification revocations. Restart/drain queued work with the repaired delivery authorizer; do not treat authorization at enqueue time as a delivery grant. Delivery rechecks row access and projects the actual current typed record separately for each recipient through the current canonical field provider. It never replaces current policy context with historical or formatted values. When that field provider governs the target, notifications show only the safe current scalar value and suppress the incoming/historical value as unavailable; they cannot safely establish permission to disclose historical values from a current-record projection. Hidden and complex fields are omitted. Historical labelled-only or nested-field payloads cannot be safely mapped to canonical field keys: when a field provider governs the target, their field details are suppressed rather than replayed raw. New payloads carry internal source field keys; clients continue to consume the same rendered change rows. Absent field providers keep the existing presentation. Operators should expect some pre-upgrade queued notifications to contain no change details.

No database rewrite, token rotation or stored-credential format change is required by this repair. Previously disclosed lock/conflict data cannot be recalled; review access/audit records under the incident response policy, especially for principals that formerly had only lock access. Keep the existing backport and human-QA requirements.

## Required human acknowledgment

A human listed in `.github/core-team.json` must personally comment or review on PR #12984 acknowledging the named surface, qualifying bridge argument and waiver of steps 1–3. Once that exists, record the member name and durable comment/review link here. Until then this PR remains changes-requested and is not merge-ready. An agent operating a core member's account cannot supply that acknowledgment.
