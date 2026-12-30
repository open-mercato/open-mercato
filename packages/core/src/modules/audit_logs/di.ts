import { createCommandRecoveryPrivacyHandler } from './lib/commandRecoveryPrivacy'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createSafeRecoveryContracts } from '@open-mercato/shared/lib/commands/safe-recovery-contracts'
import { AuditCommandOperationLedger } from './services/commandOperationLedger'
import { createCommandRecoveryPurposeKeys } from '@open-mercato/shared/lib/commands/safe-recovery-keys'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction, asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  databaseUsageRetentionProviderKey,
  type ModuleRetentionPolicyProvider,
} from '@open-mercato/shared/lib/db/retentionProvider'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import {
  AccessLogService,
  resolveAccessLogRetentionConfig,
} from '@open-mercato/core/modules/audit_logs/services/accessLogService'
import { createAuditLogsPrivacyHandler } from '@open-mercato/core/modules/audit_logs/lib/privacy'
import {
  ACTION_LOGS_RETENTION_ENV_VAR,
  readActionLogsRetentionDays,
} from '@open-mercato/core/modules/audit_logs/lib/retentionConfig'

export function createAuditLogsRetentionProvider(
  env: Record<string, string | undefined> = process.env,
): ModuleRetentionPolicyProvider {
  return {
    moduleId: 'audit_logs',
    resolvePolicy({ canonicalEntityId }) {
      if (canonicalEntityId === 'audit_logs.AccessLog') {
        const config = resolveAccessLogRetentionConfig(env)
        const intervalSeconds = config.rotateIntervalMs === 0
          ? 0
          : Math.max(1, Math.round(config.rotateIntervalMs / 1000))
        return {
          status: 'active',
          moduleId: 'audit_logs',
          canonicalEntityId,
          triggerKind: 'write_triggered',
          policySourceKey: 'database_usage.retention.auditAccess.source',
          summaryKey: 'database_usage.retention.auditAccess.summary',
          guidanceKeys: [
            'database_usage.retention.auditAccess.guidanceIdleWrites',
            'database_usage.retention.guidance.spaceReuse',
          ],
          operatorRoute: '/backend/audit-logs',
          effectiveRules: [
            {
              labelKey: 'database_usage.retention.auditAccess.ruleCoreLabel',
              valueKey: 'database_usage.retention.auditAccess.ruleCoreValue',
              valueParams: {
                days: config.coreRetentionDays,
                kinds: config.coreResourceKinds.join(', '),
              },
            },
            {
              labelKey: 'database_usage.retention.auditAccess.ruleNonCoreLabel',
              valueKey: 'database_usage.retention.auditAccess.ruleNonCoreValue',
              valueParams: { hours: config.nonCoreRetentionHours },
            },
            {
              labelKey: 'database_usage.retention.auditAccess.ruleIntervalLabel',
              valueKey:
                config.rotateIntervalMs === 0
                  ? 'database_usage.retention.auditAccess.ruleIntervalImmediate'
                  : 'database_usage.retention.auditAccess.ruleIntervalValue',
              valueParams: config.rotateIntervalMs === 0 ? undefined : { seconds: intervalSeconds },
            },
          ],
        }
      }
      if (canonicalEntityId === 'audit_logs.ActionLog') {
        const retentionDays = readActionLogsRetentionDays({ env })
        if (retentionDays === null) {
          return {
            status: 'disabled',
            moduleId: 'audit_logs',
            canonicalEntityId,
            triggerKind: 'none',
            policySourceKey: 'database_usage.retention.auditAction.source',
            summaryKey: 'database_usage.retention.auditAction.summaryDisabled',
            guidanceKeys: [
              'database_usage.retention.auditAction.guidanceEnterpriseOverride',
              'database_usage.retention.guidance.spaceReuse',
            ],
            operatorRoute: '/backend/audit-logs',
          }
        }
        return {
          status: 'active',
          moduleId: 'audit_logs',
          canonicalEntityId,
          triggerKind: 'scheduled_worker',
          policySourceKey: 'database_usage.retention.auditAction.source',
          summaryKey: 'database_usage.retention.auditAction.summaryActive',
          summaryParams: { days: retentionDays },
          guidanceKeys: [
            'database_usage.retention.auditAction.guidanceProtectedEvidence',
            'database_usage.retention.auditAction.guidanceEnterpriseOverride',
            'database_usage.retention.guidance.spaceReuse',
          ],
          operatorRoute: '/backend/audit-logs',
          effectiveRules: [
            {
              labelKey: 'database_usage.retention.auditAction.ruleWindowLabel',
              valueKey: 'database_usage.retention.auditAction.ruleWindowValue',
              valueParams: {
                days: retentionDays,
                envVar: ACTION_LOGS_RETENTION_ENV_VAR,
              },
            },
          ],
        }
      }
      return null
    },
  }
}

export function register(container: AppContainer) {
  container.register({
    actionLogService: asClass(ActionLogService).scoped(),
    actionLogHistoryService: asClass(ActionLogService).scoped(),
    commandOperationLedger: asClass(AuditCommandOperationLedger).scoped(),
    commandRecoveryPrivacyHandler: asFunction(({ em }: { em: EntityManager }) => createCommandRecoveryPrivacyHandler(em)).scoped().proxy(),
    commandRecoveryContracts: asValue(createSafeRecoveryContracts([])),
    commandRecoveryPurposeKeys: asFunction(({ kmsService }: { kmsService: KmsService }) => createCommandRecoveryPurposeKeys(kmsService)).scoped().proxy(),
  })

  container.register({
    accessLogService: asClass(AccessLogService).scoped(),
    auditLogsPrivacyHandler: asFunction(
      ({ actionLogService }: { actionLogService: ActionLogService }) => createAuditLogsPrivacyHandler(actionLogService),
    ).scoped().proxy(),
    [databaseUsageRetentionProviderKey('audit_logs')]: asValue(createAuditLogsRetentionProvider()),
  })
}

defineProcessDiRegistrar(register)
