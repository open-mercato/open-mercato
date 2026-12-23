# Notification action target mutation guards (#7674)

Status: Implemented, pending review and QA.

## Behavior

Keep the recipient and tenant lookup, outer notification guard, and required-feature authorization. Only the request holding the provisional notification claim can authorize the target, run its mutation guards, or dispatch the command. The target guard receives the authenticated organization scope, original request headers, stored source ID, and command input.

Built-in commands have known target kinds and require update guards. A rejected organization selection refuses all actions, including link actions, before notification guard validation or lookup. Custom actions can declare `mutationGuard` metadata on the server-registered action. Workflow quick completion uses the same visibility and ownership check as its own completion route, before target guards run.

Target authorization or validation failures release the provisional claim and suppress the command and after-success callbacks. The route preserves mutation guard responses, uses the stored source ID after payload transforms, and runs target callbacks after command success.

## Migration & Backward Compatibility

The command action endpoint keeps its URL and request shape. The service request context and registered action metadata gain optional fields. Existing staff and workflow notifications need no data changes.

The previous command dispatch behavior is a STABLE API contract. Dispatch without target validation is the vulnerability, so preserving that path through a bridge would leave it reachable. Command actions with unresolved targets return `notification_action_forbidden`. The upgrade notes cover affected clients and custom producers. A named maintainer must approve the Emergency Security Exception before merge.

## Verification

- In-process route and service coverage exercises guard denial, authorization ordering, wildcard grants, trusted source ID, request headers, payload updates, callbacks, retry, and concurrent execution.
- Service and in-process route coverage exercise registered guard metadata, legacy custom-create guards, unresolved targets, mismatched organization and source kind, rejected organization selections before link actions, and a grouped notification whose source changes after validation.
- The live API regression verifies that an existing record lock prevents a staff leave decision through either endpoint and that notification approval succeeds after release.

## Changelog

- 2026-11-27 — Apply target mutation guards before notification command dispatch.
- 2026-12-09 — Bind guard kinds and organization scope to the command target and include the guarded snapshot in the atomic action claim.
