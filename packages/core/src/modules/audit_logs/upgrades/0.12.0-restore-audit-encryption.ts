import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'audit_logs.restore-encryption',
  version: '0.12.0',
  messageKey: 'audit_logs.upgradeActions.restoreEncryption.message',
  ctaKey: 'audit_logs.upgradeActions.restoreEncryption.cta',
  successKey: 'audit_logs.upgradeActions.restoreEncryption.success',
  loadingKey: 'audit_logs.upgradeActions.restoreEncryption.loading',
  requiredModules: ['entities'],
  scope: 'tenant',
  async run({ container, em, tenantId, deferAfterCommit }) {
    const [{ default: encryptionMaps }, { ensureEncryptionMapFields, invalidateEncryptionMapScopes }] = await Promise.all([
      import('../encryption'),
      import('@open-mercato/core/modules/entities/lib/encryption-maps'),
    ])
    const restoredScopes: Awaited<ReturnType<typeof ensureEncryptionMapFields>> = []
    for (const { entityId, fields } of encryptionMaps) {
      const inactiveMaps = await em.execute<Array<{ organization_id: string | null }>>(
        `select "organization_id" from "encryption_maps"
         where "entity_id" = ? and "tenant_id" = ? and "is_active" = false and "deleted_at" is null
         order by "organization_id" nulls first, "id"
         for update`,
        [entityId, tenantId],
      )
      for (const { organization_id: organizationId } of inactiveMaps) {
        restoredScopes.push(...await ensureEncryptionMapFields(em, { entityId, tenantId, organizationId, fields }))
      }
    }
    if (!restoredScopes.length) return
    const invalidate = async () => {
      const encryptionService = container.resolve('tenantEncryptionService') as Parameters<typeof invalidateEncryptionMapScopes>[0]
      await invalidateEncryptionMapScopes(encryptionService, restoredScopes)
    }
    if (deferAfterCommit) deferAfterCommit(invalidate)
    else await invalidate()
  },
})
