import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

/**
 * Feature sets a caller may hold to pass an "any of" guard. Each entry is AND-ed
 * (like `requireFeatures`), the entries are OR-ed. The first entry is the route's
 * primary requirement and is the one reported back on a 403.
 */
export type FeatureAlternatives = ReadonlyArray<readonly string[]>

/** Deal metadata reads (pipelines, pipeline stages) are also open to deal viewers. */
export const DEAL_METADATA_READ_FEATURES: readonly string[] = ['customers.deals.view']

/** Who may list pipelines and pipeline stages: `customers.pipelines.view`, or `customers.deals.view` (a deal picks its pipeline and stage). */
export const PIPELINE_READ_FEATURE_ALTERNATIVES: FeatureAlternatives = [['customers.pipelines.view'], DEAL_METADATA_READ_FEATURES]

/**
 * Returns the first feature set the caller holds, or `null` when none matches.
 *
 * Route metadata `requireFeatures` is AND-only, so a route that must accept one
 * of several grants declares only `requireAuth` and calls this from its handler.
 * It mirrors the API dispatcher's feature check: the same organization the
 * dispatcher would check (`resolveFeatureCheckContext`), and, for the granted
 * set, the same feature-narrowed organization scope bound to the request, so the
 * handler's later `resolveOrganizationScopeForRequest` call sees the scope it
 * would have seen behind `requireFeatures`.
 */
export async function resolveGrantedFeatureAlternative(input: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  request: Request
  alternatives: FeatureAlternatives
}): Promise<readonly string[] | null> {
  const { container, auth, request, alternatives } = input
  if (!auth?.sub) return null
  const rbac = container.resolve<RbacService>('rbacService')
  // No `requiredFeatures` here: this call only resolves the organization to check
  // and must not bind a feature-narrowed scope for a set the caller may not hold.
  const base = await resolveFeatureCheckContext({ container, auth, request })
  const scope = {
    tenantId: base.scope.tenantId ?? auth.tenantId ?? null,
    organizationId: base.organizationId,
  }
  for (const features of alternatives) {
    if (!features.length) continue
    const granted = await rbac.userHasAllFeatures(auth.sub, [...features], scope)
    if (!granted) continue
    await resolveFeatureCheckContext({ container, auth, request, requiredFeatures: features })
    return features
  }
  return null
}

/**
 * Any-of guard for an API handler. Returns `null` when the caller holds at least
 * one of `alternatives`, otherwise the same `403` body the API dispatcher sends
 * for a failed `requireFeatures` check (naming the primary requirement).
 */
export async function requireAnyFeatureSet(
  request: Request,
  alternatives: FeatureAlternatives,
): Promise<NextResponse | null> {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(request)
  if (!auth) {
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const container = await createRequestContainer()
  const granted = await resolveGrantedFeatureAlternative({ container, auth, request, alternatives })
  if (granted) return null
  return NextResponse.json(
    { error: translate('api.errors.forbidden', 'Forbidden'), requiredFeatures: [...(alternatives[0] ?? [])] },
    { status: 403 },
  )
}
