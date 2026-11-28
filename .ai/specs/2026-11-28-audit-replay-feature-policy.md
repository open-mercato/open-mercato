# Audit replay feature policy — #10694 / PR #10806

## Scope

Undo and redo must reauthorize original command permissions before claiming action logs or mutating data. This revision resolves the PR review without changing audit endpoints, tenant scoping, transaction lifecycles, or database schemas.

## Policy sources

- API dispatch and command snapshots share the existing method-metadata normalization implementation. Method metadata takes precedence over flat metadata; unrelated top-level module exports are not authorization policy.
- Registered command `requiredFeatures` declarations support historical actions and commands executed outside HTTP dispatch.
- Registered `authorizeReplay` hooks remain authoritative for historical/non-HTTP actions without a snapshot or static declaration. All four replay paths (undo/redo, atomic/non-atomic) await this hook before the feature check and source claim.
- Stored feature requirements remain additive to current declarations and must carry the trusted snapshot marker. A hook does not bypass a stored feature requirement.
- Unknown authorization still fails closed. Hook-only authorization is not persisted as an empty feature snapshot, so removal of the hook cannot silently authorize future replay.

## Migration & Backward Compatibility

No migration or change to the existing hook signature is required. Existing handlers with replay authorization continue to work. Handlers without a trusted snapshot must declare their features or implement the existing replay authorization hook; an explicitly feature-free command may declare an empty list. Logs with no trustworthy policy source remain unavailable rather than guessing their original permissions. The app dispatcher and create-app template import the same extracted normalization functions with unchanged dispatch behavior.

## Regression coverage

Added cases for authorized historical undo/redo through hooks and declarations, subsequent denial before claims/mutations, non-HTTP feature snapshots, flat metadata, method precedence, and explicitly empty method policies. Existing unknown-policy denial and feature revocation cases remain.

Tests and build execution are intentionally skipped at the user's request. Coverage described here is added source, not a passing execution result.
