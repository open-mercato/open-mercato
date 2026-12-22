# System Email Renderer Extension Point

- **Status:** Proposed
- **Extends:** [`2026-06-03-pluggable-email-providers.md`](./2026-06-03-pluggable-email-providers.md) (who delivers a system email) and [`2026-10-29-queued-system-email-delivery.md`](./2026-10-29-queued-system-email-delivery.md) (when it is delivered)
- **Scope:** OSS. `packages/shared` (email façade types), `packages/core/src/modules/communication_channels` (the hook), and the modules that send system emails
- **Code references:** checked against `1feaf250bf780c62ee4dad1be32bba4f6185800a` and again against `cd20585870`

## TLDR

**Key Points:**
- A module can already replace the provider that delivers system emails, but not what those emails look like. This spec adds one optional DI service, `systemEmailRenderer`, that may return replacement HTML for a system email just before it is sent or queued.
- Senders may describe an email with a stable type and plain-text fields (`template: { type, fields }`), so a renderer can lay out a quote or a password reset without parsing finished HTML.
- With no renderer registered, every email goes out exactly as it does today. A renderer that declines, fails or takes longer than 2 seconds has the same effect.

**Scope:**
- Phase 1: the contract, the hook, and opt-outs for hand-written messages and the onboarding email that carries a tenant.
- Phase 2: type and fields for 21 email types in seven modules.
- Not here: form invitations carry no tenant today, so a renderer can't see them until a follow-up changes that (see Out of Scope).

**Concerns:**
- A renderer sees one-time links and personal data, and its HTML is sent as is. It's trusted server code, on the same footing as an email transport.
- Emails whose sender passes no `template` reach the renderer too, as finished HTML. Some carry a one-time sign-in code, so a renderer must keep all of their content.

## Overview

System emails are the ones the platform sends by itself: quotes, invitations, password resets, payment confirmations, notifications. Each sender builds a React element and calls `sendEmail()` (`packages/shared/src/lib/email/send.ts:143`). The registered transport passes the payload to `sendSystemEmail()` (`packages/core/src/modules/communication_channels/lib/system-email.ts:337`), where `prepareSystemEmailBody()` (`:66`) turns the element into HTML. Synchronous and queued delivery both go through that function, which makes it the one place where a hook covers every sender.

The audience is module developers: someone who wants a company layout around every email, a different design for one email type, or templates kept in a database or an external service. What the renderer does, and where it stores its templates, is outside core.

> **Market Reference**: [Vendure's EmailPlugin](https://github.com/vendurehq/vendure/blob/master/docs/docs/reference/core-plugins/email-plugin/email-plugin-options.mdx) accepts a custom `templateLoader` and `emailGenerator`; the loader receives the email `type`. [Medusa](https://github.com/medusajs/medusa/blob/develop/www/apps/resources/app/infrastructure-modules/notification/send-notification/page.mdx) sends a `template` id with `data` and lets the notification provider render it. We adopt the common part, a stable type plus data. We reject Medusa's coupling of rendering to the delivery provider, because an installation should be able to change its look and keep its SMTP or Resend channel. Unlike both, the sender's own body stays mandatory here, so a broken template can't stop a password reset.

## Problem Statement

1. **The look is fixed in code.** Every email is a React component inside the module that sends it. Changing one means ejecting or forking that module, once per module.
2. **The transport is the wrong place to fix it.** A replacement `EmailTransport` does receive the payload, but it would have to take over channel lookup, credentials and queueing in order to change some HTML.
3. **Finished HTML doesn't say what it is.** By the time an email reaches the transport, a quote and a sign-in link are both opaque markup. A renderer could only guess from the subject, which is translated.
4. **A few emails must stay as they are.** Messages written by a person go through the same path as automatic emails, and nothing on the payload tells them apart.

## Proposed Solution

1. Add an optional `template` to `SendEmailOptions` and `ResolvedEmailPayload`: `{ type, fields? }` to describe the email, or `false` to exclude it from rendering.
2. Define the `SystemEmailRenderer` interface in `packages/shared`.
3. In `prepareSystemEmailBody()`, build today's body first. Then resolve `systemEmailRenderer` from the container, give it a narrow copy of the email, and use the HTML it returns. In every other case, send the body already built.
4. Teach the existing senders to pass `template`.

A module registers a renderer in its `di.ts`, like any other service:

```ts
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createMyEmailRenderer } from './lib/renderer'

export const register = defineProcessDiRegistrar((container: AppContainer) => {
  container.register({
    systemEmailRenderer: asScopedService((scope) =>
      createMyEmailRenderer(scope.resolve<EntityManager>('em')),
    ),
  })
})
```

A plain `register(container)` export works too, but a single unmarked registrar switches the whole app to legacy containers (`packages/shared/src/lib/di/container.ts:391`).

### Design Decisions

| Decision | Rationale |
|---|---|
| DI service, resolved with `tryResolve` | `sendSystemEmail` already has a container, and `tryResolve` (`packages/shared/src/lib/di/tryResolve.ts`) is the sanctioned way to reach an optional peer. It works for modules installed from npm, because the generator imports their `di.ts` too |
| One renderer; the last registration wins | Same rule as every DI key. Two renderers changing the same HTML would need an order and a merge rule that nobody has asked for |
| Build today's body before calling the renderer | The fallback is ready before anything can fail, and a renderer gets finished HTML it can wrap when an email has no fields |
| 2,000 ms limit | Same value as response enrichers (`packages/shared/src/lib/crud/enricher-runner.ts:27`). Some senders hold a transaction while sending, such as `approvalEmails.ts:146-161` in `customer_groups`, so the wait needs a ceiling |
| The renderer returns only `html` | Adapters receive one body and derive the plain-text part from it, as the IMAP/SMTP one does (`packages/channel-imap/src/modules/channel_imap/lib/convert-outbound.ts:50`). A separate `text` result would be silently lost |
| No call without `tenantId` | A renderer picks templates by tenant. Staff credential emails for super administrators drop the tenant on purpose (`auth/lib/sendStaffCredentialEmail.ts:11`), so tenant-controlled templates never touch those |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| Global registry with `registerEmailTemplateRenderer()`, like the transport's | Adds a `globalThis` slot and a second registration style, and the renderer would have to find its own container. The transport needs that because `packages/shared` calls it without one; this hook runs where a container is at hand |
| Component overrides for each email's React component | These are server-side elements created by direct function calls, not registered components. It would also need one override per email |
| An event such as `email.rendering` | Events don't return a value to the caller |
| Hook in `sendEmail()` | `packages/shared` has no container and can't import from core |
| Moving all copy into core-owned templates | Turns a small hook into a template engine, and changes emails for everyone |

### Resolved Assumptions

Settled with a default so the spec can be reviewed as a whole. Each can be overridden in review.

| Question | Default |
|---|---|
| Should hand-written messages sent through the platform sender reach the renderer? | No. `messages` passes `template: false` |
| Should emails without a tenant reach it? | No. Allowing them later is additive |
| Should a renderer be able to change the subject, sender or attachments? | No. It changes the HTML body only |
| Which organization does the "account already exists" email use? | The one where the sign-up was attempted, as today (`customer_accounts/api/signup.ts:169`), although its link opens the portal of the account's own organization. Switching would also change the sending channel |

## User Stories / Use Cases

- **A module developer** wants to register one service and put a company layout around every system email, so that no sending module has to be forked.
- **A module developer** wants to know that an email is `sales.quote.sent`, with its number and total as separate values, so that a quote gets its own design.
- **An operator** wants password resets to keep arriving when a template is broken.
- **A sending module's author** wants to mark an email as never restyled.

## Architecture

```text
sender ──► sendEmail({ react, template }) ──► transport ──► sendSystemEmail(container, payload)
                                                                  │
                                            prepareSystemEmailBody(payload, container)
                                              1. build today's body
                                              2. template === false, or no tenantId? ──► today's body
                                              3. tryResolve('systemEmailRenderer')
                                              4. render(input), at most 2,000 ms
                                                 html ──────────────────────► replacement body
                                                 null, error, timeout, blank ► today's body
                                                                  │
                                    sync: adapter sends it    queued: row stores it, worker sends it
```

**Call sites.** `prepareSystemEmailBody` gains an optional second parameter, `container?: SoftResolver`. Without a container it behaves as today, which keeps the exported signature compatible. All three callers pass theirs: `deliverSystemEmail` (`system-email.ts:301`), `sendSystemEmail` (`:342`) and the test-seed route (`communication_channels/api/post/test-seed/route.ts:475`).

**Queued delivery.** The body is rendered before the row is stored, and the worker sends the stored body (`workers/system-email-delivery.ts:93`). The renderer therefore runs once per email. Retries, and edits made to a template in the meantime, don't change an email that is already waiting.

**Plain text.** For a replaced body, `text` becomes `htmlToText(html)`, so the text part never describes the old design. An email that is text-only today (`auth/api/profile/route.ts:289`) becomes HTML when a renderer returns HTML for it.

**Scope.** A renderer must use `tenantId` and `organizationId` from its input, never from the container's request context: a transport can run on a container that belongs to another request, and background workers have no signed-in user. A renderer that reads the database forks its `EntityManager`.

**Failures.** Failing to construct the service, throwing, exceeding the limit and returning blank or non-string HTML all lead to today's body plus one report. The log entry and `reportTelemetryError` receive a fixed `[internal]` error, the module `communication_channels`, the code `communication_channels.system_email_render_failed` or `communication_channels.system_email_render_timeout` (telemetry drops codes with more than one dot, see `packages/shared/src/lib/telemetry/error-code.ts:12`), the tenant, the organization and the template type. The original error is not forwarded, because its text can contain a recipient or a one-time link (the rule set by the queued delivery spec). A renderer logs its own diagnostics with that in mind.

**Emails without `template`.** A caller that passes a tenant but no `template` does reach the renderer, with `html` and no type. That holds for third-party modules and for the enterprise `security` module, whose emails include one-time sign-in codes (`packages/enterprise/src/modules/security/lib/providers/OtpEmailProvider.ts:109`, `:203`). This spec doesn't change those callers. Workflow emails would join them if [#12783](https://github.com/open-mercato/open-mercato/pull/12783), open at the time of writing, moves `SEND_EMAIL` to the system transport.

**Not covered.** Emails sent from a user's own mailbox (`lib/send-as-user.ts`) never call `prepareSystemEmailBody` and stay outside the hook. So do channel test sends and replies that `inbox_ops` sends directly.

### Commands & Events

None. The hook changes no stored state of its own and emits no event.

## Data Models

No new entities, columns or migrations. In queued mode the existing encrypted `html_body` and `text_body` columns of `system_email_deliveries` hold the replacement body, and the existing purge clears them.

## API Contracts

No HTTP endpoint changes. The contract is made of TypeScript types and one DI key.

### Types in `@open-mercato/shared/lib/email/send`

```ts
export type SystemEmailTemplate = {
  /** Stable id, `module.entity.action`. */
  type: string
  /** Plain text, already translated and formatted for the recipient. Never HTML. */
  fields?: Record<string, string>
}

export type SystemEmailRenderInput = {
  to: string
  subject: string
  /** Body the email has today, usually a complete document. At least one of `html` and `text` is set. */
  html?: string
  text?: string
  tenantId: string
  organizationId: string | null
  template?: SystemEmailTemplate
}

export interface SystemEmailRenderer {
  /** `html` is a complete document. Resolve to `null` to keep the email as it is. */
  render(input: SystemEmailRenderInput): Promise<{ html: string } | null>
}
```

`SendEmailOptions` and `ResolvedEmailPayload` each gain `template?: SystemEmailTemplate | false`. `sendEmail()` copies fields one by one (`send.ts:157-171`), so it has to forward the new one explicitly.

### DI key

`systemEmailRenderer`: optional, with no default registration. An app can replace or remove a module's renderer through the existing `entry.overrides.di`, which also switches that app to legacy containers (`container.ts:405`).

### Rules for senders

1. A released `type` keeps its meaning. A new meaning gets a new type.
2. `fields` holds display text. Amounts are formatted strings with their currency, for printing only; nothing may parse or calculate from them.
3. Omit empty values instead of sending an empty string.
4. Don't add text typed by an anonymous visitor, unless today's email already prints it or a staff member sends the email from a record they can review. Otherwise a public form becomes a way to send a stranger's words under the company's design. The portal sign-up name stays out for this reason; the customer name on a quote is allowed, because staff sends the quote.
5. `react`, `html` or `text` stays required. Without one, `EMAIL_BODY_NOT_CONFIGURED` is thrown as today, whether or not a renderer exists.
6. Pass `template: false` for text written by a person, and for emails whose body carries content that must not disappear.

### Rules for renderers

1. Escape every field, `subject` and `to` before putting them into HTML. Core does not sanitize the result.
2. Treat unknown types and missing fields as normal: put the whole content of `html` into the new design, or return `null`. Never drop part of an email you don't recognize; it may be a sign-in code.
3. Return one complete document. The standard `html` usually has its own `<html>`, `<head>` and background, so take its body content instead of nesting it.
4. Keep the action link. When `actionUrl` is set, an email without it is useless to its recipient.
5. Load templates by the `tenantId` and `organizationId` given in the input.

### Common field keys

| Key | Content |
|---|---|
| `previewText` | Inbox preview line |
| `heading` | Title |
| `body` | Everything the standard email says between title and button, one line per item. Absent when that text exists only as HTML |
| `actionUrl`, `actionLabel` | Main button, always both or neither |
| `hint` | Small print under the button, such as link expiry |

### Email types

Paths are relative to `packages/core/src/modules/` unless they start with `packages/`. `?` marks a field that may be missing.

| Type | Sender | Fields besides the common ones |
|---|---|---|
| `sales.quote.sent` | `sales/api/quotes/send/route.ts:121`, `:360` | `quoteNumber`, `total`, `netTotal`, `taxTotal`, `discountTotal`, `validUntil`, `billingSchedule`?, `customerName`?, `contactName`? |
| `sales.quote.accepted` | `sales/api/quotes/accept/route.ts:229` | `quoteNumber`, `orderNumber` |
| `customer_accounts.invitation.sent` | `customer_accounts/lib/invitationEmail.ts:38` | |
| `customer_accounts.password_reset.requested` | `customer_accounts/lib/authLinkEmails.ts:46` | |
| `customer_accounts.magic_link.requested` | `customer_accounts/lib/authLinkEmails.ts:80` | |
| `customer_accounts.signup.created` | `customer_accounts/api/signup.ts:234` | |
| `customer_accounts.signup.existing` | `customer_accounts/api/signup.ts:169` | |
| `customer_accounts.email_change.verification` | `customer_accounts/api/admin/users/[id]/change-email.ts:291` | |
| `customer_accounts.email_change.notice` | `customer_accounts/api/admin/users/[id]/change-email.ts:333` | |
| `auth.user.invited` | `auth/commands/users.ts:676`, `auth/api/users/resend-invite/route.ts:192` | |
| `auth.password_reset.requested` | `auth/api/reset.ts:166` | |
| `auth.email_change.notice` | `auth/api/profile/route.ts:289` | |
| `notifications.notification.created` | `notifications/lib/strategies/email-delivery-strategy.ts:46` | `notificationTitle`, `notificationText`? |
| `checkout.payment.started` | `packages/checkout/src/modules/checkout/workers/send-email.worker.ts:204` | `firstName`, `amount`, `paymentTitle`, `transactionId` |
| `checkout.payment.succeeded` | same file, `:233` | `firstName`, `amount`, `paymentTitle`, `transactionId` |
| `checkout.payment.failed` | same file, `:264` | `firstName`, `amount`, `paymentTitle`, `transactionId`, `errorMessage`? |
| `customer_groups.approval.requested` | `packages/customer-groups/src/modules/customer_groups/lib/approvalEmails.ts:153` | `amount` |
| `customer_groups.approval.approved` | same call | `amount` |
| `customer_groups.approval.rejected` | same call | `amount` |
| `customer_groups.approval.expired` | same call | `amount` |
| `forms.invitation.sent` | `forms/subscribers/invitation-email.ts:145` | `recipientName`?, `expiresOn`? |

Notes on single emails:

- **Quote.** `total` is the bare amount with currency and, for recurring quotes, the period; today's copy is the sentence "Total: …". Net, tax and discount come from the quote the route has already loaded, and the two names from its customer snapshot. CC copies omit `actionUrl` and `actionLabel`, because the acceptance link belongs to the main recipient only, and carry the CC notice in `hint`.
- **Payment link with its own text.** That text is already HTML, so `body` is absent and the renderer finds it in `html`.
- **Notification.** The standard email can list several actions. The fields carry only the link to the notification center.
- **Failed payment.** Today's email supports `errorMessage`, but nothing in the repository passes one to the worker yet.
- **Form invitation.** The sender passes the type and fields, but the renderer isn't called until the email carries a tenant (see Out of Scope). A resent invitation has no link, since the raw token is no longer known.

## Internationalization (i18n)

No new keys. Senders pass the strings they already translate, except for two kinds of value they don't print today. Quote amounts reuse the formatter and locale the quote route already uses. `expiresOn` uses the shared date formatting with the locale the invitation text was translated to.

## UI/UX

None. Any editor or settings page belongs to the module that provides a renderer.

## Delta

### Capability: system-email-rendering

#### ADDED Requirement: Replace the HTML of a system email

The hub SHALL send the HTML returned by the registered `systemEmailRenderer` in place of the sender's body, with subject, sender, recipient, attachments and headers unchanged.

##### Scenario: A renderer returns HTML

- WHEN a system email has a tenant and the renderer returns `{ html }`
- THEN the provider receives that HTML, with the plain text derived from it

##### Scenario: A queued email is retried

- WHEN a queued email fails with a transient error and is sent again
- THEN the second attempt sends the stored body and does not call the renderer

#### ADDED Requirement: Keep the standard email as the fallback

The hub SHALL send the sender's own body whenever no replacement is available.

##### Scenario: Nothing is registered

- WHEN no module registers `systemEmailRenderer`
- THEN the body handed to the provider is identical to the one sent before this change

##### Scenario: The renderer fails

- WHEN the renderer throws, returns blank HTML, or takes longer than 2,000 ms
- THEN the standard email is sent, and the report contains neither its content nor its recipient

#### ADDED Requirement: Exclude an email from rendering

The hub SHALL NOT call the renderer for an email that has `template: false` or no tenant.

##### Scenario: A person writes a message

- WHEN a user's message is emailed through the platform sender
- THEN the recipient gets the standard message email, even with a renderer registered

## Migration & Backward Compatibility

- **Types** (`BACKWARD_COMPATIBILITY.md` §2): new types and one optional field. Existing callers and third-party transports compile and behave as before; a custom transport that ignores `template` loses nothing.
- **DI** (§9): one new key, which becomes STABLE on release.
- **Function signature:** `prepareSystemEmailBody` gets an optional parameter.
- **Type ids and field keys** are STABLE on release. Adding is allowed; renaming or removing follows the deprecation protocol.
- **Records.** Phase 1 adds the types to `BACKWARD_COMPATIBILITY.md` §2 and the key to §9, with a fragment in `upgrade-notes/unreleased/` that introduces the extension point and says no action is needed. Phase 2 adds the type ids and field keys to §2.
- **Nothing to migrate.** Without a renderer, every outgoing email stays unchanged. To roll back, remove the renderer's registration.

## Out of Scope

**Tenant on form invitations.** `forms/subscribers/invitation-email.ts:145` passes neither tenant nor organization, although the invitation has both. Passing them is what lets a renderer see these emails, but it changes delivery even without one, so it needs its own spec or issue. That work has to settle at least this:

- The email moves to the tenant's own channel when there is one, and fails when that channel is disconnected or has no credentials (`system-email.ts:166`, `:205-206`).
- `OM_SYSTEM_EMAIL_DELIVERY=queued` starts to apply. The invitation would be marked as sent once the email is queued, and a later failure wouldn't reach its `lastError`.
- One request can create 1,000 invitations (`forms/data/validators.ts:451`) and sends them one by one, so a slow renderer would add up.

## Implementation Plan

### Phase 1: Contract and hook

1. Add the types to `packages/shared/src/lib/email/send.ts` and forward `template` in `sendEmail()`.
2. Add the container parameter, the renderer call, the time limit and the failure report to `system-email.ts`; pass the container at the three call sites.
3. Pass `template: false` in `messages/lib/email-sender.ts:182` and `:222`, and in `packages/onboarding/src/modules/onboarding/lib/ready-email.ts:64`. The other onboarding emails carry no tenant.
4. Register a test renderer in `communication_channels` when `OM_ENABLE_TEST_CHANNEL_SEEDING` is on (see Testing Strategy).
5. Document the contract in `communication-channels.mdx`, with a renderer that escapes fields and moves the standard body content into its own document. Add the `BACKWARD_COMPATIBILITY.md` entries and the upgrade note.

Phase 1 is usable alone: a renderer can already restyle every email that has a tenant, by moving its content into a new document. Separate fields come with Phase 2.

### Phase 2: Types and fields

1. Add `template` in `sales`, `customer_accounts`, `auth`, `notifications`, `checkout` and `customer_groups`, one module at a time.
2. Add it in `forms`, ready for the follow-up described above.
3. Publish the type and field tables in the documentation page and in `BACKWARD_COMPATIBILITY.md` §2.

After Phase 2, archive the Delta to `.ai/specs/capabilities/system-email-rendering.md`.

### File Manifest

No phase adds a non-test file under `packages/core/src/modules/`; everything there is an edit.

| File | Phase | Change |
|---|---|---|
| `packages/shared/src/lib/email/send.ts` | 1 | Types, forwarding |
| `packages/core/src/modules/communication_channels/lib/system-email.ts` | 1 | Hook, limit, report |
| `packages/core/src/modules/communication_channels/api/post/test-seed/route.ts` | 1 | Pass the container; accept an optional `template` in `queue-system-email` |
| `packages/core/src/helpers/integration/communicationChannelsFixtures.ts` | 1 | Optional `template` in `queueSystemEmail` |
| `packages/core/src/modules/communication_channels/lib/test-seed.ts`, `di.ts` | 1 | Test renderer behind the existing flag |
| `packages/core/src/modules/messages/lib/email-sender.ts` | 1 | Opt out |
| `packages/onboarding/src/modules/onboarding/lib/ready-email.ts` | 1 | Opt out |
| `apps/docs/docs/framework/modules/communication-channels.mdx`, `BACKWARD_COMPATIBILITY.md` | 1, 2 | Documentation |
| The senders in the type table | 2 | `template` |
| `upgrade-notes/unreleased/<date>-system-email-renderer.md` | 1 | Upgrade note |

### Testing Strategy

**Unit** (`system-email.test.ts`, `send.test.ts`, and the sending modules' own suites):

- No container, no registration, `null`: the body equals today's for React, HTML and text payloads.
- HTML returned: `html`, `text`, `body` and `bodyFormat` all come from it.
- Throwing, failing to construct, blank result, exceeded limit (fake timers): standard body, one report, and neither the error text nor the recipient in the log or telemetry call.
- `template: false` or no `tenantId`: the renderer isn't called. This includes credential emails for super administrators.
- `sendEmail()` forwards `template`, `false` included.
- Each sender in the table passes its type and its fields. CC copies carry no `actionUrl`; the sign-up emails don't contain the submitted name.
- The type and fields of the quote-accepted email and the `ready-email.ts` opt-out are covered only here: the first goes to the address in `ADMIN_EMAIL`, which can't carry the test marker described below, and the second needs a finished workspace.

**Integration.** The test renderer acts only when the recipient's local part contains `test-seed-render`, so other suites keep seeing standard emails. It returns HTML with the type, tenant, organization and escaped fields. It also includes the body it was given, so a second render of the same email would show the marker twice. An address containing `test-seed-render-fail` makes it throw. It registers only when `systemEmailRenderer` is still free, so it never hides a real renderer. Tests create their own records and channel and remove them afterwards.

| Path | Coverage |
|---|---|
| Queued and synchronous delivery | New `TC-CHANNEL-SYSEMAIL-003`: replaced, untouched, failing with fallback, and retried after a transient failure with the marker present once |
| Isolation | Same file: two organizations, each email rendered with its own tenant and organization ids |
| `POST /api/sales/quotes/send` | Extend `TC-SALES-EMAIL-001`; CC copies in `TC-SALES-8460-quote-cc-recipients` |
| Portal invitation, reset, sign-in link, sign-up, address change | Extend `TC-CUSTOMER-EMAIL-001` |
| Staff invitation, reset, address change | Extend `TC-AUTH-EMAIL-001` |
| Notification email | Extend `TC-NOTIF-EMAIL-001` |
| Payment emails | Extend `TC-CHKT-EMAIL-001` |
| Purchase approval emails | Extend `TC-CGRP-038-approval-emails`. It reads the capture written by `sendEmail()`, which runs before the hook, so the new assertions need the hub's own capture (`waitForCapturedSystemEmail`) |
| Message email stays standard | Extend `TC-MSG-EMAIL-001` |

There is no UI path to cover.

## Risks & Impact Review

### Data Integrity Failures

The hook writes nothing. A crash while rendering happens before the provider is called and before a queue row exists, so it has the same outcome as a crash while rendering React today.

### Cascading Failures & Side Effects

A broken renderer affects the look of all emails, not their delivery. The exception is code that blocks the Node.js process, described below.

### Tenant & Data Isolation Risks

Core passes the email's own tenant and organization, and nothing from the request. Loading the right template is the renderer's job, as it is for every tenant-scoped query in a module.

### Migration & Deployment Risks

No migration and no deployment order. Instances with and without a renderer can run side by side during a rollout; an email looks the way the instance that rendered it decided.

### Operational Risks

Fallbacks are quiet for recipients, so operators find them through the two telemetry codes above. No storage is added.

### Risk Register

#### Renderer leaks one tenant's template to another
- **Scenario**: A renderer caches templates without the tenant in the key, or reads the tenant from the container, and a customer of company A gets company B's logo.
- **Severity**: High
- **Affected area**: All system emails of installations with that renderer
- **Mitigation**: The input carries explicit `tenantId` and `organizationId`; the contract forbids other sources; the isolation test shows that core passes the right pair.
- **Residual risk**: Core can't verify a module's queries. This is the same trust any server module already has.

#### Unescaped field becomes HTML
- **Scenario**: A customer name containing markup is printed raw, and the recipient sees a forged link in a genuine company email.
- **Severity**: High
- **Affected area**: Emails with fields, once a renderer is installed
- **Mitigation**: Fields are defined as plain text, never HTML. Renderers must escape them, the documented example does, and anonymous form input is kept out unless today's email prints it.
- **Residual risk**: A careless renderer can still do it. Sanitizing in core would also break valid email markup, such as `<style>` blocks and Outlook comments.

#### Action link is lost
- **Scenario**: A template omits `actionUrl`, and a password reset arrives without its link.
- **Severity**: High
- **Affected area**: Invitations, resets, sign-in links, quotes
- **Mitigation**: The contract requires the link; the renderer can check its templates before they go live or return `null`.
- **Residual risk**: Core doesn't inspect the result, because a link may be legitimately rewritten, for example by click tracking.

#### Sign-in code is lost
- **Scenario**: A renderer keeps only the parts it knows, and drops the code from a one-time sign-in email that arrived without a type. Users with email codes can't sign in.
- **Severity**: High
- **Affected area**: Emails without `template`, above all sign-in codes
- **Mitigation**: The renderer rules require keeping the whole content or returning `null`. The documented example moves the full body. A sender can opt out with `template: false`.
- **Residual risk**: Core can't tell that a code is missing. Whether the sign-in code emails should opt out is a question for the maintainers of that module.

#### Slow renderer delays the caller
- **Scenario**: A renderer waits for a remote service while `customer_groups` holds a transaction and an advisory lock around each email, or while a quote with ten CC recipients is sent one by one.
- **Severity**: Medium
- **Affected area**: Synchronous senders
- **Mitigation**: 2,000 ms limit per email, then the standard body.
- **Residual risk**: The limit applies per email, so ten slow CC copies can add 20 seconds. The abandoned call also keeps running, and it may hold a database connection until it ends.

#### Renderer blocks the process
- **Scenario**: A renderer enters an endless synchronous loop. Timers don't fire, so the limit never applies.
- **Severity**: Medium
- **Affected area**: The whole Node.js process
- **Mitigation**: None in core; any server module can do the same.
- **Residual risk**: Accepted. Running renderers in a separate thread isn't justified for trusted code.

#### Two modules register a renderer
- **Scenario**: Both are enabled, the later one in `modules.ts` wins, and the administrator wonders why the other one's templates have no effect.
- **Severity**: Low
- **Affected area**: Look of emails
- **Mitigation**: The documentation states the rule; `entry.overrides.di` lets an app choose.
- **Residual risk**: No warning is logged, as with any other DI key.

## Final Compliance Report — 2026-12-22

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/onboarding/AGENTS.md`
- `packages/checkout/AGENTS.md`
- `packages/customer-groups/AGENTS.md`
- `AGENTS.md` of `sales`, `auth`, `customer_accounts` and `notifications` in `packages/core/src/modules/`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | No entities |
| root AGENTS.md | Use DI to inject services | Compliant | One optional key |
| root AGENTS.md | Never expose cross-tenant data | Compliant | Explicit scope in the input, no call without a tenant |
| root AGENTS.md | `Money` for every new monetary value | Compliant | Fields are formatted display text; no monetary data field is added |
| root AGENTS.md | Never hard-code user-facing strings | Compliant | Fields reuse translated copy |
| root AGENTS.md | A catch that records an error also reports it | Compliant | `reportTelemetryError` with a fixed error |
| root AGENTS.md | Integration coverage listed and shipped with the feature | Compliant | Testing Strategy |
| packages/core/AGENTS.md | Optional peers degrade gracefully | Compliant | `tryResolve`, standard email otherwise |
| packages/shared/AGENTS.md | No domain imports, narrow exported types | Compliant | Types only |
| packages/shared/AGENTS.md | Ask before adding a shared public type | Pending review | This spec is the request |
| packages/onboarding/AGENTS.md | Ask before changing email semantics | Compliant | The opt-out preserves the current email |
| BACKWARD_COMPATIBILITY.md | §2 and §9: additive changes only | Compliant | See Migration & Backward Compatibility |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | N/A | No data model changes |
| API contracts match UI/UX section | N/A | No UI |
| Risks cover all write operations | Pass | The hook writes nothing |
| Commands defined for all mutations | N/A | No mutations |
| Cache strategy covers all read APIs | N/A | No read APIs; caching templates is up to the renderer |

### Non-Compliant Items

None. Maintainer approval of the new shared types and the DI key is the open gate.

### Verdict

Ready for maintainer review. Implementation starts after approval.

## Changelog

### 2026-12-22
- Initial specification
- After an independent review: moved the tenant on form invitations out of scope; described emails without `template`, including sign-in codes; corrected the telemetry codes; made the DI example process-safe; made the queued test observable; planned the compatibility entries and the upgrade note

### Review — 2026-12-22
- **Reviewer**: Agent (separate session that saw only the spec and the code)
- **Scope**: Split. Form invitations moved out; the hook and the email types stay together
- **Security**: Three High findings (sign-in codes, telemetry codes, form delivery), all addressed above
- **Performance**: Passed. 2,000 ms per email; sequential CC copies are a documented residual risk
- **Cache**: N/A
- **Commands**: N/A
- **Risks**: Two missing cases (sign-in codes, bulk form invitations), both added or moved out of scope
- **Verdict**: Changes requested. The author applied them on the same day; the reviewer has not checked the result
