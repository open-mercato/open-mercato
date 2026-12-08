# Notification action target mutation guards (#7674)

Status: Implemented, pending review and QA.

## Behavior

Before claiming a command-backed notification action, run the shared custom-route mutation guard for its target. Keep the recipient and tenant lookup, outer notification guard, and required-feature authorization. The target guard receives the authenticated scope, original request headers, the stored source ID, and the command input.

The registered action must identify the trusted guard kind for custom commands. The built-in staff leave and workflow completion commands use their known guard kinds and check the stored source type against that mapping. Every command action requires a stored source ID, including a declared create operation using a preassigned ID. Organization-bound actions require an authorized matching organization selection. The feature check, target guard and command use the notification's stored organization.

A refusal returns the guard's response status and body and leaves the notification pending. Accepted payload transformations reach the command with the stored source ID pinned. The atomic claim rejects changes to the previously checked notification type, organization, source, or action data. Target success callbacks run after the command succeeds. A failed command releases the existing provisional claim and skips the callbacks.

## Migration & Backward Compatibility

The command action endpoint keeps its URL and request shape. The service request context and registered action metadata gain optional fields. Existing staff and workflow notifications need no data changes.

The previous command dispatch behavior is a STABLE API contract. Dispatch without target validation is the vulnerability, so preserving that path through a bridge would leave it reachable. Command actions with unresolved targets return `notification_action_forbidden`. The upgrade notes cover affected clients and custom producers. A named maintainer must approve the Emergency Security Exception before merge.

## Verification

- In-process route and service coverage exercises guard denial, authorization ordering, wildcard grants, trusted source ID, request headers, payload updates, callbacks, retry, and concurrent execution.
- Service and in-process route coverage exercise registered guard metadata, unresolved targets, mismatched organization and source kind, and a grouped notification whose source changes after validation.
- The live API regression verifies that an existing record lock prevents a staff leave decision through either endpoint and that notification approval succeeds after release.

## Changelog

- 2026-11-27 — Apply target mutation guards before notification command dispatch.
- 2026-12-09 — Bind guard kinds and organization scope to the command target and include the guarded snapshot in the atomic action claim.
