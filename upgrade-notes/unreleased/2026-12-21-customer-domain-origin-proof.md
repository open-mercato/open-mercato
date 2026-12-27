---
pr: 13583
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Custom-domain activation requires a valid application origin proof (#8977)

The custom-domain health check now requires an authenticated application-origin response. The existing TLS gating endpoint and response marker remain in use. A successful response from an unrelated endpoint, including a response with only the legacy marker, cannot activate a domain.

**Operators.** Update and restart the app and domain verification workers together. Keep the existing `DOMAIN_CHECK_SECRET` configured at the trusted application ingress; do not distribute it to customer endpoints. Custom reverse-proxy deployments must preserve the hostname, `X-Domain-Check-Nonce` request metadata and the application's configured origin response header with its `-Proof` companion end to end, without caching or rewriting verification responses. Use the documented trusted-ingress setup, including server-side credential injection, and verify a legitimate staging custom-domain lifecycle before production traffic is reopened. If the deployment cannot produce the proof, keep affected custom domains inactive and use the platform portal URL until the ingress is compatible.

**Clients and administrators.** Continue the existing ownership-verification workflow. After deploying and verifying compatible proxy configuration, retry a pending custom-domain activation. If verification reports that the origin proof is missing, contact the deployment operator to update the proxy instead of overriding the check. No stored mappings or customer data are migrated by this change.
