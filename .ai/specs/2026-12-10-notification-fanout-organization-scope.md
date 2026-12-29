# Scope notification fan-out to the target organization

Role fan-out evaluates recipients in the selected tenant and organization before persisting a notification. User ACL overrides take precedence over ordinary role grants. Applicable ancestor and global grants remain eligible. The containerless role path uses the recipient’s home organization. The role path batches ACL reads across recipients.

## Migration & Backward Compatibility

With an organization in scope, feature fan-out now checks organization access by default. Scoped feature fan-out evaluates all candidates using batches of at most 200 users and persists notifications after authorization completes. Callers with intentionally tenant-wide content can pass `restrictRecipientsToOrganization: false`. Use the default organization check for organization-specific content. Existing notification call signatures and stored notification records are unchanged.

The installation status authorization and production configuration proposals from #12212 are deferred to a separate rollout. Existing status clients and production startup keep their current contracts. A future status rollout must move installation diagnostics to existing operators and provide a safe migration for tenant-scoped clients. A production rollout must document key provisioning, ordinary sign-in, and fallback policy before changing defaults.

## Verification

The PostgreSQL regressions check persisted recipients across tenant and organization boundaries, ancestor and global grants, containerless role fan-out, the default organization check and explicit tenant-wide feature fan-out. They assert the role authorization SQL statement count across multiple users and two ownership reads for a default feature fan-out with 204 candidates and two eligible recipients. The large fan-out also covers a scoped super-admin wildcard and a direct user ACL that overrides it. Feature-fan-out unit tests exercise explicit organization restriction and fail-closed paths.

## Changelog

- 2026-12-10 — Batched role recipient authorization and added PostgreSQL boundary coverage in #12212.
- 2026-12-11 — Batched scoped feature authorization and added coverage for delivery across the previous 200-candidate cutoff.
