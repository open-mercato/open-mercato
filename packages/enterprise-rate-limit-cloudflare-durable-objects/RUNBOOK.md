# Cloudflare Durable Objects Rate-Limit Provider Runbook

## First Release Profile & Qualification Status

| Profile | Architecture | Auth | TLS | Live Qualification |
| --- | --- | --- | --- | --- |
| `cf-sqlite-do-hmac` | Pre-bundled Companion Worker + SQLite `MercatoRateLimitBucketDO` | HMAC-SHA256 (dual-secret rotation) or Cloudflare Access + HMAC | Required HTTPS (`https://...`) | `blocked` (unit + full Worker/DO conformance verified locally; live Cloudflare Worker sandbox qualification pending) |

## Deployment

1. Copy `worker/wrangler.jsonc` and point `main` at `dist/worker/index.js`.
2. Set Worker secrets via Wrangler:
   - `wrangler secret put OM_RATE_LIMIT_CF_SIGNING_SECRET` (minimum 32 random bytes)
   - Set `OM_RATE_LIMIT_NAMESPACE` to match the Open Mercato deployment's `OM_RATE_LIMIT_NAMESPACE`.
3. Deploy with `wrangler deploy`.
4. **WAF ingress pre-filter:** Place Cloudflare Access (`authMode: 'access-and-hmac'`) and a coarse Cloudflare WAF ingress rate-limit rule in front of the Worker URL so high-cardinality DDoS or credential-stuffing floods are shed at the edge before Durable Object routing or alarm billing.
5. **Zero-downtime HMAC rotation:** Set `OM_RATE_LIMIT_CF_SIGNING_SECRET_PREVIOUS` to the current secret, update `OM_RATE_LIMIT_CF_SIGNING_SECRET` to the new secret, roll Open Mercato replicas to the new secret, then clear `_PREVIOUS`.
