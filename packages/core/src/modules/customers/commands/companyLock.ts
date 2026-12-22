import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { canonicalizeResourceTag } from '@open-mercato/shared/lib/crud/cache'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { companyConflictResolutionSchema } from '../data/validators'

type OverrideVerifier = {
  canKeepMineOverrideStaleVersion(input: {
    tenantId: string
    organizationId: string | null
    organizationScope: CommandRuntimeContext['organizationScope']
    userId: string
    resourceKind: string
    resourceId: string
    method: 'PUT' | 'DELETE'
    headers: { resolution: 'accept_mine' | 'merged'; conflictId: string }
  }, currentUpdatedAt: string): Promise<boolean>
}

export async function reviewedCompanyVersion(
  ctx: CommandRuntimeContext,
  resourceKind: string,
  record: { id: string; updatedAt: Date },
  method: 'PUT' | 'DELETE',
) {
  const { request, auth } = ctx
  if (request?.method !== method || !auth?.tenantId || !auth.sub) return
  const expected = readOptimisticLockExpected(request)
  if (!expected || Date.parse(expected) === record.updatedAt.getTime()) return
  const { headers } = request
  const resolution = headers.get('x-om-record-lock-resolution')
  if (!resolution) return
  const override = companyConflictResolutionSchema.safeParse({
    resolution, conflictId: headers.get('x-om-record-lock-conflict-id'),
  })
  if (!override.success) return
  const kind = headers.get('x-om-record-lock-kind')
  const id = headers.get('x-om-record-lock-resource-id')
  if ((kind && canonicalizeResourceTag(kind) !== resourceKind) || (id && id !== record.id)) return

  try {
    const service = tryResolve<OverrideVerifier>(ctx.container, 'recordLockService')
    const verified = await service?.canKeepMineOverrideStaleVersion({
      tenantId: auth.tenantId, organizationId: ctx.selectedOrganizationId ?? auth.orgId ?? null,
      organizationScope: ctx.organizationScope, userId: auth.sub, resourceKind, resourceId: record.id,
      method, headers: override.data,
    }, record.updatedAt.toISOString())
    if (verified === true) return record.updatedAt
  } catch (error) {
    reportTelemetryError(error, { module: 'customers', code: 'customers.company_override_check_failed' })
  }
}
