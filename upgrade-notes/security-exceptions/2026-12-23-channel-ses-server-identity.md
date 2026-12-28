---
pr: 14188
surface: "SesChannelAdapter channelScope/validateCredentials/sendMessage, channelSesHealthCheck, readSesEnvPreset, and communication_channels test-send external email budget (#13915)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/2026-06-03-pluggable-email-providers.md
---

## Amazon SES tenant-scope restriction, server AWS identity opt-in, and test-send external email budget (2026-12-23)

Leaving `SesChannelAdapter` without `channelScope = 'tenant'` or `validateCredentials`, and allowing ambient AWS SDK credential-chain usage without operator opt-in, let any tenant employee with `communication_channels.connect_user_channel` connect a personal SES channel with empty credentials (`{}`) and send email using the deployment server's AWS identity. At the same time, `POST /api/communication_channels/channels/[id]/test-send` bypassed `externalEmailBudget`, allowing unlimited external email sends from an operator-backed sender without consuming user or tenant recipient quotas (#13915). Retaining a deprecation bridge, legacy personal-SES acceptance branch, or implicit ambient-identity fallback during a deprecation window would leave both cross-tenant AWS identity abuse and unbudgeted email abuse exploitable throughout the entire window.

This change narrows only the vulnerable surfaces:

- `SesChannelAdapter` declares `channelScope = 'tenant'`, implements `validateCredentials` (requiring valid `region` and `fromAddress` plus explicit operator opt-in `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`), and fails closed in `sendMessage` and `channelSesHealthCheck` when `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY` is not explicitly enabled.
- `readSesEnvPreset()` (and therefore `applySesEnvPreset` and system-email env fallback) requires `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true` before activating SES from environment variables.
- Runtime send paths (`test-send`, `send-as-user`, and `deliver-outbound-message`) reject pre-existing personal channels belonging to tenant-scoped providers (`provider_is_tenant_scoped`), and the `0.12.0` tenant upgrade action `communication_channels.disable-personal-ses-channels` disables persisted personal SES rows (`isActive = false`, `isPrimary = false`, `status = 'disconnected'`).
- `POST /api/communication_channels/channels/[id]/test-send` enforces `externalEmailBudget` for email channels while leaving provider-native non-email channels unaffected.

Operators running intentional single-tenant or operator-owned SES deployments must set `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true` before upgrading; multi-tenant deployments should leave it unset and use tenant-supplied credentials (SMTP/Resend) or per-user OAuth/IMAP channels instead. Rolling back restores personal SES connections on the server AWS identity and unbudgeted email `test-send` (any personal SES rows already disabled by the upgrade action remain disconnected unless explicitly re-enabled).

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-27 under the `BACKWARD_COMPATIBILITY.md` Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14188#issuecomment-8126219346)). See the [upgrade note](../unreleased/2026-12-23-channel-ses-server-identity.md) and [compatibility rationale](../../.ai/specs/2026-06-03-pluggable-email-providers.md#amazon-ses-tenant-scope-server-aws-identity-opt-in-and-test-send-email-budget-13915).
