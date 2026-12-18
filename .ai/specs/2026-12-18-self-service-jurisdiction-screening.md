# Self-service jurisdiction screening

Status: Draft
Issue: [#2407](https://github.com/open-mercato/open-mercato/issues/2407)

## TL;DR

Allow operators to configure email domain and top-level domain rules that stop public signup and email verification before a new workspace is provisioned. Return one neutral English notice, log the decision, and emit a typed internal event.

## Overview and problem statement

Self-service onboarding accepts a work email and sends a verification link. Following that link can create a tenant and seed demo data. Operators need to apply their approved eligibility policy before either step advances the request. The current signup form collects an organization name and has no company country field.

## Proposed solution

Use the server-only environment variable `OM_ONBOARDING_JURISDICTION_RULES` to hold an ordered JSON array of strict rules. Each rule has a unique `id`, a `kind` of `domain` or `tld`, a DNS `value`, and an optional English `message`. A domain matches itself and its subdomains on DNS-label boundaries. A TLD matches the last label. Matching is case-insensitive, and the first match supplies the response message. An unset variable or an explicit empty array preserves current behavior. A provided malformed value, unsupported criterion, or failed evaluation stops signup with a generic unavailable notice.

The operator supplies all policy and jurisdiction-specific wording. The default denial message is “We are unable to provide services for this signup.” It comes from the English onboarding locale regardless of requested locale.

## Architecture

Evaluate validated email input before the signup handler looks up an account, writes an onboarding request, or sends email. In the verification handler, evaluate the stored email after token and request-state validation and before taking a pending request's processing lease. The second check applies current rules to pending links. Existing provisioned-workspace recovery and sign-in paths continue using their current authorization and state checks. Both self-service and demo workspace creation use this verification handler.

Use a structured, installation-level audit log with UTC time, rule ID, decision reason, phase, and the matched email domain when applicable. Log no email local part, credentials, token, IP address, or configured message. Declare `onboarding.signup.blocked` with `createModuleEvents`. The persistent internal event carries time, rule ID when matched, decision reason, and phase. A reporting error cannot authorize provisioning. The log collector provides operational retention and access control.

## Data models

No database or tenant-setting changes. The rules are process configuration. The event and log apply before a tenant exists.

## API contracts and UI

| Entry point | Rule match | Invalid configuration or evaluation failure |
| --- | --- | --- |
| `POST /api/onboarding/onboarding` | `403` and the existing `{ ok: false, error }` envelope | `503` and the existing error envelope |
| `GET /api/onboarding/onboarding/verify` | `403` with the English notice as plain text | `503` with the generic English notice as plain text |

Send English language and no-store response headers. The signup form uses its existing error area. A verification link displays the notice directly and keeps the token, rule and wording out of redirect parameters. No email is sent in response to a denial.

## Risks and impact review

- A policy typo can make new signup temporarily unavailable. Validate the entire rules array before matching and use an internal error code that omits the raw configuration.
- Domain-based eligibility can misclassify applicants. Operators own review of criteria and notice copy. IP and country are outside the current input contract. A rule for an unsupported criterion is rejected.
- Requests denied during verification remain pending for normal expiry or retry if the operator corrects the policy. Denials create neither a workspace nor a processing lease.
- All app replicas must receive the same approved rule set.

## Migration & backward compatibility

Opt-in server configuration and an additive event and error outcome. Existing signup inputs, success responses, routes, scopes and persisted records remain compatible. Rollout requires updating process configuration consistently across replicas. No data migration is needed.

## Resolved assumptions (autonomous defaults)

| Decision | Default | Rationale |
| --- | --- | --- |
| Country and IP inputs | Screen email criteria | The form has no company country and IP hints are optional in #2407. |
| Configuration | Unset disables screening. A supplied invalid value blocks new signup. | Existing installations preserve behavior and a bad policy cannot allow new provisioning. |
| Release readiness | ⚠ NEEDS HUMAN CONFIRMATION — the operator's legal/compliance owner reviews the contemplated live criteria and wording before release. | This design and its checks use synthetic rules. Maintain the draft guard while confirmation is outstanding. |

## Implementation plan

1. Add validated policy evaluation, English notices, audit logging, and the typed event.
2. Connect the signup and pending verification routes ahead of their write boundaries and document operator configuration.
3. Exercise matching, malformed configuration and reporting with unit tests. Use targeted integration coverage for denied signup and the rendered signup error, denied pending verification with no workspace or lease, and unaffected signup for an allowed domain. Use synthetic criteria in an isolated runtime.

## Final compliance report

Design review checked existing onboarding paths, additive contracts, pre-tenant scoping, English i18n and data minimization. Unit, integration and browser evidence belong to the implementation PR.

## Changelog

- 2026-12-18 — Proposed configurable pre-provisioning signup screening.
