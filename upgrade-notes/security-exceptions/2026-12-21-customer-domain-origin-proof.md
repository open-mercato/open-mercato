---
pr: 13583
surface: "Custom domain activation and trusted proxy origin response contract (STABLE)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Emergency security exception: application-origin proof for custom domains (#8977)

- **Contract and compatibility impact:** Custom-domain activation requires the authenticated origin proof from the application. Previously compatible custom proxies must preserve the current verification metadata and response contract. Existing ownership verification and TLS gating stay in use; no data migration is required.
- **Reason for exception:** Retaining legacy origin-marker-only acceptance as an alternate activation path would leave the trust-boundary issue unresolved. The origin proof requirement must hold on every activation path.
- **Client and operator migration:** See `upgrade-notes/unreleased/2026-12-21-customer-domain-origin-proof.md`.
- **Core-team approval:** Explicit emergency security exception waiver granted by core-team member `@kmrosiek` on 2026-12-26 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13583#issuecomment-8101964483)).
