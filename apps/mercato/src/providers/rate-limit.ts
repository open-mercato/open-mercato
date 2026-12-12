import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'

// Stock settings belong in the deployment environment. For example:
// RATE_LIMIT_ENABLED=true
// RATE_LIMIT_STRATEGY=memory
// RATE_LIMIT_KEY_PREFIX=rl
//
// To opt into an npm or Enterprise cloud rate-limit provider, install its package
// (for example @open-mercato/enterprise-rate-limit-aws-elasticache,
// @open-mercato/enterprise-rate-limit-google-memorystore,
// @open-mercato/enterprise-rate-limit-azure-managed-redis,
// @open-mercato/enterprise-rate-limit-cloudflare-durable-objects, or
// @open-mercato/enterprise-rate-limit-vercel-upstash) and register its gated
// `/registration` helper here, then run `yarn generate`:
//
// import { awsElastiCacheRateLimitProviderRegistration } from '@open-mercato/enterprise-rate-limit-aws-elasticache/registration'
//
// export const rateLimitProviders: RateLimitProviderRegistration[] = [
//   awsElastiCacheRateLimitProviderRegistration({
//     settings: () => ({
//       engine: 'valkey',
//       deploymentMode: 'node-standalone',
//       host: process.env.OM_RATE_LIMIT_AWS_HOST,
//       port: Number(process.env.OM_RATE_LIMIT_AWS_PORT ?? 6379),
//       region: process.env.OM_RATE_LIMIT_AWS_REGION ?? process.env.AWS_REGION,
//       cacheName: process.env.OM_RATE_LIMIT_AWS_CACHE_NAME,
//       authMode: 'iam',
//       userId: process.env.OM_RATE_LIMIT_AWS_IAM_USER_ID,
//     }),
//   }),
// ]
//
// Set OM_RATE_LIMIT_PROVIDER=<provider-id>, OM_RATE_LIMIT_NAMESPACE=<namespace>,
// and OM_RATE_LIMIT_DIGEST_KEY=<shared-secret>. Commercial Enterprise providers
// additionally require OM_ENABLE_ENTERPRISE_MODULES=true and
// OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true.
export const rateLimitProviders: RateLimitProviderRegistration[] = []
