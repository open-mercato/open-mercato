---
pr: 13583
surface: "Custom domain activation and trusted proxy origin response contract (STABLE)"
classification: STABLE
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Requested emergency security exception: application-origin proof for custom domains (#8977)

- **Contract and compatibility impact:** Custom-domain activation requires the authenticated origin proof from the application. Previously compatible custom proxies must preserve the current verification metadata and response contract. Existing ownership verification and TLS gating stay in use; no data migration is required.
- **Reason for exception request:** Retaining legacy origin-marker-only acceptance as an alternate activation path would leave the trust-boundary issue unresolved. The origin proof requirement must hold on every activation path.
- **Client and operator migration:** See `upgrade-notes/unreleased/2026-12-21-customer-domain-origin-proof.md`.
- **Core-team approval:** Pending explicit named human sign-off in PR #13583. This record requests the exception and does not record approval.
