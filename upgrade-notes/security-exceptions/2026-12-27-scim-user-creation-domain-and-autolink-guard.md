---
pr: 14483
surface: "SCIM user creation API POST /api/sso/scim/v2/Users (STABLE §7)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md
---

## SCIM user creation allowedDomains and autoLinkByEmail enforcement (2026-12-27, #14483)

STABLE §7: `POST /api/sso/scim/v2/Users` now refuses with HTTP `403` (localized SCIM error detail) any request whose email domain — or matched existing user's email domain — is not in `SsoConfig.allowedDomains` (including configurations with an empty domain list), and refuses with HTTP `403` any attempt to link an unlinked existing user when `SsoConfig.autoLinkByEmail` is `false`. Previously accepted SCIM create/link requests with unchanged URLs and payloads can stop provisioning after upgrade when their domain is not configured or auto-link is disabled.

**Qualifying security argument.** Because `AccountLinkingService.resolveUser` returns early on an existing `SsoIdentity` link, keeping the unguarded SCIM creation/linking behavior behind a deprecation bridge would leave the vulnerability directly exploitable: a SCIM token holder could bind an existing local account to an arbitrary `idpSubject` and bypass both sign-in `autoLinkByEmail` and `allowedDomains` protections.

**Migration & audit.** SCIM clients keep the same endpoint and payload shape, scoped to configured `allowedDomains`, and handle HTTP `403` refusals. Operators verify `allowed_domains` and `auto_link_by_email` on all active SCIM-enabled `sso_configs` before rollout and audit historical `sso_identities` (`provisioning_method = 'scim'`), `sso_user_deactivations`, and active `sessions` for unauthorized links outside policy.

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-27 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14483#issuecomment-8126380656)). See the [upgrade guide](../unreleased/2026-12-27-scim-autolink-and-allowed-domains-guard.md) and [compatibility rationale](../../.ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md#migration--backward-compatibility).
