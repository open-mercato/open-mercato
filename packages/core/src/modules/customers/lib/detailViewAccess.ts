import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

type ContainerLike = {
  resolve: (name: string) => unknown
}

type AuthLike = {
  sub?: string | null
  userId?: string | null
  keyId?: string | null
} | null | undefined

type FeatureScope = {
  tenantId: string | null
  organizationId: string | null
}

function resolveCustomersActorId(auth: AuthLike): string | null {
  if (typeof auth?.sub === 'string' && auth.sub.trim().length > 0) return auth.sub.trim()
  if (typeof auth?.userId === 'string' && auth.userId.trim().length > 0) return auth.userId.trim()
  if (typeof auth?.keyId === 'string' && auth.keyId.trim().length > 0) {
    const trimmedKeyId = auth.keyId.trim()
    return trimmedKeyId.startsWith('api_key:') ? trimmedKeyId : `api_key:${trimmedKeyId}`
  }
  return null
}

export async function callerCanViewDealTitles(
  container: ContainerLike,
  auth: AuthLike,
  scope: FeatureScope,
): Promise<boolean> {
  const actorId = resolveCustomersActorId(auth)
  if (!actorId) return false
  try {
    const rbac = container.resolve('rbacService') as Pick<RbacService, 'userHasAllFeatures'> | undefined
    if (!rbac || typeof rbac.userHasAllFeatures !== 'function') return false
    return await rbac.userHasAllFeatures(actorId, [viewFeatures.deals], scope)
  } catch (error) {
    reportTelemetryError(error, { module: 'customers', code: 'customers.deal_title_access_check_failed' })
    return false
  }
}

const viewFeatures = {
  activities: 'customers.activities.view',
  deals: 'customers.deals.view',
  interactions: 'customers.interactions.view',
  people: 'customers.people.view',
} as const

const includePermissions = {
  activities: 'activities',
  addresses: 'activities',
  comments: 'activities',
  deals: 'deals',
  interactions: 'interactions',
  people: 'people',
  todos: 'interactions',
} as const

export async function resolveCustomerDetailView(
  rbac: Pick<RbacService, 'getGrantedFeatures'>,
  userId: string,
  scope: { tenantId: string | null; organizationId: string | null },
  request: Request,
) {
  const grantedFeatures = await rbac.getGrantedFeatures(userId, scope)
  const subject = { grantedFeatures }
  const view = {
    activities: authorizeFeatures([viewFeatures.activities], subject),
    deals: authorizeFeatures([viewFeatures.deals], subject),
    interactions: authorizeFeatures([viewFeatures.interactions], subject),
    people: authorizeFeatures([viewFeatures.people], subject),
  }

  const requested = new Set(
    new URL(request.url).searchParams.getAll('include')
      .flatMap((include) => include.split(','))
      .map((token) => token.trim().toLowerCase()),
  )
  if (requested.has('notes')) requested.add('comments')
  if (requested.has('tasks')) requested.add('todos')

  const include = new Set(
    (Object.keys(includePermissions) as Array<keyof typeof includePermissions>)
      .filter((relation) => requested.has(relation) && view[includePermissions[relation]]),
  )
  const cacheAccess = Object.entries(view)
    .filter(([, allowed]) => allowed)
    .map(([feature]) => feature)
    .join(',')

  return { view, include, cacheAccess }
}
