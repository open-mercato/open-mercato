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
  - `@open-mercato/channel-smtp` with provider key `smtp`, for any SMTP relay (Mailgun, Postmark, SendGrid, Brevo, Office 365, self-hosted Postfix).
  - `@open-mercato/channel-mailkube` with provider key `mailkube`, for the Mailkube email API.
- Provider packages own adapter registration, system-email env credential resolution, and env preconfiguration.
- Pre-tenant system email, such as self-service onboarding verification, uses the same hub adapter registry with env credentials when no tenant channel exists yet.
- Staff password resets and invitations for effectively privileged superadmins use the same instance transport path. Auth checks the recipient's effective grants before dispatch and omits the tenant and organization from the delivery options for those recipients. Reset links retain the recipient's tenant hint.

## Architecture

`shared` exports a small transport registry and the existing `sendEmail(options)` function. It never imports `core`, Resend, Nodemailer, or AWS SDK code.

`communication_channels` registers an email transport that resolves a tenant-wide email channel (`userId: null`) and calls the provider adapter synchronously. This preserves the old `await sendEmail(...)` behavior for security-sensitive flows like password reset and invites.

Provider packages implement outbound-only `ChannelAdapter`s and register their own system-email config resolvers:

- Resend adapter sends via the Resend Node SDK.
- SES adapter sends through Nodemailer SES transport backed by AWS SDK v3 credential chain.
- SMTP adapter sends through a plain Nodemailer SMTP transport. Unlike the other two, its endpoint is operator-supplied, so it carries an SSRF guard: `@open-mercato/shared/lib/host-pinning` classifies the host statically at credential-save time and resolves-then-pins it to a validated public IP at connect time, and cleartext transport is refused unless an operator opts in. `@open-mercato/channel-imap` shares that guard — it is the same attack surface, and a copy that drifts is worse than no shared copy.

Env preconfiguration is provider-owned:

- `channel_resend` seeds tenant-wide credentials/channel when `RESEND_API_KEY` and a sender address are present.
- `channel_ses` seeds tenant-wide credentials/channel when `AWS_SES_REGION` or `AWS_REGION` and a sender address are present.
- `channel_smtp` seeds tenant-wide credentials/channel when `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` and a sender address are present.
- `channel_mailkube` seeds tenant-wide credentials/channel when `OM_INTEGRATION_MAILKUBE_API_KEY` and a sender address are present.

Each preset is gated on `isSelectedSystemEmailProvider(...)`, so only the provider named by
`SYSTEM_EMAIL_PROVIDER` seeds anything and a leftover key from a previous provider never advertises
an Enabled integration nothing sends through.

### Mailkube provider

`@open-mercato/channel-mailkube` sends through the official `@mailkube/mailkube-node` SDK. The adapter is tenant-scoped like the other providers, and maps the hub's message with the same header, attachment and `replyTo` helpers as Resend, which now live in `communication_channels/lib/email-mime`.

- **Operator sender pin.** A Mailkube key belongs to one verified sending domain. When the credentials carry the same key as `OM_INTEGRATION_MAILKUBE_API_KEY`, the adapter sends from the instance sender (`NOTIFICATIONS_EMAIL_FROM`, `EMAIL_FROM`, `ADMIN_EMAIL`) and fails the send when that address is missing or invalid, so the instance key never sends from an address a tenant chose. A tenant's own key uses the From address it saved.
- **`optionalRequires`.** The module requires `communication_channels` and lists `integrations` as optional, as Resend does, so it loads in an app without the integrations module.
- **Transient classification.** Rate limits, server errors and connection failures throw an error marked `transient`, so `OM_SYSTEM_EMAIL_DELIVERY=queued` retries them. Other API errors (400, 403, 404, 409, 422) repeat on retry and return `failed` with the error name and message.
- **Key and domain check.** Saving credentials and the health check both call `GET /api-keys/me` and compare the From address domain with the key's domain; a mismatch is a field error on `fromAddress`. Provider text is never echoed to the form.
- **Health probe.** The Integrations health probe runs every 15 minutes, well inside the key-check limit of 15 requests per minute per key, and a `429` is reported as `rate_limited` with its `retryAfter`.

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
| `SYSTEM_EMAIL_PROVIDER` | Optional default system email provider. Defaults to `resend`; supports registered provider keys such as `resend`, `ses`, `smtp` and `mailkube`. |
| `SYSTEM_EMAIL_CHANNEL_ID` | Optional explicit channel ID for tenant-scoped system email. The pinned row must belong to the sending organization or carry `organization_id IS NULL`. A failed pin on this path fails delivery. Instance delivery uses the deployment provider and credentials directly. |
| `RESEND_API_KEY` | Resend API key used by `channel_resend` env preconfiguration and pre-tenant fallback. |
| `AWS_SES_REGION` | SES region used by `channel_ses`; falls back to `AWS_REGION`. |
| `AWS_REGION` | AWS SDK region fallback. |
| `AWS_SES_CONFIGURATION_SET` | Optional SES configuration set. |
| `SMTP_HOST` | SMTP relay hostname used by `channel_smtp`. |
| `SMTP_PORT` | SMTP relay port. Defaults to `587`. |
| `SMTP_TLS` | `tls`, `starttls` or `none`. Defaults to `tls` on port 465 and `starttls` elsewhere. |
| `SMTP_USER` | SMTP AUTH username. |
| `SMTP_PASSWORD` | SMTP AUTH password. |
| `OM_CHANNEL_SMTP_ALLOW_INTERNAL_HOSTS` | Permit a private/loopback relay host (bypasses the SSRF guard). Default `false`. |
| `OM_CHANNEL_SMTP_ALLOW_INSECURE_TRANSPORT` | Permit cleartext SMTP. Default `false`. |
| `OM_INTEGRATION_MAILKUBE_API_KEY` | Mailkube API key used by `channel_mailkube` env preconfiguration and pre-tenant fallback. A key belongs to one verified sending domain. |
| `OM_INTEGRATION_MAILKUBE_USER_AGENT_SUFFIX` | Optional. Replaces the `open-mercato/<version>` token appended to the Mailkube SDK's User-Agent. |
| `NOTIFICATIONS_EMAIL_FROM` | First sender fallback. |
| `EMAIL_FROM` | Default sender fallback. |
| `ADMIN_EMAIL` | Final sender fallback and operational admin recipient. |

## Migration & Backward Compatibility

- Existing `sendEmail()` imports continue to work.
- Existing Resend deployments continue to work when `RESEND_API_KEY` and a sender address are set, because `SYSTEM_EMAIL_PROVIDER` defaults to `resend`.
- Deployments that previously relied on a tenant channel for superadmin resets or invitations must configure the instance provider and sender. If that provider is unavailable, delivery fails without falling back to tenant credentials. A compatibility fallback would keep privileged credential email inside the tenant-managed delivery boundary, so this path requires the Emergency Security Exception and named maintainer acceptance. Other recipients retain the existing routing rules. API clients continue using the existing reset and invite requests, and previously issued links retain their original expiry.
- `shared` no longer contains provider delivery code or provider dependencies.
- SES is additive through `@open-mercato/channel-ses`; generic SMTP is additive through `@open-mercato/channel-smtp`.
- `@open-mercato/channel-imap`'s `isInternalHost` and `resolveSafeHostAddress` keep their existing import paths and behaviour; both now delegate to `@open-mercato/shared/lib/host-pinning`.
- Mailkube is additive through `@open-mercato/channel-mailkube`; `SYSTEM_EMAIL_PROVIDER` keeps its `resend` default.
- Inbox Ops inbound/reply Resend webhook behavior is unchanged.

## Test Plan

- Shared tests cover transport delegation, disabled delivery, sender fallback, missing transport, configuration checks, attachments, `replyTo`, and scope propagation.
- Resend adapter tests mock the Resend SDK and verify HTML/text rendering, `replyTo`, attachments, and provider failure handling.
- SES adapter tests mock Nodemailer/AWS SDK and verify region resolution, HTML/text rendering, `replyTo`, attachments, configuration set mapping, and provider failure handling.
- SMTP adapter tests swap the transport seam and verify relay coordinates, HTML/text rendering, `replyTo`, base64 attachments, missing-recipient/subject rejection, and provider failure handling; credential tests cover the SSRF guard, the cleartext refusal and both escape hatches; preset tests cover port-derived TLS defaults and the selected-provider gate.
- SMTP recipient handling is covered at the send boundary for both callers: the array `convertOutbound` produces, the raw string the hub test-send route passes straight to `sendMessage`, and the comma-separated form system email supports. A relay that accepts one recipient and rejects another is asserted to report `failed` with the message id and the accepted/rejected split preserved, never an unqualified `sent`.
- SMTP `validateCredentials` tests cover the per-field shape errors, the loopback-host and cleartext refusals firing at save time without dialling the relay, and the auth/unreachable classification that never echoes the relay banner back to the client.
- SMTP integration coverage (`TC-CHANNEL-SMTP-001`) drives the real connect routes: the per-user route refuses the tenant-scoped provider with 403 `provider_is_tenant_scoped`, and the tenant route returns 422 field errors for empty credentials, a loopback relay host and cleartext transport. Every case fails validation, so the spec creates no channel and needs no teardown.
- Mailkube adapter tests swap the SDK client and verify HTML/text rendering, `replyTo`, attachments, headers, the operator sender pin, transient versus permanent error classification and the message id; credential and health tests cover the key and domain check and its failure reasons; preset tests cover the selected-provider gate. `TC-CHANNEL-MAILKUBE-001` drives the real connect routes and asserts the tenant-scope and credential refusals.
- Shared host-pinning tests cover the SSRF classifier (including obfuscated IPv4 encodings) and connect-time pinning against DNS rebinding.
- Communication hub tests cover system email dispatch through the adapter registry and pre-tenant env fallback.
- Auth reset tests cover the reset handler through the Communications Hub with an in-memory adapter, including instance credentials for superadmins, scoped credentials for other users, and the generic response when the grant check fails.
- Browser integration coverage visits `/start` at desktop and mobile widths and verifies the onboarding CTA, disabled superadmin control, connected database state, responsive layout, and absence of browser errors.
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

- 2026-11-27: Route superadmin password-reset and invitation emails through the instance provider.
- 2026-06-03: Updated spec to use Communications Hub system email transport with Resend default and SES as an external provider package.
- 2026-09-17: Added `@open-mercato/channel-smtp` (provider key `smtp`) as a third outbound provider for generic SMTP relays, and hoisted the host:port SSRF guard into `@open-mercato/shared/lib/host-pinning` so it is shared with `@open-mercato/channel-imap` rather than duplicated.
- 2026-09-22: Review follow-up on the SMTP provider. The adapter now normalizes the recipient at the send boundary, so the hub test-send route's raw string and the comma-separated system-email form both reach the relay; a partial recipient rejection is reported as `failed` carrying the message id and the accepted/rejected split instead of an unqualified `sent`; and the provider gained `validateCredentials`, so the loopback-host and cleartext refusals surface as connect-form field errors at save time rather than only at send time — matching `@open-mercato/channel-imap`, the sibling with the same operator-supplied-host surface. Added `TC-CHANNEL-SMTP-001` integration coverage and the new workspace manifest to every Dockerfile install stage.
- 2026-12-15: Added `@open-mercato/channel-mailkube` (provider key `mailkube`) as a fourth outbound provider for the Mailkube email API. It is tenant-scoped, sends through the official `@mailkube/mailkube-node` SDK, pins the instance key to the instance sender, validates the key and its domain on save and in the health check, and reuses the header and attachment mapping now shared from `communication_channels/lib/email-mime`. Added `TC-CHANNEL-MAILKUBE-001` integration coverage.
