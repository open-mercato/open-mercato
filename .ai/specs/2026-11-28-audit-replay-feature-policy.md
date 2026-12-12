# Audit replay feature policy — #10694 / PR #10806

## Scope

Undo and redo must reauthorize original command permissions before claiming action logs or mutating data. This revision resolves the PR review without changing audit endpoints, tenant scoping, transaction lifecycles, or database schemas.

## Policy sources

- API dispatch records the normalized feature policy on the exact request only after authorization succeeds; the command bus snapshots that trusted policy instead of independently matching the route. Method metadata takes precedence over flat metadata; unrelated top-level module exports are not authorization policy.
- Registered command `requiredFeatures` declarations support historical actions and commands executed outside HTTP dispatch. Shipped commands that predate request snapshots must declare their original route features (for example, `customers.tags.update` uses `customers.activities.manage`).
- Registered `authorizeReplay` hooks remain authoritative for historical/non-HTTP actions without a snapshot or static declaration. All four replay paths (undo/redo, atomic/non-atomic) await this hook before the feature check and source claim.
- Stored feature requirements remain additive to current declarations and must carry the trusted snapshot marker. A hook does not bypass a stored feature requirement.
- Unknown authorization still fails closed. Hook-only authorization is not persisted as an empty feature snapshot, so removal of the hook cannot silently authorize future replay.

## Migration & Backward Compatibility

No migration or change to the existing hook signature is required. Existing handlers with replay authorization continue to work. Historical logs use the registered command's declared features or replay authorization hook; an explicitly feature-free command may declare an empty list. Logs with no trustworthy policy source remain unavailable rather than guessing their original permissions. The app dispatcher and create-app template use the same normalized metadata and record policy only after the dispatcher authorization succeeds.

## Regression coverage

Added cases for authorized historical undo/redo through hooks and declarations, subsequent denial before claims/mutations, a pre-snapshot `customers.tags.update` log, exact-request policy capture, direct-request denial of route-policy inference, method precedence, and explicitly empty method policies. Existing unknown-policy denial and feature revocation cases remain.

The initial patch did not run tests at the author's request. See the latest follow-up below for current validation.

## 2026-11-29 review follow-up

Added explicit replay requirements for catalog, sales, customer CRUD, documents, checkout, scheduler, MFA removal, and example commands. Sales notes and addresses resolve feature requirements from their stored document kind. Historical commands outside this declared coverage remain fail-closed and require further policy inventory before claiming complete compatibility. Tests were not run for that patch at the author's request.

## 2026-12-11 review follow-up

Merged current `main` while retaining its dispatcher metadata, command write pin, transaction snapshot settings, and non-undoable MFA removal. Added historical replay declarations for communication channel deletion and thread reassignment, and for warranty claim and claim-line mutations, including the sales feature required by replacement orders.

Third-party authors upgrading an existing undoable command must provide a trusted policy for old logs: declare the original route's required features on the registered handler, or implement `authorizeReplay` if authorization depends on saved action data. Include every feature required by a multi-feature route. New executions snapshot the authorized route policy, but this does not repair old logs. If an old command had several routes with different requirements, use an action-aware hook or the conservative union. Never infer authorization from a caller-provided route path or log metadata. Test authorized historical undo and redo, then denial after feature revocation before any log claim.

The follow-up inventory now covers the remaining shipped `CommandHandler` declarations. Static route features are declared on their handlers. Commands with target-dependent authorization (customer labels, planner availability, and staff leave requests) recheck the saved action against current access in `authorizeReplay`. Commands whose original route had no staff RBAC feature declare an empty feature list; their existing route and domain ownership checks remain separate. An AST inventory regression catches future typed undoable handlers missing both a declaration and a replay hook. Unknown policies still fail closed.

Focused validation: shared command-bus and API metadata tests passed (61 tests), communication and warranty policy tests passed (105 tests), and shared typecheck passed. Core typecheck remains blocked by missing generated entity imports in a fresh worktree.
