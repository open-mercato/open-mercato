import type { AccessSubject } from '@open-mercato/shared/lib/access'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveDimensionReach, type DimensionReach } from '../lib/dimensions'
import { resolveAccessSubjectPrincipalId } from '../lib/principal'
import type { RestrictionScope } from '../lib/resolution'

export const ACCESS_SCOPE_HELPER_DI_KEY = 'accessScope'

export type AccessScopeValuesOfOptions = {
  features?: readonly string[]
}

export type AccessScopeHelper = {
  valuesOf: (code: string, subject: AccessSubject, options?: AccessScopeValuesOfOptions) => Promise<DimensionReach>
}

type RestrictionRbac = {
  userHasAllFeatures: (userId: string, required: string[], scope: { tenantId: string | null; organizationId: string | null }) => Promise<boolean>
  resolveFeatureRestrictionScope?: (
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<RestrictionScope>
}

const DENIED: DimensionReach = { unrestricted: false, values: [] }

export function createAccessScopeHelper(container: SoftResolver): AccessScopeHelper {
  return {
    async valuesOf(code, subject, options) {
      if (subject.kind === 'system') return { unrestricted: true }
      const features = Array.from(new Set(options?.features ?? subject.requiredFeatures))
      if (features.length === 0) {
        throw new Error('[internal] accessScope.valuesOf needs at least one feature (subject.requiredFeatures or options.features)')
      }
      const rbacService = tryResolve<RestrictionRbac>(container, 'rbacService')
      if (!rbacService || typeof rbacService.resolveFeatureRestrictionScope !== 'function') return DENIED
      const principalId = resolveAccessSubjectPrincipalId(subject)
      const held = await rbacService.userHasAllFeatures(principalId, features, {
        tenantId: subject.tenantId,
        organizationId: subject.effectiveOrganizationId ?? null,
      })
      if (!held) return DENIED
      const restrictions = await rbacService.resolveFeatureRestrictionScope(principalId, features, { tenantId: subject.tenantId })
      return resolveDimensionReach([{ held: true, restrictions }], code)
    },
  }
}
