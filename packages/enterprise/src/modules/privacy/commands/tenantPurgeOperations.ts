import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import {
  PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND,
  PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
  type PrivacyOperationTriggerSource,
} from '../lib/constants'
import type {
  PrivacyTenantPurgeService,
  TenantPurgeApplyResult,
} from '../lib/tenantPurgeService'

export type ApplyTenantPurgeCommandInput = {
  actor: DataExitSubjectActor
  tenantId: string
  planHash: string
  confirmationText: string
  triggerSource?: PrivacyOperationTriggerSource
}

const applyTenantPurgeCommand: CommandHandler<ApplyTenantPurgeCommandInput, TenantPurgeApplyResult> = {
  id: 'privacy.tenant_purge.apply',
  async execute(input, ctx) {
    const service = ctx.container.resolve(
      PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
    ) as PrivacyTenantPurgeService
    return service.applyTenantPurge({
      actor: input.actor,
      tenantId: input.tenantId,
      planHash: input.planHash,
      confirmationText: input.confirmationText,
      triggerSource: input.triggerSource,
    })
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Queue soft-deleted tenant purge',
    resourceKind: PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND,
    resourceId: result.operationId,
    // Instance-level audit entry so it survives purging the target tenant's own rows
    tenantId: null,
    organizationId: null,
    context: {
      operationId: result.operationId,
      targetTenantId: input.tenantId,
      status: result.status,
      triggerSource: input.triggerSource ?? 'manual_api',
    },
  }),
}

registerCommand(applyTenantPurgeCommand)
