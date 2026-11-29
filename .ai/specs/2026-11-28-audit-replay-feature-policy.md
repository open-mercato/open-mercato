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

Tests and build execution are intentionally skipped at the user's request. Coverage described here is added source, not a passing execution result.

## 2026-11-29 review follow-up

Added explicit replay requirements for catalog, sales, customer CRUD, documents, checkout, scheduler, MFA removal, and example commands. Sales notes and addresses resolve feature requirements from their stored document kind. Historical commands outside this declared coverage remain fail-closed and require further policy inventory before claiming complete compatibility. Tests were not run at the author's request.
