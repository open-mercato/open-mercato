# Roll out installation monitoring and production key requirements

**Status**: Implementation under review (#12212)

## Scope

System and queue status report installation-wide runtime information. Require live installation superadmin authorization in addition to the route features. Production startup requires a configured tenant key source when tenant data encryption is enabled. Production autologin and plaintext fallback each require an explicit opt-in. Organization-scoped notification fan-out also verifies recipient access before persisting delivery rows.

## Migration & Backward Compatibility

- `GET /api/configs/system-status` and `GET /api/configs/queues-status` change stable authorization behavior. A tenant administrator's existing status features no longer suffice, and delegated credentials cannot substitute for an installation operator's interactive session. Keeping feature-only access would continue to expose installation-wide state across tenant boundaries. The emergency exception for these two reads requires a named core-team acknowledgment before merge.
- Move installation diagnostics to existing installation operators. For unattended probes use the deployment's own health and monitoring integration with its supported credentials. Keep tenant-admin accounts and credentials at tenant scope. Verify that a tenant administrator receives 403 and that a current interactive installation operator can still read both snapshots.
- Inventory production app and scaffolded-app deployments before updating. Keep existing key material for reads and configure a working key source, then verify startup and a representative encrypted read and write on a canary. Configuring a key source alone does not backfill previously plaintext rows. The [upgrade note](../../upgrade-notes/unreleased/2026-12-10-platform-operator-access.md) describes the environment settings.
- With an organization in scope, notification feature fan-out now checks organization access by default. Callers that intentionally deliver tenant-wide can explicitly set `restrictRecipientsToOrganization: false` for tenant-wide content. Role fan-out uses batched user and role ACL reads and continues to honor applicable ancestor and global grants. The containerless role path uses the recipient’s home organization.
- Replace autologin with ordinary sign-in for production. Review any deployment that intentionally uses plaintext fallback. The production environment default changes require a compatibility decision before rollout. The monitoring authorization exception does not cover these defaults.

## Verification

- Run the Configs integration cases for system status and queue status with an installation operator and confirm the tenant-admin refusal.
- For production startup, verify a canary with the existing key material and exercise missing-key refusal in an isolated configuration.
- Run the PostgreSQL notification recipient regression for both container paths, persisted recipient sets, and the role ACL statement count.
- Run the auth autologin and shared encryption policy tests for both the production defaults and explicit opt-ins.

## Changelog

- 2026-12-10 — Documented the operator handoff, production configuration prerequisites, and required compatibility decisions for #12212.
