---
issue: 13873
---

## Communication channels system user reservation and technical-sender isolation (#13873)

Inbound channel messages now resolve only a non-human (`kind IN ('service', 'agent')`) `users` row for `system+communication_channels@<tenantId>.local`, provisioned server-side (`kind = 'service'`, `password_hash = null`, `is_confirmed = false`, `organization_id = null`) during tenant setup and on first inbound ingest. Human accounts can no longer claim reserved internal addresses (`*@<tenantId>.local`, `*@<uuid>.local`, `system@*.local`, `system+*@*.local`, `*@agent.internal`, `*@*.agent.internal`) through admin user creation/updates, self-service profile updates, SCIM provisioning/patching, or SSO domain configuration and sign-in.

In the `messages` module, technical senders on external/channel messages (including the sentinel UUID, `cc:`-keyed inbound messages, and messages linked via inbound `message_channel_links`) no longer receive author-side access: they cannot read, list (`sent`/`drafts`/`all`), edit drafts, read or manage attachments, preview/forward, confirm, read audit snapshots, view search hits, delete messages or conversations globally, or be auto-added as reply recipients on colleagues' channel replies. `resolveExecutionPrincipalUserId` in `auth` likewise requires `kind IN ('service', 'agent')`.

**Users.** No change for normal email addresses. Attempts to set an account email to a reserved internal system address (such as `system+communication_channels@<tenantId>.local` or `*@agent.internal`) now return `400` (`auth.users.errors.emailReserved` / `sso.errors.domain.reserved`).

**Module authors.** `resolveCommunicationChannelsSystemUserId(em, tenantId, fallbackId?, options?)` ignores `kind = 'human'` rows and accepts an optional `{ ensure?: boolean }` fourth argument to provision the per-tenant `kind = 'service'` user on demand. `communication_channels` now registers two optional DI helpers consumed by `messages`: `communicationChannelsBuildInboundMessagePredicate` and `communicationChannelsIsInboundMessage`.

**Operators.** No database migration is required. Because this release refuses to adopt existing `kind = 'human'` rows occupying reserved system addresses, audit existing tenants after upgrading:

1. **Check for human users occupying `system+communication_channels@<tenantId>.local` or reserved internal addresses** (run via `psql` or an application script using `lookupHashCandidates` for encrypted `email` values):

   ```sql
   -- Unencrypted deployments (or check via application script using hashForLookup/lookupHashCandidates):
   SELECT id, tenant_id, kind, email, created_at
   FROM users
   WHERE deleted_at IS NULL
     AND kind = 'human'
     AND (
       lower(email) LIKE 'system+communication_channels@%.local'
       OR lower(email) LIKE 'system@%.local'
       OR lower(email) LIKE 'system+%@%.local'
       OR lower(email) LIKE '%@agent.internal'
       OR lower(email) LIKE '%@%.agent.internal'
     );
   ```

   If `users.email` is encrypted at rest (`TENANT_DATA_ENCRYPTION=yes`), match `users.email_hash` against `lookupHashCandidates('system+communication_channels@' || tenant_id || '.local')` for each tenant in a short Node script using `@open-mercato/shared/lib/encryption/aes`, and rename or remove any `kind = 'human'` row found so the server-side `kind = 'service'` system user can be created cleanly.

2. **Check for historical inbound channel messages attributed to a human `sender_user_id`:**

   ```sql
   SELECT m.id, m.tenant_id, m.organization_id, m.sender_user_id, u.kind, m.sent_at
   FROM messages m
   JOIN message_channel_links mcl
     ON mcl.message_id = m.id
    AND mcl.tenant_id = m.tenant_id
    AND mcl.direction = 'inbound'
   JOIN users u
     ON u.id = m.sender_user_id
   WHERE m.deleted_at IS NULL
     AND u.kind = 'human';
   ```

   While the upgraded runtime denies sender-side read/delete/reply privileges on these rows automatically, re-attributing any affected historical rows to the tenant's `kind = 'service'` system user (or `00000000-0000-0000-0000-000000000000`) ensures clean audit trails and display attribution:

   ```sql
   UPDATE messages m
   SET sender_user_id = '00000000-0000-0000-0000-000000000000'
   FROM message_channel_links mcl, users u
   WHERE mcl.message_id = m.id
     AND mcl.tenant_id = m.tenant_id
     AND mcl.direction = 'inbound'
     AND u.id = m.sender_user_id
     AND u.kind = 'human';
   ```
