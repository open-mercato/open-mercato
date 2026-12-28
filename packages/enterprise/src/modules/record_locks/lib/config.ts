import { z } from 'zod'

// Client-safe copy of canonicalizeResourceTag from @open-mercato/shared/lib/crud/cache:
// config.ts is imported by client components, and importing crud/cache pulls @open-mercato/cache (ioredis).
function canonicalizeResourceKind(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = String(value).trim()
  if (!trimmed.length) return null
  const normalized = trimmed
    .replace(/::/g, '.')
    .replace(/[/\\]+/g, '.')
    .replace(/[\s]+/g, '.')
    .replace(/_/g, '.')
    .replace(/-+/g, '.')
    .replace(/([a-z0-9])([A-Z])/g, '$1.$2')
    .replace(/\.{2,}/g, '.')
    .replace(/(?:^\.+|\.+$)/g, '')
    .toLowerCase()
  return normalized.length ? normalized : null
}

export const recordLockStrategySchema = z.enum(['optimistic', 'pessimistic'])

export const recordLockSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  strategy: recordLockStrategySchema.default('optimistic'),
  timeoutSeconds: z.number().int().min(30).max(3600).default(300),
  heartbeatSeconds: z.number().int().min(5).max(300).default(30),
  maxActiveLocksPerUser: z.number().int().min(1).max(500).default(50),
  enabledResources: z.array(z.string().trim().min(1)).default([]),
  allowForceUnlock: z.boolean().default(true),
  allowIncomingOverride: z.boolean().default(true),
  notifyOnConflict: z.boolean().default(true),
})

export type RecordLockStrategy = z.infer<typeof recordLockStrategySchema>
export type RecordLockSettings = z.infer<typeof recordLockSettingsSchema>

export const DEFAULT_RECORD_LOCK_SETTINGS: RecordLockSettings = {
  enabled: true,
  strategy: 'optimistic',
  timeoutSeconds: 300,
  heartbeatSeconds: 30,
  maxActiveLocksPerUser: 50,
  enabledResources: ['*'],
  allowForceUnlock: true,
  allowIncomingOverride: true,
  notifyOnConflict: true,
}

export const RECORD_LOCKS_MODULE_ID = 'record_locks'
export const RECORD_LOCKS_SETTINGS_NAME = 'settings'

export function normalizeRecordLockSettings(input: unknown): RecordLockSettings {
  const parsed = recordLockSettingsSchema.parse(input ?? {})
  const seen = new Set<string>()
  const enabledResources = parsed.enabledResources
    .map((resource) => resource.trim())
    .filter((resource) => {
      if (!resource) return false
      if (seen.has(resource)) return false
      seen.add(resource)
      return true
    })

  return {
    ...parsed,
    enabledResources,
  }
}

export function isRecordLockingEnabledForResource(
  settings: RecordLockSettings,
  resourceKind: string | null | undefined,
): boolean {
  if (!settings.enabled) return false
  if (!resourceKind || resourceKind.trim().length === 0) return false
  const normalizedResourceKind = resourceKind.trim()
  const canonicalResourceKind = canonicalizeResourceKind(normalizedResourceKind)
  const enabledResources = settings.enabledResources.map((item) => item.trim()).filter((item) => item.length > 0)
  if (!enabledResources.length) return true
  if (enabledResources.includes('*')) return true
  return enabledResources.some((entry) => {
    if (entry === normalizedResourceKind) return true
    if (canonicalResourceKind && canonicalizeResourceKind(entry) === canonicalResourceKind) return true
    if (entry.endsWith('.*')) {
      const prefix = entry.slice(0, -1)
      return normalizedResourceKind.startsWith(prefix)
    }
    return false
  })
}
