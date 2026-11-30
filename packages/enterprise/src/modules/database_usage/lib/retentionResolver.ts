import {
  databaseUsageRetentionProviderKey,
  type ModuleRetentionPolicyDescriptor,
  type ModuleRetentionPolicyProvider,
} from '@open-mercato/shared/lib/db/retentionProvider'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  DATABASE_USAGE_SHARED_MODULE_ID,
  type DatabaseUsageEntitySnapshot,
  type DatabaseUsageRetentionPolicyDto,
} from './types'

const logger = createLogger('database_usage').child({ component: 'retention-resolver' })

const ALLOWED_STATUSES = new Set(['active', 'disabled', 'unsupported', 'unavailable'])
const ALLOWED_TRIGGERS = new Set(['write_triggered', 'scheduled_worker', 'manual_only', 'none', 'unknown'])
const INTERNAL_BACKEND_ROUTE_RE = /^\/backend\/[a-z0-9/_-]+$/i
const DOC_SLUG_RE = /^[a-z0-9/_-]{1,120}$/i

function buildUnsupportedPolicy(entity: DatabaseUsageEntitySnapshot): DatabaseUsageRetentionPolicyDto {
  return {
    status: 'unsupported',
    moduleId: entity.moduleId,
    canonicalEntityId: entity.entityName,
    triggerKind: 'none',
    policySourceKey: 'database_usage.retention.source.none',
    summaryKey: 'database_usage.retention.unsupported.summary',
    guidanceKeys: ['database_usage.retention.guidance.spaceReuse'],
    operatorRoute: null,
    documentationSlug: null,
  }
}

function buildUnavailablePolicy(entity: DatabaseUsageEntitySnapshot): DatabaseUsageRetentionPolicyDto {
  return {
    status: 'unavailable',
    moduleId: entity.moduleId,
    canonicalEntityId: entity.entityName,
    triggerKind: 'unknown',
    policySourceKey: 'database_usage.retention.source.providerError',
    summaryKey: 'database_usage.retention.unavailable.summary',
    guidanceKeys: ['database_usage.retention.guidance.spaceReuse'],
    operatorRoute: null,
    documentationSlug: null,
  }
}

function sanitizeParams(
  raw: Record<string, string | number | boolean | undefined> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      out[key] = value.slice(0, 120)
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
    } else if (typeof value === 'boolean') {
      out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeDescriptor(
  descriptor: ModuleRetentionPolicyDescriptor,
  entity: DatabaseUsageEntitySnapshot,
): DatabaseUsageRetentionPolicyDto | null {
  if (!descriptor || typeof descriptor !== 'object') return null
  if (descriptor.moduleId !== entity.moduleId) return null
  if (descriptor.canonicalEntityId !== entity.entityName) return null
  if (!ALLOWED_STATUSES.has(descriptor.status)) return null
  if (!ALLOWED_TRIGGERS.has(descriptor.triggerKind)) return null
  if (typeof descriptor.policySourceKey !== 'string' || !descriptor.policySourceKey.trim()) return null
  if (typeof descriptor.summaryKey !== 'string' || !descriptor.summaryKey.trim()) return null

  const guidanceKeys = Array.isArray(descriptor.guidanceKeys)
    ? descriptor.guidanceKeys.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 8)
    : []
  if (!guidanceKeys.includes('database_usage.retention.guidance.spaceReuse')) {
    guidanceKeys.push('database_usage.retention.guidance.spaceReuse')
  }

  const operatorRoute =
    typeof descriptor.operatorRoute === 'string' && INTERNAL_BACKEND_ROUTE_RE.test(descriptor.operatorRoute)
      ? descriptor.operatorRoute
      : null
  const documentationSlug =
    typeof descriptor.documentationSlug === 'string' && DOC_SLUG_RE.test(descriptor.documentationSlug)
      ? descriptor.documentationSlug
      : null

  const effectiveRules = Array.isArray(descriptor.effectiveRules)
    ? descriptor.effectiveRules
        .filter(
          (rule) =>
            rule
            && typeof rule.labelKey === 'string'
            && rule.labelKey.trim().length > 0
            && typeof rule.valueKey === 'string'
            && rule.valueKey.trim().length > 0,
        )
        .slice(0, 8)
        .map((rule) => ({
          labelKey: rule.labelKey,
          valueKey: rule.valueKey,
          valueParams: sanitizeParams(rule.valueParams),
        }))
    : undefined

  return {
    status: descriptor.status,
    moduleId: entity.moduleId,
    canonicalEntityId: entity.entityName,
    triggerKind: descriptor.triggerKind,
    policySourceKey: descriptor.policySourceKey,
    summaryKey: descriptor.summaryKey,
    summaryParams: sanitizeParams(descriptor.summaryParams),
    guidanceKeys,
    operatorRoute,
    documentationSlug,
    ...(effectiveRules && effectiveRules.length > 0 ? { effectiveRules } : {}),
  }
}

export function createRetentionPolicyResolver(params: {
  container: Pick<AppContainer, 'hasRegistration' | 'resolve'>
  enabledModuleIds?: ReadonlySet<string>
}): (entity: DatabaseUsageEntitySnapshot) => Promise<DatabaseUsageRetentionPolicyDto> {
  return async (entity: DatabaseUsageEntitySnapshot): Promise<DatabaseUsageRetentionPolicyDto> => {
    if (!entity.moduleId || entity.moduleId === DATABASE_USAGE_SHARED_MODULE_ID) {
      return buildUnsupportedPolicy(entity)
    }

    const enabledIds =
      params.enabledModuleIds ?? new Set(getModules().map((mod) => mod.id).filter(Boolean))
    if (!enabledIds.has(entity.moduleId)) {
      return buildUnsupportedPolicy(entity)
    }

    const token = databaseUsageRetentionProviderKey(entity.moduleId)
    if (!params.container.hasRegistration(token)) {
      return buildUnsupportedPolicy(entity)
    }

    try {
      const provider = params.container.resolve<ModuleRetentionPolicyProvider>(token, {
        allowUnregistered: true,
      })
      if (!provider || typeof provider.resolvePolicy !== 'function') {
        return buildUnsupportedPolicy(entity)
      }
      if (provider.moduleId !== entity.moduleId) {
        logger.warn('Rejected retention provider with mismatched module ownership', {
          expectedModuleId: entity.moduleId,
          providerModuleId: provider.moduleId,
        })
        return buildUnavailablePolicy(entity)
      }

      const raw = await provider.resolvePolicy({ canonicalEntityId: entity.entityName })
      if (!raw) {
        return buildUnsupportedPolicy(entity)
      }
      const sanitized = sanitizeDescriptor(raw, entity)
      if (!sanitized) {
        logger.warn('Rejected invalid or ownership-mismatched retention policy descriptor', {
          moduleId: entity.moduleId,
          entityName: entity.entityName,
        })
        return buildUnavailablePolicy(entity)
      }
      return sanitized
    } catch (error) {
      logger.error('Failed to resolve owning-module retention policy', {
        moduleId: entity.moduleId,
        entityName: entity.entityName,
      })
      reportTelemetryError(error, {
        module: 'database_usage',
        code: 'database_usage.retention_provider_failed',
        attributes: { ownerModuleId: entity.moduleId },
      })
      return buildUnavailablePolicy(entity)
    }
  }
}
