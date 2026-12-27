import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('planner').child({ component: 'access' })

type TranslateFn = (key: string, fallback?: string) => string

export type AvailabilityAccessContext = {
  container: AwilixContainer
  auth: AuthContext | null
  selectedOrganizationId?: string | null
  organizationId?: string | null
}

export type AvailabilityWriteAccess = {
  canManageAll: boolean
  canManageSelf: boolean
  canManageUnavailability: boolean
  memberId: string | null
  tenantId: string | null
  organizationId: string | null
  unregistered?: boolean
}

type AvailabilityAccessResolver = {
  resolveAvailabilityWriteAccess(
    ctx: AvailabilityAccessContext,
  ): Promise<AvailabilityWriteAccess>
}

function buildForbiddenError(translate: TranslateFn) {
  return new CrudHttpError(403, {
    error: translate('planner.availability.errors.unauthorized', 'Unauthorized'),
  })
}

function buildStaffModuleNotLoadedError() {
  return new CrudHttpError(403, { error: 'staff_module_not_loaded' })
}

export async function resolveAvailabilityWriteAccess(
  ctx: AvailabilityAccessContext,
): Promise<AvailabilityWriteAccess> {
  const tenantId = ctx.auth?.tenantId ?? null
  const organizationId = ctx.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  const resolver = ctx.container.resolve<AvailabilityAccessResolver | undefined>(
    'availabilityAccessResolver',
    { allowUnregistered: true },
  )
  if (!resolver) {
    logger.warn('Staff module not loaded — availabilityAccessResolver unregistered; denying availability write access')
    return {
      canManageAll: false,
      canManageSelf: false,
      canManageUnavailability: false,
      memberId: null,
      tenantId,
      organizationId,
      unregistered: true,
    }
  }
  const resolvedCtx = ctx.organizationId ? { ...ctx, selectedOrganizationId: ctx.organizationId } : ctx
  return resolver.resolveAvailabilityWriteAccess(resolvedCtx)
}

export async function assertAvailabilityWriteAccess(
  ctx: AvailabilityAccessContext,
  params: {
    subjectType: string
    subjectId: string
    requiresUnavailability?: boolean
    organizationId?: string | null
  },
  translate: TranslateFn,
): Promise<AvailabilityWriteAccess> {
  const accessCtx: AvailabilityAccessContext = params.organizationId
    ? { ...ctx, organizationId: params.organizationId, selectedOrganizationId: params.organizationId }
    : ctx
  const access = await resolveAvailabilityWriteAccess(accessCtx)
  if (access.unregistered) throw buildStaffModuleNotLoadedError()
  if (access.canManageAll) return access
  if (!access.canManageSelf) throw buildForbiddenError(translate)
  if (!access.memberId || params.subjectType !== 'member' || params.subjectId !== access.memberId) {
    throw buildForbiddenError(translate)
  }
  if (params.requiresUnavailability && !access.canManageUnavailability) {
    throw buildForbiddenError(translate)
  }
  return access
}

export function resolveAvailabilityActorId(auth: AuthContext): string {
  if (auth) {
    if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
    if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
    if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  }
  return 'system'
}
