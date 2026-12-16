---
pr: 12786
surface: "Custom domain routing & customer_domain_mappings lifecycle (STABLE §7, §8)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Emergency Security Exception: Require DNS TXT Ownership Proof for Legacy Custom Domains (#9146)

- **Vulnerability closed:** Legacy custom domains verified solely by a shared CNAME/A target allowed cross-tenant domain hijacking without proving DNS ownership of the hostname.
- **Compatibility impact:** `Migration20261216120000_customer_accounts` resets pre-cutover `active`, `verified`, and `tls_failed` rows in `domain_mappings` back to `pending` and clears `verified_at`, requiring mapping-specific TXT ownership verification before routing or TLS issuance resumes. New service cache namespaces prevent stale pre-cutover cache entries from serving unverified routes. For seven days after migration, workers retain expired legacy mapping rows for re-registration. Re-registering within that window under the same organization emits `customer_accounts.domain_mapping.replaced` so storefront bindings in `@open-mercato/ecommerce` automatically rebind.
- **Why no deprecation bridge is safe:** Continuing to route or issue TLS certificates for legacy mappings without DNS TXT ownership proof leaves the cross-tenant domain takeover vector active.
- **Upgrade note:** See `upgrade-notes/unreleased/2026-12-16-customer-domains-txt-proof.md` for operator rollout and fail-closed rollback procedures.
- **Maintainer approval:** Explicit emergency compatibility waiver granted by `@pkarw` on 2026-12-16.
