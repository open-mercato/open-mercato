import { idNamespace, parseAnchorDate, resolveProductCount, resolveServiceCount } from '../generator'
import { PERF_V1, type PerfTier } from '../profile'
import { buildPlaceholderRefs } from '../setup'
import type { GeneratorContext } from '../types'

export const TEST_TENANT_ID = '11111111-1111-4111-8111-111111111111'
export const TEST_ORG_ID = '22222222-2222-4222-8222-222222222222'
export const TEST_ANCHOR = '2026-11-26'

export function buildTestContext(
  overrides: { tier?: PerfTier; scale?: number; seed?: number; productCount?: number; serviceCount?: number } = {},
): GeneratorContext {
  const tier = overrides.tier ?? 'XS'
  const seed = overrides.seed ?? 42
  const scale = overrides.scale ?? 1
  const scope = { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID }
  const productCount = overrides.productCount ?? resolveProductCount(PERF_V1, tier, scale)
  const serviceCount = overrides.serviceCount ?? resolveServiceCount(PERF_V1, productCount)
  const namespace = idNamespace({ profile: PERF_V1, seed, scope })
  return {
    profile: PERF_V1,
    tier,
    seed,
    anchor: parseAnchorDate(TEST_ANCHOR),
    scale,
    scope,
    productCount,
    serviceCount,
    refs: buildPlaceholderRefs(namespace, PERF_V1),
  }
}
