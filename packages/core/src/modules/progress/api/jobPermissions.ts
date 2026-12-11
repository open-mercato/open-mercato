import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext, resolveFeatureScopedOrganizationIds } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { ProgressListViewer } from '../lib/progressService'
import type { ProgressJob } from '../data/entities'
import { hasWritableProgressScope, resolveProgressRequestScope } from './requestScope'

export const progressCancelFeatures = ['progress.cancel']

function createProgressManageCheck(container: AwilixContainer, auth: NonNullable<AuthContext>) {
  const manageAccessByOrganization = new Map<string | null, Promise<boolean>>()

  return (organizationId: string | null): Promise<boolean> => {
    const knownAccess = manageAccessByOrganization.get(organizationId)
    if (knownAccess) return knownAccess

    const rbac = container.resolve<RbacService>('rbacService')
    const access = rbac.userHasAllFeatures(auth.sub, ['progress.manage'], {
      tenantId: auth.tenantId ?? null,
      organizationId,
    })
    manageAccessByOrganization.set(organizationId, access)
    return access
  }
}

export function createProgressJobMutationPolicy(container: AwilixContainer, auth: NonNullable<AuthContext>) {
  const canManage = createProgressManageCheck(container, auth)
  return async (job: Pick<ProgressJob, 'startedByUserId' | 'organizationId'>): Promise<boolean> =>
    job.startedByUserId === auth.sub || await canManage(job.organizationId ?? null)
}

export async function resolveProgressListViewer(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  organizationIds: string[] | null,
): Promise<ProgressListViewer> {
  const canManage = createProgressManageCheck(container, auth)
  if (organizationIds === null) {
    const [managedOrganizationIds, canManageWithoutOrganization] = await Promise.all([
      resolveFeatureScopedOrganizationIds({
        em: container.resolve<EntityManager>('em'),
        rbac: container.resolve<RbacService>('rbacService'),
        subject: auth.sub,
        tenantId,
        organizationIds,
        requiredFeatures: ['progress.manage'],
      }),
      canManage(null),
    ])
    return { userId: auth.sub, managedOrganizationIds, canManageWithoutOrganization }
  }

  const managed = await Promise.all(organizationIds.map(async (id) => ({ id, allowed: await canManage(id) })))
  return {
    userId: auth.sub,
    managedOrganizationIds: managed.filter(({ allowed }) => allowed).map(({ id }) => id),
    canManageWithoutOrganization: false,
  }
}

export async function resolveProgressCancellationScope(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  request: Request,
) {
  const cancelRequest = request.clone()
  const { organizationId, scope: featureScope } = await resolveFeatureCheckContext({
    container,
    auth,
    request: cancelRequest,
    requiredFeatures: progressCancelFeatures,
  })
  const rbac = container.resolve<RbacService>('rbacService')
  const hasCancelFeature = await rbac.userHasAllFeatures(auth.sub, progressCancelFeatures, {
    tenantId: featureScope.tenantId ?? auth.tenantId ?? null,
    organizationId,
  })
  if (!hasCancelFeature) return null

  const scope = await resolveProgressRequestScope(container, auth, cancelRequest)
  return hasWritableProgressScope(scope) ? scope : null
}
