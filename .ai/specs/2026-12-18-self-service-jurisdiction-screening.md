# Self-service jurisdiction screening

Status: Ready for review
Issue: [#2407](https://github.com/open-mercato/open-mercato/issues/2407)

## TL;DR

Allow operators to configure email domain and top-level domain rules that stop public signup and email verification before a new workspace is provisioned. Return one neutral English notice, log the decision, and emit a typed internal event.

## Overview and problem statement

Self-service onboarding accepts a work email and sends a verification link. Following that link can create a tenant and seed demo data. Operators need to apply their approved eligibility policy before either step advances the request. The current signup form collects an organization name and has no company country field.

## Proposed solution

Use the server-only environment variable `OM_ONBOARDING_JURISDICTION_RULES` to hold an ordered JSON array of strict rules. Each rule has a unique `id`, a `kind` of `domain` or `tld`, a DNS `value`, and an optional English `message`. A domain matches itself and its subdomains on DNS-label boundaries. A TLD matches the last label. Matching is case-insensitive, and the first match supplies the response message. An unset variable or an explicit empty array preserves current behavior. A provided malformed value, unsupported criterion, or failed evaluation stops signup with a generic unavailable notice.

The operator supplies all policy and jurisdiction-specific wording; no sanctions list or jurisdiction-specific legal copy is hardcoded in the repository. The default denial message is "We are unable to provide services for this signup." It comes from the English onboarding locale regardless of requested locale. Document `OM_ONBOARDING_JURISDICTION_RULES` in `packages/onboarding/AGENTS.md`, `apps/mercato/.env.example`, and `packages/create-app/template/.env.example` (keeping the create-app template in sync).

## Architecture

Evaluate validated email input before the signup handler (`POST /api/onboarding/onboarding`) looks up an account, writes an onboarding request, or enqueues outbound email. In the verification handler (`GET /api/onboarding/onboarding/verify`), evaluate the stored email after token and request-state validation and before taking a pending request's processing lease. The second check applies current rules to pending links. Existing provisioned-workspace recovery and sign-in paths continue using their current authorization and state checks. Both self-service and demo workspace creation use this verification handler.

Use a structured, installation-level audit log with UTC time, rule ID, decision reason, phase, and the matched email domain when applicable. Log no email local part, credentials, token, IP address, or configured message. Declare `onboarding.signup.blocked` with `createModuleEvents` (`packages/onboarding/src/modules/onboarding/events.ts`, `persistent: true`). The persistent internal event carries time, rule ID when matched, decision reason, and phase. A reporting error cannot authorize provisioning. The log collector provides operational retention and access control.

## Data models

No database or tenant-setting changes. The rules are process configuration. The event and log apply before a tenant exists.

## API contracts and UI

| Entry point | Rule match | Invalid configuration or evaluation failure |
| --- | --- | --- |
| `POST /api/onboarding/onboarding` | `403` and the existing `{ ok: false, error }` envelope | `503` and the existing error envelope |
| `GET /api/onboarding/onboarding/verify` | `403` with the English notice as plain text | `503` with the generic English notice as plain text |

Send `Content-Language: en` and `Cache-Control: no-store` response headers on both `403` and `503` outcomes. `OnboardingPageClient` sends `x-om-forbidden-redirect: 0` on `POST /api/onboarding/onboarding` so `apiFetch` returns `403` directly to the signup form's existing error alert rather than triggering the global forbidden handler or warning log. A verification link displays the notice directly and keeps the token, rule and wording out of redirect parameters. No email is sent in response to a denial.

## Risks and impact review

| Scenario | Severity | Affected area | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| Policy typo or malformed JSON in `OM_ONBOARDING_JURISDICTION_RULES` | High | Public signup and pending verification (`packages/onboarding`) | Fail closed (`503`), validate the entire rules array before matching, and log an internal error code omitting the raw configuration. | New signups are paused until the operator corrects the env var. |
| Misclassification by email domain or TLD | Medium | Prospective applicants (`packages/onboarding`) | Keep screening opt-in with no hardcoded list; operators own legal/compliance review of criteria and notice copy; reject unsupported criteria (`country`, `ip`). | Applicants using personal or misclassified domains may require manual onboarding. |
| Pending verification link denied after policy update | Low | Verification handler (`GET /api/onboarding/onboarding/verify`) | Check screening before taking a processing lease; denied requests remain pending for normal expiry or retry if policy changes, creating no workspace or lease. | Already-provisioned workspaces are unaffected by later rule changes by design. |
| Configuration drift across app replicas | Medium | Multi-replica deployments | Document replica-consistent rollout in `packages/onboarding/AGENTS.md` and `.env.example`. | Inconsistent env configuration across pods yields inconsistent enforcement until converged. |

## Migration & backward compatibility

Opt-in server configuration and an additive event and error outcome. Existing signup inputs, success responses, routes, scopes and persisted records remain compatible. Rollout requires updating process configuration consistently across replicas. No data migration is needed.

## Resolved assumptions (autonomous defaults)

| Decision | Default | Rationale |
| --- | --- | --- |
| Country and IP inputs | Screen email criteria | The form has no company country and IP hints are optional in #2407. |
| Configuration | Unset or `[]` disables screening. A supplied invalid value blocks new signup (`503`). | Existing installations preserve behavior and a bad policy cannot allow new provisioning. |
| Production ruleset & notice wording | Opt-in mechanism ships without hardcoded sanctions lists or jurisdiction-specific legal copy; operators obtain legal/compliance sign-off before deploying live rules in `OM_ONBOARDING_JURISDICTION_RULES`. | Keeps code/spec review unblocked while preserving the compliance review requirement prior to live policy rollout. |

## Acceptance criteria

- Unset or `[]` `OM_ONBOARDING_JURISDICTION_RULES` preserves existing signup and verification behavior unchanged.
- A matching `domain` (exact or subdomain on DNS-label boundary) or `tld` (last DNS label) rule blocks `POST /api/onboarding/onboarding` with `403` JSON `{ ok: false, error }` before account lookup, DB writes, or email enqueue, and displays the English notice cleanly in `OnboardingPageClient`'s error alert.
- A matching rule blocks `GET /api/onboarding/onboarding/verify` for pending requests with `403` `text/plain` English notice before taking a processing lease, while preserving existing completed-workspace recovery.
- A malformed rule set or evaluation error fails closed with `503` on both endpoints and logs no raw config or email local part.
- Blocked attempts write a minimized structured audit log and emit persistent `onboarding.signup.blocked`; logging or event emission failures never permit provisioning.
- `OM_ONBOARDING_JURISDICTION_RULES` is documented in `packages/onboarding/AGENTS.md`, `apps/mercato/.env.example`, and `packages/create-app/template/.env.example`.
- Unit, route, and Playwright integration tests cover allowed signup, domain/TLD denial in signup UI, pending verification denial with no workspace/lease created, and fail-closed `503` behavior using synthetic rules.

## Implementation plan

1. Add validated policy evaluation, English notices, audit logging, and the typed event.
2. Connect the signup and pending verification routes ahead of their write boundaries, pass `x-om-forbidden-redirect: 0` in `OnboardingPageClient`, and document operator configuration.
3. Exercise matching, malformed configuration and reporting with unit tests. Use targeted integration coverage for denied signup and the rendered signup error, denied pending verification with no workspace or lease, and unaffected signup for an allowed domain. Use synthetic criteria in an isolated runtime.

## Final compliance report

Design review checked existing onboarding paths, `apiFetch` `403` handling, additive contracts, pre-tenant scoping, English i18n, `.env.example` template sync, and data minimization. Unit, integration and browser evidence belong to the implementation PR.

## Changelog

- 2026-12-23 — Clarified `OnboardingPageClient` `x-om-forbidden-redirect: 0` `403` handling, `Content-Language`/`Cache-Control` headers, `.env.example` template sync, structured risk table, measurable acceptance criteria, and separation of opt-in mechanism readiness from live operator policy rollout.
- 2026-12-18 — Proposed configurable pre-provisioning signup screening.
