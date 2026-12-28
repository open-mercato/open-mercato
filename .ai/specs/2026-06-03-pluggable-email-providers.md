# System Outbound Email Providers Through Communications Hub

## TLDR

Transactional outbound email should use the existing Communications Hub instead of hardcoding provider delivery inside `@open-mercato/shared`. This change keeps the public `sendEmail(options)` import path, registers a hub-backed transport at runtime, configures Resend as the default system email provider from env, and adds Amazon SES as the first additional provider package.

Inbox Ops inbound/reply behavior remains out of scope and stays Resend-specific.

## Problem Statement

Password resets, invitations, onboarding, notifications, messages, checkout, and sales flows all need transactional email. The previous utility assumed Resend directly. AWS-hosted deployments need SES without forking all of those modules, but provider-specific code should not live in `shared` or core call sites.

Maintainer feedback on PR #2448 requested this to be modeled as external integrations through the communications hub, with Resend configured by env as the default, rather than a hardcoded Resend/AWS provider switch.

## Proposed Solution

- Keep `sendEmail(options)` as the compatibility entrypoint.
- Make `@open-mercato/shared/lib/email` provider-neutral: sender fallback, disabled delivery, transport registration, and no provider SDK dependencies.
- Register a `communication_channels` system email transport from core DI.
- Resolve tenant-scoped system email delivery through:
  - `SYSTEM_EMAIL_CHANNEL_ID` when set,
  - otherwise `SYSTEM_EMAIL_PROVIDER`,
  - otherwise default provider `resend`.
- Add external provider packages:
  - `@open-mercato/channel-resend` with provider key `resend`.
  - `@open-mercato/channel-ses` with provider key `ses`.
- Provider packages own adapter registration, system-email env credential resolution, and env preconfiguration.
- Pre-tenant system email, such as self-service onboarding verification, uses the same hub adapter registry with env credentials when no tenant channel exists yet.
- Staff password resets and invitations for effectively privileged superadmins use the same instance transport path. Auth checks the recipient's effective grants before dispatch and omits the tenant and organization from the delivery options for those recipients. Reset links retain the recipient's tenant hint.

## Architecture

`shared` exports a small transport registry and the existing `sendEmail(options)` function. It never imports `core`, Resend, Nodemailer, or AWS SDK code.

`communication_channels` registers an email transport that resolves a tenant-wide email channel (`userId: null`) and calls the provider adapter synchronously. This preserves the old `await sendEmail(...)` behavior for security-sensitive flows like password reset and invites.

Provider packages implement outbound-only `ChannelAdapter`s and register their own system-email config resolvers:

- Resend adapter sends via the Resend Node SDK.
- SES adapter sends through Nodemailer SES transport backed by AWS SDK v3 credential chain.

Env preconfiguration is provider-owned:

- `channel_resend` seeds tenant-wide credentials/channel when `RESEND_API_KEY` and a sender address are present.
<<<<<<< HEAD
- `channel_ses` seeds tenant-wide credentials/channel when `AWS_SES_REGION` or `AWS_REGION` and a sender address are present.
=======
- `channel_ses` seeds tenant-wide credentials/channel when `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`, `AWS_SES_REGION` or `AWS_REGION`, and a sender address are present.
- `channel_smtp` seeds tenant-wide credentials/channel when `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` and a sender address are present.

Each preset is gated on `isSelectedSystemEmailProvider(...)`, so only the provider named by
`SYSTEM_EMAIL_PROVIDER` seeds anything and a leftover key from a previous provider never advertises
an Enabled integration nothing sends through.
>>>>>>> e4b9521c4c (fix(channel_ses): restrict SES to tenant scope, require server identity opt-in, and budget test-send (#13915) (#14188))

## API Contracts

`sendEmail(options)` keeps the existing import path and signature shape. Additive optional fields allow scoped hub delivery:

```ts
type SendEmailOptions = {
  to: string
  subject: string
  react?: React.ReactElement
  html?: string
  text?: string
  from?: string
  replyTo?: string
  attachments?: Array<{
    filename: string
    content: string
    contentType?: string
  }>
  tenantId?: string
  organizationId?: string | null
}
```

Environment variables:

| Variable | Purpose |
| --- | --- |
| `SYSTEM_EMAIL_PROVIDER` | Optional default system email provider. Defaults to `resend`; supports registered provider keys such as `resend` and `ses`. |
| `SYSTEM_EMAIL_CHANNEL_ID` | Optional explicit channel ID for tenant-scoped system email. The pinned row must belong to the sending organization or carry `organization_id IS NULL`. A failed pin on this path fails delivery. Instance delivery uses the deployment provider and credentials directly. |
| `RESEND_API_KEY` | Resend API key used by `channel_resend` env preconfiguration and pre-tenant fallback. |
| `AWS_SES_REGION` | SES region used by `channel_ses`; falls back to `AWS_REGION`. |
| `AWS_REGION` | AWS SDK region fallback. |
| `AWS_SES_CONFIGURATION_SET` | Optional SES configuration set. |
<<<<<<< HEAD
=======
| `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY` | Explicit operator opt-in required before `channel_ses` may validate, health-check, preconfigure, or send using the server's ambient AWS credential chain. Default `false`. |
| `SMTP_HOST` | SMTP relay hostname used by `channel_smtp`. |
| `SMTP_PORT` | SMTP relay port. Defaults to `587`. |
| `SMTP_TLS` | `tls`, `starttls` or `none`. Defaults to `tls` on port 465 and `starttls` elsewhere. |
| `SMTP_USER` | SMTP AUTH username. |
| `SMTP_PASSWORD` | SMTP AUTH password. |
| `OM_CHANNEL_SMTP_ALLOW_INTERNAL_HOSTS` | Permit a private/loopback relay host (bypasses the SSRF guard). Default `false`. |
| `OM_CHANNEL_SMTP_ALLOW_INSECURE_TRANSPORT` | Permit cleartext SMTP. Default `false`. |
>>>>>>> e4b9521c4c (fix(channel_ses): restrict SES to tenant scope, require server identity opt-in, and budget test-send (#13915) (#14188))
| `NOTIFICATIONS_EMAIL_FROM` | First sender fallback. |
| `EMAIL_FROM` | Default sender fallback. |
| `ADMIN_EMAIL` | Final sender fallback and operational admin recipient. |

### System Email Provider Config Resolver & Test-Send Budget Contract

`SystemEmailProviderConfigResolver` (`@open-mercato/core/modules/communication_channels/lib/system-email-provider-config`) exposes an additive optional hook for operator-credential classification:

```ts
export type SystemEmailProviderConfigResolver = {
  providerKey: string
  isConfigured: () => boolean
  resolveCredentials: (ctx: { fromAddress: string }) => Record<string, unknown>
  usesOperatorCredentials?: (credentials: Record<string, unknown>) => boolean
}
```

- `isOperatorEmailCredentials(providerKey, credentials)` determines whether a channel's resolved credentials belong to the deployment operator rather than a tenant:
  1. If no resolver is registered for `providerKey`, returns `false`.
  2. If the registered resolver provides `usesOperatorCredentials`, delegates directly to it (built-in providers: `channel_resend` compares `credentials.apiKey` against `RESEND_API_KEY` via SHA-256 + `timingSafeEqual` in `matchesOperatorEmailSecret`; `channel_smtp` compares `credentials.password` against `SMTP_PASSWORD`; `channel_ses` always returns `true` for ambient IAM credentials; `__test_seed__` matches `credentials.testSeed === true`).
  3. Fallback when a resolver omits `usesOperatorCredentials`: only when `resolver.isConfigured()` is true, resolves the operator env preset and compares normalized secret keys (`apiKey`, `password`, `secret`, `token`, `accessToken`, `clientSecret`, `privateKey`) in constant time; for `{ testSeed: true }` matches the marker; otherwise treats secret-less ambient-auth presets as operator credentials.
- `POST /api/communication_channels/channels/[id]/test-send` enforces outbound email controls on email channels (excluding `provider-native` channels such as Discord):
  - **Operator-credential recipient restriction (`403`):** When `isOperatorEmailCredentials(channel.providerKey, credentials)` is true, the recipient must match the authenticated caller's own email address (case-insensitive; resolved from `auth.email`, or from the tenant-scoped `User` record for user-bound API keys). Third-party recipients and unowned API keys fail with localized `403` (`communication_channels.errors.testSendOperatorOwnEmailOnly`) before consuming external email budget. Transient caller-email lookup failures fail closed with `503`.
  - **External email budget reservation (`429` / `503`):** Before calling `adapter.convertOutbound` / `adapter.sendMessage`, the route resolves `EXTERNAL_EMAIL_BUDGET_SERVICE` (`externalEmailBudget`) via `tryResolve` and reserves `{ tenantId, userId }` (supporting session users and UUID API-key subjects). Exhausted budgets return `429` with the budget service's `Retry-After` / rate-limit headers without sending; missing budget service, non-UUID subjects, or unexpected reservation errors fail closed with `503`.

## Migration & Backward Compatibility

- Existing `sendEmail()` imports continue to work.
- Existing Resend deployments continue to work when `RESEND_API_KEY` and a sender address are set, because `SYSTEM_EMAIL_PROVIDER` defaults to `resend`.
- Deployments that previously relied on a tenant channel for superadmin resets or invitations must configure the instance provider and sender. If that provider is unavailable, delivery fails without falling back to tenant credentials. A compatibility fallback would keep privileged credential email inside the tenant-managed delivery boundary, so this path requires the Emergency Security Exception and named maintainer acceptance. Other recipients retain the existing routing rules. API clients continue using the existing reset and invite requests, and previously issued links retain their original expiry.
- `shared` no longer contains provider delivery code or provider dependencies.
<<<<<<< HEAD
- SES is additive through `@open-mercato/channel-ses`.
=======
- SES is additive through `@open-mercato/channel-ses`; generic SMTP is additive through `@open-mercato/channel-smtp`.
- `@open-mercato/channel-imap`'s `isInternalHost` and `resolveSafeHostAddress` keep their existing import paths and behaviour; both now delegate to `@open-mercato/shared/lib/host-pinning`.
- `SystemEmailProviderConfigResolver.usesOperatorCredentials`, `isOperatorEmailCredentials`, and `matchesOperatorEmailSecret` are strictly additive. Existing third-party resolvers that omit `usesOperatorCredentials` remain source- and runtime-compatible and automatically fall back to constant-time secret-field comparison (or ambient-auth detection when `isConfigured()` is true and the preset has no secret fields).
- On `POST /api/communication_channels/channels/[id]/test-send`, enforcing the tenant external email budget (`429` / fail-closed `503`) and restricting operator-credential channels to the caller's own email (`403`) is a security-hardening change that closes an unlimited outbound relay bypass; tenants wishing to test-send to arbitrary recipients must configure tenant-owned provider credentials, and non-email / `provider-native` channels remain unaffected.
>>>>>>> 849875fc14 (fix(communication_channels): enforce external email budget on channel test-send (#13919) (#14203))
- Inbox Ops inbound/reply Resend webhook behavior is unchanged.

<<<<<<< HEAD
=======
### Operator-backed sender restriction (#9111)

The adapter pins the final outgoing From to `resolveDefaultEmailFromAddress()`
for all SES sends (the implementation always uses the server AWS identity),
Resend credentials matching the normalized `RESEND_API_KEY`, and SMTP credentials
matching the normalized `SMTP_PASSWORD`. Mutable sender, channel labels, host and
username cannot bypass that restriction. Independent tenant Resend/SMTP credentials
retain configurable senders. Missing or invalid operator sender fails before the
provider send. No schema, public signature, startup command or new setting changes.

This narrows STABLE adapter send behavior: an operator-backed send could previously
use a tenant-selected sender. Retaining that branch as a bridge retains sender
impersonation. Core-team maintainer `@pkarw` approved the Emergency Security Exception for steps 1–3 on 2026-12-16.
Clients using the operator transport must accept the operator sender or supply
independent tenant credentials on Resend/SMTP. Operators must verify the existing
`NOTIFICATIONS_EMAIL_FROM` / `EMAIL_FROM` / `ADMIN_EMAIL` fallback resolves to one
valid address before rollout, especially on manually configured SES channels.
Revoke retired operator keys/passwords during rotation: old copied secrets cannot
be identified by comparing them with the current environment. Rolling back restores
the vulnerable behavior. See the [sender compatibility record](../../upgrade-notes/security-exceptions/2026-11-18-operator-backed-email-senders.md) and BACKWARD_COMPATIBILITY.md.

### Amazon SES tenant scope, server AWS identity opt-in, and test-send email budget (#13915)

`SesChannelAdapter` uses the server's ambient AWS credential chain instead of
per-tenant secrets, so allowing personal SES connections or activating SES
without explicit operator consent lets any employee send mail with the server's
AWS identity. This change narrows `STABLE` adapter/preset/route behavior
immediately under the `BACKWARD_COMPATIBILITY.md` Emergency Security Exception
(retaining a deprecation bridge or legacy personal-SES acceptance branch would
leave cross-tenant AWS identity abuse and unbudgeted email sends exploitable for
the entire deprecation window):

- `SesChannelAdapter` declares `channelScope = 'tenant'` and implements
  `validateCredentials` (rejecting missing/malformed `region` or `fromAddress`,
  and rejecting valid configs with `server_identity_disabled` unless
  `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`).
- `SesChannelAdapter.sendMessage`, `channelSesHealthCheck.check`, and
  `readSesEnvPreset` (including `applySesEnvPreset` and system-email env
  fallback) all fail closed unless `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`.
- Runtime send paths (`test-send`, `send-as-user`, and
  `deliver-outbound-message`) refuse pre-existing personal channels belonging to
  tenant-scoped providers (`provider_is_tenant_scoped`), and the `0.12.0`
  tenant upgrade action `communication_channels.disable-personal-ses-channels`
  disables persisted personal SES rows (`isActive = false`, `isPrimary = false`,
  `status = 'disconnected'`).
- `POST /api/communication_channels/channels/[id]/test-send` reserves against
  `externalEmailBudget` for email channels (failing closed `503` if the budget
  service is unavailable and returning `429` when quotas are exhausted), while
  leaving provider-native non-email channels unaffected.

**Operator & client migration:** Deployments intentionally using
`SYSTEM_EMAIL_PROVIDER=ses` or tenant-wide SES channels with the server AWS
identity MUST set `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true` before rollout and
run the `0.12.0` upgrade action. Clients that previously created personal SES
channels via `POST /api/communication_channels/channels/connect/credentials`
must migrate either to a tenant-wide channel via
`POST /api/communication_channels/channels/connect/tenant-credentials` (when
`OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true` is enabled for a single-tenant /
operator-owned deployment) or to per-user credentials (Gmail/IMAP) / tenant
SMTP/Resend credentials. Tenants performing automated email test sends must stay
within their configured `externalEmailDailyRecipientLimit` and hourly windows.

**Rollback consequences:** Rolling back restores personal SES channel creation
and sending on the server AWS identity, re-enables implicit ambient AWS
credential use without `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY`, and removes
external email budget accounting from `test-send`. Personal SES rows already
disabled by `0.12.0-disable-personal-ses-channels` remain disconnected unless
re-enabled manually. Core-team maintainer sign-off under
`BACKWARD_COMPATIBILITY.md` Emergency Security Exception rule 5 is required in
PR review before merge. See the
[security exception record](../../upgrade-notes/security-exceptions/2026-12-23-channel-ses-server-identity.md)
and [upgrade note](../../upgrade-notes/unreleased/2026-12-23-channel-ses-server-identity.md).

>>>>>>> e4b9521c4c (fix(channel_ses): restrict SES to tenant scope, require server identity opt-in, and budget test-send (#13915) (#14188))
## Test Plan

- Shared tests cover transport delegation, disabled delivery, sender fallback, missing transport, configuration checks, attachments, `replyTo`, and scope propagation.
- Resend adapter tests mock the Resend SDK and verify HTML/text rendering, `replyTo`, attachments, and provider failure handling.
- SES adapter tests mock Nodemailer/AWS SDK and verify region resolution, HTML/text rendering, `replyTo`, attachments, configuration set mapping, and provider failure handling.
<<<<<<< HEAD
- Communication hub tests cover system email dispatch through the adapter registry and pre-tenant env fallback.
=======
- SMTP adapter tests swap the transport seam and verify relay coordinates, HTML/text rendering, `replyTo`, base64 attachments, missing-recipient/subject rejection, and provider failure handling; credential tests cover the SSRF guard, the cleartext refusal and both escape hatches; preset tests cover port-derived TLS defaults and the selected-provider gate.
- SMTP recipient handling is covered at the send boundary for both callers: the array `convertOutbound` produces, the raw string the hub test-send route passes straight to `sendMessage`, and the comma-separated form system email supports. A relay that accepts one recipient and rejects another is asserted to report `failed` with the message id and the accepted/rejected split preserved, never an unqualified `sent`.
- SMTP `validateCredentials` tests cover the per-field shape errors, the loopback-host and cleartext refusals firing at save time without dialling the relay, and the auth/unreachable classification that never echoes the relay banner back to the client.
- SMTP integration coverage (`TC-CHANNEL-SMTP-001`) drives the real connect routes: the per-user route refuses the tenant-scoped provider with 403 `provider_is_tenant_scoped`, and the tenant route returns 422 field errors for empty credentials, a loopback relay host and cleartext transport. Every case fails validation, so the spec creates no channel and needs no teardown.
- Shared host-pinning tests cover the SSRF classifier (including obfuscated IPv4 encodings) and connect-time pinning against DNS rebinding.
- Communication hub tests cover system email dispatch through the adapter registry and pre-tenant env fallback.
- Channel `test-send` unit tests (`test-send/__tests__/route.test.ts`, `system-email-provider-config.test.ts`, and `channel-{resend,ses,smtp}/lib/__tests__/system-email-config.test.ts`) and Playwright integration coverage (`TC-CHANNEL-EMAIL-13919-test-send-budget.spec.ts`) cover external email budget reservation (`429`/`503` fail-closed, shared ledger with `POST /api/messages`), operator-credential own-email restriction (`403` before budget charge, case-insensitive self-send `200`), tenant-owned credential allowance, and provider-native channel exemption.
- The SMTP operator-sender integration test resolves real environment credentials through the hub and real adapter, asserting an explicit hostile caller From is replaced before the fake transport sends. Provider tests cover forged stored senders, per-message display/list/CRLF overrides, missing operator sender and independently owned credentials.
>>>>>>> 849875fc14 (fix(communication_channels): enforce external email budget on channel test-send (#13919) (#14203))
- Auth reset tests cover the reset handler through the Communications Hub with an in-memory adapter, including instance credentials for superadmins, scoped credentials for other users, and the generic response when the grant check fails.
- Browser integration coverage visits `/start` at desktop and mobile widths and verifies the onboarding CTA, disabled superadmin control, connected database state, responsive layout, and absence of browser errors.
- SES unit and integration coverage (`TC-CHANNEL-SES-001`, `TC-CHANNEL-TEST-SEND-BUDGET-001`) verify tenant-scope refusal on per-user connect with minimal-role actors, empty/malformed credential validation with structured error codes, isolated-instance `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY` disabled/enabled connect behavior, localized disabled-identity health and credential messages, fail-closed `channelAdapterRegistry` resolution, upgrade-action disabling of legacy personal SES rows, and `test-send` external email budget enforcement (with provider-native non-email control).
- Run focused package tests/typechecks, `yarn check:dep-versions`, generated registry refresh, and the full contrib gate before moving the draft PR toward review.

## Risks & Impact Review

| Risk | Severity | Mitigation | Residual Risk |
| --- | --- | --- | --- |
| Existing Resend deployments regress | High | Keep Resend as default provider and add adapter tests | Low |
| Pre-tenant onboarding loses email delivery | High | Add env-backed hub adapter fallback for no-tenant sends | Low |
| Provider code leaks into `shared` | Medium | Keep provider SDK dependencies only in provider packages | Low |
| SES attachment formatting differs from Resend | Medium | Use Nodemailer SES transport and add attachment tests | Low |
| Inbox Ops expectations become ambiguous | Medium | Document inbound Resend as out of scope | Low |

## Final Compliance Report

- Public import paths are preserved.
- `sendEmail()` is backward-compatible with additive optional fields.
- No database schema, API route, event, ACL, CLI, or generated contract is removed.
- Provider behavior is additive and isolated to provider packages.
- Fork-specific deployment details are excluded.

## Changelog

- 2026-12-23: Enforced `EXTERNAL_EMAIL_BUDGET_SERVICE` reservation (`429`/`503`) and operator-credential own-email restriction (`403`) on `POST /api/communication_channels/channels/[id]/test-send` (#13919), adding the optional `usesOperatorCredentials` hook on `SystemEmailProviderConfigResolver` with constant-time secret-comparison fallback and provider registrations in `channel-resend`, `channel-smtp`, `channel-ses`, and `__test_seed__`.
- 2026-11-27: Route superadmin password-reset and invitation emails through the instance provider.
- 2026-06-03: Updated spec to use Communications Hub system email transport with Resend default and SES as an external provider package.
<<<<<<< HEAD
=======
- 2026-09-17: Added `@open-mercato/channel-smtp` (provider key `smtp`) as a third outbound provider for generic SMTP relays, and hoisted the host:port SSRF guard into `@open-mercato/shared/lib/host-pinning` so it is shared with `@open-mercato/channel-imap` rather than duplicated.
- 2026-09-22: Review follow-up on the SMTP provider. The adapter now normalizes the recipient at the send boundary, so the hub test-send route's raw string and the comma-separated system-email form both reach the relay; a partial recipient rejection is reported as `failed` carrying the message id and the accepted/rejected split instead of an unqualified `sent`; and the provider gained `validateCredentials`, so the loopback-host and cleartext refusals surface as connect-form field errors at save time rather than only at send time — matching `@open-mercato/channel-imap`, the sibling with the same operator-supplied-host surface. Added `TC-CHANNEL-SMTP-001` integration coverage and the new workspace manifest to every Dockerfile install stage.

- 2026-11-18: #9111 binds operator-backed senders at the provider boundary, covering saved and per-message overrides. Independent tenant secrets retain sender selection; human security exception and current-head integration/QA remain release gates.

- 2026-11-21: #9111 integrated current main and retained both compatibility notice sets. Reproduced required-context budget overflow and condensed disclosure/policy wording without changing waiver conditions or harness ceilings; five measured case budgets pass. All123 provider tests pass; named human exception, protected personal QA and fresh hosted CI remain pending.
- 2026-12-23: #13915 marked `@open-mercato/channel-ses` `channelScope = 'tenant'`, added `validateCredentials` and explicit `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true` opt-in across connect/send/health/preset paths, disabled legacy personal SES channels via a `0.12.0` upgrade action and runtime guards, enforced `externalEmailBudget` on email `test-send`, and documented the Emergency Security Exception record and migration/rollback path.
>>>>>>> e4b9521c4c (fix(channel_ses): restrict SES to tenant scope, require server identity opt-in, and budget test-send (#13915) (#14188))
