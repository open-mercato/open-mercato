---
pr: 14523
spec: .ai/specs/enterprise/2026-11-26-sso-verified-email-domains.md
---

## SSO sign-in requires verified ownership for returned email domains and guards listed domains (#14523)

No database migration.

- Under default domain ownership enforcement (`OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION` unset or not `'true'`), OIDC callbacks and SSO account resolution now require an unreleased, verified DNS TXT domain proof (`sso_domain_proofs`) owned by the authenticating SSO configuration for the **returned email domain** from the IdP — not only the domain used to initiate sign-in. Multi-domain SSO configurations where the IdP returns a secondary domain (`b.com`) after initiation on a primary verified domain (`a.com`) must complete DNS verification for `b.com` before users with `@b.com` addresses can sign in, link, or JIT-provision.
- Self-service profile email changes (`PUT /api/auth/profile` / `auth.users.update`) are now blocked (`403`) for every domain listed in `allowedDomains` on any non-deleted SSO configuration within the user's tenant or organization, including pending, unverified, released, and inactive (draft/deactivated) configurations. Administrators can still update user emails via user management, or remove unintended domains from draft SSO configurations.
