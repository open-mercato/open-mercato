import type { EntityManager } from '@mikro-orm/postgresql'
import type { PrivacyPostEraseHandler } from '@open-mercato/shared/modules/privacy'
import { CommandRecoveryOperation } from '../data/entities'

export function createCommandRecoveryPrivacyHandler(em: EntityManager): PrivacyPostEraseHandler {
  return {
    async postErase(context) {
      const scope = { tenantId: context.scope.tenantId, ...(context.scope.organizationId ? { organizationId: context.scope.organizationId } : {}) }
      const payloads = await em.count(CommandRecoveryOperation, { ...scope, evidenceJson: { $ne: null } })
      const tombstones = await em.count(CommandRecoveryOperation, { ...scope, evidenceJson: null })
      return {
        deleted: 0, anonymized: 0, touched: [], filesToDelete: [],
        retained: tombstones ? [{ table: 'audit_log_recovery_operations', count: tombstones, reason: 'other_party', retainedUntil: null, disposition: 'independent_evidence' }] : [],
        blockers: payloads ? [{ table: 'audit_log_recovery_operations', count: payloads, reason: 'referential_integrity', canFallbackAnonymize: false, detailKey: 'audit_logs.privacy.recovery_quiescence_required' }] : [],
        tableBreakdown: payloads ? [{ table: 'audit_log_recovery_operations', action: 'blocked', count: payloads, reason: 'referential_integrity' }] : [],
      }
    },
  }
}
