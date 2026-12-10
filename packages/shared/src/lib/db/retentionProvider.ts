export type ModuleRetentionPolicyStatus = 'active' | 'disabled' | 'unsupported' | 'unavailable'

export type ModuleRetentionTriggerKind =
  | 'write_triggered'
  | 'scheduled_worker'
  | 'manual_only'
  | 'none'
  | 'unknown'

export interface ModuleRetentionEffectiveRule {
  labelKey: string
  valueKey: string
  valueParams?: Record<string, string | number | boolean | undefined>
}

export interface ModuleRetentionPolicyDescriptor {
  status: ModuleRetentionPolicyStatus
  moduleId: string
  canonicalEntityId: string
  triggerKind: ModuleRetentionTriggerKind
  policySourceKey: string
  summaryKey: string
  summaryParams?: Record<string, string | number | boolean | undefined>
  guidanceKeys: string[]
  operatorRoute?: string | null
  documentationSlug?: string | null
  effectiveRules?: ModuleRetentionEffectiveRule[]
}

export interface ModuleRetentionPolicyProvider {
  readonly moduleId: string
  resolvePolicy(input: {
    canonicalEntityId: string
  }): Promise<ModuleRetentionPolicyDescriptor | null> | ModuleRetentionPolicyDescriptor | null
}

const RETENTION_PROVIDER_PREFIX = 'databaseUsageRetentionProvider:'

export function databaseUsageRetentionProviderKey(moduleId: string): string {
  return `${RETENTION_PROVIDER_PREFIX}${moduleId}`
}
