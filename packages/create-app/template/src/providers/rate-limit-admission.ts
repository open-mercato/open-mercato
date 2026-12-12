import type { RateLimitAdmissionProviderRegistration } from '@open-mercato/shared/lib/ratelimit/admission'

/**
 * Optional regional/edge request-admission rate-limit providers.
 *
 * Complementary to `RateLimiterService` (which owns full counter stores,
 * auth resets, and `requireShared` enforcement). Selected at runtime via
 * `OM_RATE_LIMIT_ADMISSION_PROVIDER` (default unset = disabled).
 *
 * Registration is static and side-effect free. Keep this file server-only and
 * run `yarn generate` after adding, moving, or removing providers.
 *
 * Example (Enterprise Vercel Firewall SDK):
 * ```ts
 * import { vercelFirewallRateLimitAdmissionRegistration } from '@open-mercato/enterprise-rate-limit-vercel-firewall/registration'
 *
 * export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = [
 *   vercelFirewallRateLimitAdmissionRegistration({
 *     settings: (env) => ({
 *       host: env.OM_RATE_LIMIT_VERCEL_FIREWALL_HOST ?? '',
 *       developmentHost: env.OM_RATE_LIMIT_VERCEL_FIREWALL_DEV_HOST,
 *       timeoutMs: Number(env.OM_RATE_LIMIT_VERCEL_FIREWALL_TIMEOUT_MS ?? 1500),
 *       policies: {
 *         'api.customers.write': {
 *           ruleId: 'om-customers-write',
 *           identityScope: 'tenant',
 *           routes: [{ path: '/customers/*', methods: ['POST', 'PUT', 'PATCH', 'DELETE'] }],
 *         },
 *       },
 *     }),
 *   }),
 * ]
 * ```
 */
export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = []
