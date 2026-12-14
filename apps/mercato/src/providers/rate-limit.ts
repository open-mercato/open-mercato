import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import { memoryRateLimitProviderRegistration } from '@open-mercato/rate-limit-provider-memory'
import { redisRateLimitProviderRegistration } from '@open-mercato/rate-limit-provider-redis'

// Default MIT open-source rate-limit providers registered out of the box:
// - `open-mercato/memory` (@open-mercato/rate-limit-provider-memory) — default single-instance limiter
// - `open-mercato/redis`  (@open-mercato/rate-limit-provider-redis)  — stock Redis limiter (REDIS_URL)
//
// Leave OM_RATE_LIMIT_PROVIDER unset to keep RATE_LIMIT_STRATEGY ('memory' | 'redis')
// backed by these default packages, or set OM_RATE_LIMIT_PROVIDER explicitly
// (along with OM_RATE_LIMIT_NAMESPACE and OM_RATE_LIMIT_DIGEST_KEY).
//
// To add a commercial Enterprise cloud provider, install its package (for example
// @open-mercato/enterprise-rate-limit-aws-elasticache, -google-memorystore,
// -azure-managed-redis, -cloudflare-durable-objects, or -vercel-upstash), append its
// gated `/registration` helper below, and run `yarn generate`.
export const rateLimitProviders: RateLimitProviderRegistration[] = [
  memoryRateLimitProviderRegistration(),
  redisRateLimitProviderRegistration(),
]
