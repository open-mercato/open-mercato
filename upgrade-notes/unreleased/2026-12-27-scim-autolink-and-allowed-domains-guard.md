---
pr: 14483
spec: .ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md
---

## Enforce allowedDomains and autoLinkByEmail on SCIM user creation (#14483)

No database migration.

`POST /api/sso/scim/v2/Users` now enforces the SSO configuration's `allowedDomains` and `autoLinkByEmail` policy inside the locked configuration transaction:

- Requests whose email domain (or matched existing user's email domain) is not in `allowedDomains` — including configurations with an empty `allowedDomains` list — now return HTTP `403` instead of provisioning or linking the account.
- Requests matching an existing unlinked local account while `autoLinkByEmail` is `false` now return HTTP `403` before creating any `SsoIdentity` or `SsoUserDeactivation` record.
- Existing `externalId` idempotency (`200`), already-linked conflicts (`409`), and creating brand-new users on allowed domains while `autoLinkByEmail` is `false` (`201`) keep their existing behavior.

**Why no deprecation bridge.** Because `AccountLinkingService.resolveUser` returns early whenever an `SsoIdentity` already exists, retaining the unguarded SCIM creation path during a deprecation window would leave the vulnerability exploitable: any SCIM token holder could link an existing local user to an attacker-controlled `idpSubject` even when `autoLinkByEmail` is disabled or the email domain is disallowed.

**Clients.** Continue using the same SCIM endpoint URL and payload schema. Scope IdP provisioning rules to domains listed in `allowedDomains`, ensure `autoLinkByEmail` reflects your intended account-linking policy, and treat HTTP `403` policy refusals as terminal configuration errors rather than retrying indefinitely.

**Operators.** Before upgrading, review every active SCIM-enabled `sso_configs` row to ensure `allowed_domains` contains every domain that SCIM should provision (an empty `allowed_domains` list will reject all new/linking SCIM `POST /api/sso/scim/v2/Users` calls) and verify `auto_link_by_email` matches organization policy. Audit existing SCIM-provisioned `sso_identities` (`provisioning_method = 'scim'`), `sso_user_deactivations`, and active `sessions` for links created outside configured `allowed_domains` or while `auto_link_by_email` was disabled, and remove unauthorized identities and revoke affected sessions.

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-27 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14483#issuecomment-8126380656)). See the [security exception record](../security-exceptions/2026-12-27-scim-user-creation-domain-and-autolink-guard.md) and [compatibility rationale](../../.ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md#migration--backward-compatibility).
