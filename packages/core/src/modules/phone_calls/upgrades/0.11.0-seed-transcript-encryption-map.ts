import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

const TRANSCRIPT_ENTITY_ID = 'phone_calls:phone_call_transcript_version'

export default defineUpgradeAction({
  id: 'phone_calls.seed-transcript-encryption-map',
  version: '0.11.0',
  messageKey: 'phone_calls.config.upgradeActions.transcriptEncryptionMap.message',
  ctaKey: 'phone_calls.config.upgradeActions.transcriptEncryptionMap.cta',
  successKey: 'phone_calls.config.upgradeActions.transcriptEncryptionMap.success',
  loadingKey: 'phone_calls.config.upgradeActions.transcriptEncryptionMap.loading',
  requiredModules: ['entities'],
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const [{ default: encryptionMaps }, { invalidateEncryptionMapScopes, upsertEncryptionMapSpecs }] = await Promise.all([
      import('../encryption'),
      import('@open-mercato/core/modules/entities/lib/encryption-maps'),
    ])
    const transcriptMaps = encryptionMaps.filter((map) => map.entityId === TRANSCRIPT_ENTITY_ID)
    const materializedScopes = await upsertEncryptionMapSpecs(em, tenantId, organizationId ?? null, transcriptMaps)
    const invalidate = async () => {
      const encryptionService = container.resolve('tenantEncryptionService') as Parameters<typeof invalidateEncryptionMapScopes>[0]
      await invalidateEncryptionMapScopes(encryptionService, materializedScopes)
    }
    if (deferAfterCommit) deferAfterCommit(invalidate)
    else await invalidate()
  },
})
