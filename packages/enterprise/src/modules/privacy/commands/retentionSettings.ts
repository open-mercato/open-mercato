import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import {
  PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
  PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY,
} from '../lib/constants'
import type {
  PrivacyRetentionSettingsService,
  PrivacyRetentionSettingsSnapshot,
  UpdatePrivacyRetentionSettingsInput,
} from '../lib/retentionSettingsService'

export type UpdateRetentionSettingsCommandInput = Omit<UpdatePrivacyRetentionSettingsInput, 'request'>

const updateRetentionSettingsCommand: CommandHandler<
  UpdateRetentionSettingsCommandInput,
  PrivacyRetentionSettingsSnapshot
> = {
  id: 'privacy.retention.settings.update',
  async execute(input, ctx) {
    const service = ctx.container.resolve(PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) as PrivacyRetentionSettingsService
    return service.updateSettings({
      ...input,
      request: ctx.request ?? null,
    })
  },
  buildLog: ({ result, input }) => ({
    actionLabel: 'Update tenant data retention settings',
    resourceKind: PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
    resourceId: input.tenantId,
    tenantId: input.tenantId,
    organizationId: null,
    context: {
      updatedKeys: Object.keys(input.days).sort((left, right) => left < right ? -1 : left > right ? 1 : 0),
      days: input.days,
      updatedAt: result.updatedAt,
    },
  }),
}

registerCommand(updateRetentionSettingsCommand)
