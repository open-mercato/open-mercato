---
pr: 14188
---

## Amazon SES server AWS identity opt-in, tenant scope, and test-send email budget (#14188)

No database migration.

- **`@open-mercato/channel-ses` is now tenant-scoped (`channelScope: 'tenant'`) and validates credentials on connect.**
  - `POST /api/communication_channels/channels/connect/credentials` now rejects `providerKey: "ses"` with `403` (`provider_is_tenant_scoped`), preventing non-admin users from connecting personal SES channels.
  - Administrators connecting SES via `POST /api/communication_channels/channels/connect/tenant-credentials` now go through `validateCredentials`, which rejects empty or malformed credentials (`422`) and requires the explicit operator flag below.
- **Explicit operator opt-in required to use the server's AWS identity.**
  - Amazon SES channels carry no per-tenant AWS secret and send through the server's default AWS credential chain. Sending, connecting, health checks, and the `SYSTEM_EMAIL_PROVIDER=ses` environment preset are now disabled by default unless the operator sets `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`.
  - **Operator migration step:** deployments intentionally sending mail through Amazon SES (`SYSTEM_EMAIL_PROVIDER=ses` or connected SES channels) must set `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true` before or during rollout.
- **Pre-existing personal SES channels are blocked at runtime and disabled by an upgrade action.**
  - `POST /api/communication_channels/channels/[id]/test-send`, `send-as-user`, and outbound delivery now reject personal channels (`user_id IS NOT NULL`) whose provider is tenant-scoped (`403` / permanent `provider_is_tenant_scoped` failure).
  - Run the tenant-scoped upgrade action `communication_channels.disable-personal-ses-channels` (`0.12.0`) via the Upgrade Actions banner or CLI to mark existing personal SES channels inactive, non-primary, and `disconnected`.
- **`POST /api/communication_channels/channels/[id]/test-send` now counts email sends against the external email budget.**
  - Email channels now reserve against `externalEmailBudget` before resolving credentials or invoking the provider adapter, returning `429` once the hourly or daily external recipient limit is reached and failing closed with `503` if the budget service is unavailable. Non-email channels (such as Discord) are unaffected.
