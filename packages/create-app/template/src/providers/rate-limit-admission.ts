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
 */
export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = []
