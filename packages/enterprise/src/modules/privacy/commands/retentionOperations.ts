import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import {
  PRIVACY_RETENTION_OPERATION_RESOURCE_KIND,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
  PRIVACY_RETENTION_SCHEDULE_RESOURCE_KIND,
  type PrivacyOperationTriggerSource,
} from '../lib/constants'
import type {
  PrivacyRetentionApplyResult,
  PrivacyRetentionRunnerService,
  PrivacyRetentionScheduleResult,
} from '../lib/retentionRunnerService'

export type ApplyRetentionCommandInput = {
  actor: DataExitSubjectActor
  tenantId: string
  planHash: string
  triggerSource?: PrivacyOperationTriggerSource
}

export type RegisterRetentionScheduleCommandInput = {
  actor: DataExitSubjectActor
}

const applyRetentionCommand: CommandHandler<ApplyRetentionCommandInput, PrivacyRetentionApplyResult> = {
  id: 'privacy.retention.apply',
  async execute(input, ctx) {
    const service = ctx.container.resolve(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY) as PrivacyRetentionRunnerService
    return service.applyTenantRetention({
      actor: input.actor,
      tenantId: input.tenantId,
      planHash: input.planHash,
      triggerSource: input.triggerSource,
    })
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Queue tenant data retention run',
    resourceKind: PRIVACY_RETENTION_OPERATION_RESOURCE_KIND,
    resourceId: result.operationId,
    tenantId: input.tenantId,
    organizationId: null,
    context: {
      operationId: result.operationId,
      status: result.status,
      triggerSource: input.triggerSource ?? 'manual_api',
    },
  }),
}

const registerRetentionScheduleCommand: CommandHandler<
  RegisterRetentionScheduleCommandInput,
  PrivacyRetentionScheduleResult
> = {
  id: 'privacy.retention.schedule.register',
  async execute(input, ctx) {
    const service = ctx.container.resolve(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY) as PrivacyRetentionRunnerService
    return service.registerSchedule(input.actor)
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Register daily data retention schedule',
    resourceKind: PRIVACY_RETENTION_SCHEDULE_RESOURCE_KIND,
    resourceId: result.scheduleId,
    tenantId: null,
    organizationId: null,
    context: {
      scheduleId: result.scheduleId,
      enabled: result.enabled,
      nextRunAt: result.nextRunAt,
    },
  }),
}

registerCommand(applyRetentionCommand)
registerCommand(registerRetentionScheduleCommand)
