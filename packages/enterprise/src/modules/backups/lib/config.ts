import { basename, isAbsolute, join, resolve } from 'node:path'
import { lstat } from 'node:fs/promises'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  BACKUP_STORAGE_PROVIDER_ENV,
  type BackupStorageCapabilities,
  type BackupStorageDriverInstance,
  type BackupStorageEnvHint,
  type BackupStorageKind,
  type BackupStorageMode,
  type BackupStorageProviderRegistration,
  type BackupStorageTargetDescriptor,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { identitiesFromFile, recipientFingerprint, recipientsFromFile } from './engine/crypto'
import type { BackupRunStatus, BackupVerifyStatus } from '../data/entities'
import {
  BUILTIN_DIRECTORY_CAPABILITIES,
  BUILTIN_DIRECTORY_PROVIDER_ID,
  BUILTIN_S3_CAPABILITIES,
  BUILTIN_S3_PROVIDER_ID,
  collectStaleLegacyBackupTargetWarnings,
  resolveRegisteredBackupStorageProvider,
} from './storageHost'
import { backupTargetFingerprint, getBackupTargetMode, getBackupTargetProviderId } from './storageTarget'

export const DEFAULT_BACKUP_FRESHNESS_HOURS = 26
export const DEFAULT_BACKUP_RETENTION_DAYS = 35
export const DEFAULT_BACKUP_CRON = '0 2 * * *'
export const DEFAULT_HEARTBEAT_STALE_MS = 10 * 60 * 1000
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 1000
export const DEFAULT_PROGRESS_THROTTLE_MS = 2 * 1000
export const DEFAULT_BACKUP_JOBS = 2
export const BACKUP_ENGINE_VERSION = '1'
export const MAX_BACKUP_DESTINATIONS = 20
export const DEFAULT_BACKUP_DESTINATION_ID = 'default'
export const FOREIGN_DESTINATION_FILTER_ID = '__foreign__'
export const BACKUP_DESTINATION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

const RESERVED_DESTINATION_IDS = new Set(['all', FOREIGN_DESTINATION_FILTER_ID])
const DESTINATION_METADATA_SUFFIXES = new Set(['PROVIDER', 'LABEL', 'RETENTION_DAYS', 'FRESHNESS_HOURS'])
const RESERVED_DESTINATION_ENV_SUFFIXES = new Set([
  'STORAGE_PROVIDER',
  'DESTINATIONS',
  'DEFAULT_DESTINATION',
  'DESTINATION',
  'RECIPIENTS_FILE',
  'IDENTITY_FILE',
  'WORKSPACE',
  'RECOVERY_ROOT',
  'SOURCE_SERVICE',
])
const GLOBAL_BACKUP_ENV_ALLOWLIST = new Set([
  'OM_BACKUP_RESERVE_BYTES',
  'OM_BACKUP_WORKSPACE',
  'OM_BACKUP_RECIPIENTS_FILE',
  'OM_BACKUP_IDENTITY_FILE',
  'OM_BACKUP_BINARIES_DIR',
  'OM_BACKUP_SOURCE_SERVICE',
  'OM_BACKUP_JOBS',
  'OM_BACKUP_PROGRESS_THROTTLE_MS',
  'OM_BACKUP_RETENTION_DAYS',
  'OM_BACKUP_FRESHNESS_HOURS',
  'OM_BACKUP_REQUIRE_VERIFIED_FOR_FRESHNESS',
  'OM_BACKUP_CRON',
])
const STALE_TOP_LEVEL_STORAGE_PREFIXES = [
  'OM_BACKUP_S3_',
  'OM_BACKUP_R2_',
  'OM_BACKUP_GCS_',
  'OM_BACKUP_AZURE_',
  'OM_BACKUP_SSH_',
]
const STALE_TOP_LEVEL_STORAGE_EXACT = new Set([
  BACKUP_STORAGE_PROVIDER_ENV,
  'OM_BACKUP_OUTPUT_DIR',
])

export type BackupFreshnessState = 'ok' | 'stale' | 'never'

export type BackupTargetSummary = {
  kind: BackupStorageKind
  providerId?: string
  mode?: BackupStorageMode
  label: string
  capabilities?: BackupStorageCapabilities
}

export const DEFAULT_BACKUP_S3_TIMEOUT_MS = 60 * 60 * 1000

export type BackupS3TargetConfig = {
  kind: 's3'
  providerId?: string
  mode?: 'remote'
  bucket: string
  region: string
  endpoint: string | null
  prefix: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string | null
  forcePathStyle: boolean
  timeoutMs?: number
  label: string
  capabilities?: BackupStorageCapabilities
}

export type BackupDirectoryTargetConfig = {
  kind: 'directory'
  providerId?: string
  mode?: 'local'
  outputDir: string
  label: string
  capabilities?: BackupStorageCapabilities
}

export type BackupPluginTargetConfig = {
  kind: Exclude<BackupStorageKind, 'directory' | 's3'>
  providerId: string
  mode: BackupStorageMode
  label: string
  fingerprint: string
  timeoutMs: number
  capabilities: BackupStorageCapabilities
  destination?: BackupStorageTargetDescriptor['destination']
  driver: BackupStorageDriverInstance
}

export type BackupTargetConfig =
  | BackupS3TargetConfig
  | BackupDirectoryTargetConfig
  | BackupPluginTargetConfig

export interface DestinationLocationDetails {
  locationSummary: string | null
  bucket: string | null
  container: string | null
  host: string | null
  region: string | null
  prefix: string | null
  endpointHost: string | null
  directoryName: string | null
}

export interface ResolvedBackupDestination extends DestinationLocationDetails {
  id: string
  envKey: string | null
  label: string
  isDefault: boolean
  configured: boolean
  missing: string[]
  missingHints: BackupStorageEnvHint[]
  errorCode: string | null
  providerId: string | null
  kind: BackupStorageKind | null
  mode: BackupStorageMode | null
  capabilities?: BackupStorageCapabilities
  target: BackupTargetConfig | null
  fingerprint: string | null
  retentionDays: number
  freshnessHours: number
}

export interface ResolvedBackupConfig {
  configured: boolean
  missing: string[]
  missingHints?: BackupStorageEnvHint[]
  providerId?: string | null
  providerWarnings?: string[]
  providerErrorCode?: string | null
  multiDestination: boolean
  defaultDestinationId: string | null
  destinations: ResolvedBackupDestination[]
  recipientsFile: string | null
  recipients: string[]
  recipientCount: number
  recipientSetFingerprint: string | null
  identityFile: string | null
  target: BackupTargetConfig | null
  targetSummary: BackupTargetSummary | null
  workspaceDir: string | null
  sourceService: string | null
  serviceFile: string | null
  passwordFile: string | null
  binariesDir: string
  freshnessHours: number
  retentionDays: number
  requireVerifiedForFreshness: boolean
  defaultCron: string
  heartbeatStaleMs: number
  heartbeatIntervalMs: number
  progressThrottleMs: number
  jobs: number
  reserveBytes?: bigint
}

export interface ResolveBackupConfigOptions {
  registrations?: readonly BackupStorageProviderRegistration[]
  staticOnly?: boolean
  describeOnly?: boolean
  destinationId?: string
}

export interface DeclaredDestinationEntry {
  id: string
  envKey: string | null
  errorCode: 'invalid_destination_id' | 'duplicate_destination_key' | 'ambiguous_destination_prefix' | 'max_destinations_exceeded' | null
  errorDetail: string | null
}

function readEnvString(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readPositiveNumber(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = readEnvString(env, key)
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function readPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const raw = readEnvString(env, key)
  if (!raw || !/^\d+$/.test(raw)) return fallback
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

function sanitizePrefix(raw: string | null): string {
  if (!raw) return 'backups'
  const cleaned = raw.replace(/^\/+|\/+$/g, '')
  return cleaned.length > 0 ? cleaned : 'backups'
}

export function isValidBackupDestinationId(id: string): boolean {
  return BACKUP_DESTINATION_ID_PATTERN.test(id) && !RESERVED_DESTINATION_IDS.has(id)
}

export function normalizeDestinationEnvKey(id: string): string {
  return id.toUpperCase().replace(/-/g, '_')
}

export function remapDestinationEnvVar(envVar: string, envKey: string): string {
  if (
    envVar === 'OM_ENABLE_ENTERPRISE_MODULES' ||
    envVar === 'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS' ||
    envVar === 'OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED' ||
    GLOBAL_BACKUP_ENV_ALLOWLIST.has(envVar) ||
    envVar.startsWith('OM_BACKUP_HEARTBEAT_')
  ) {
    return envVar
  }
  if (envVar === BACKUP_STORAGE_PROVIDER_ENV) {
    return `OM_BACKUP_DEST_${envKey}_PROVIDER`
  }
  if (envVar.startsWith(`OM_BACKUP_DEST_${envKey}_`)) {
    return envVar
  }
  if (envVar.startsWith('OM_BACKUP_')) {
    return `OM_BACKUP_DEST_${envKey}_${envVar.slice('OM_BACKUP_'.length)}`
  }
  return envVar
}

function remapDestinationHint(hint: BackupStorageEnvHint, envKey: string): BackupStorageEnvHint {
  const remappedEnvVar = remapDestinationEnvVar(hint.envVar, envKey)
  if (remappedEnvVar === hint.envVar) {
    return hint
  }
  const remappedDefaultHint = hint.defaultHint.replaceAll(hint.envVar, remappedEnvVar)
  return {
    envVar: remappedEnvVar,
    ...(hint.hintKey ? { hintKey: hint.hintKey } : {}),
    defaultHint: remappedDefaultHint,
  }
}

export function parseDeclaredDestinations(raw: string): DeclaredDestinationEntry[] {
  const tokens = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  const entries: DeclaredDestinationEntry[] = []
  const seenKeys = new Map<string, number>()

  for (let index = 0; index < tokens.length; index += 1) {
    const id = tokens[index]
    if (index >= MAX_BACKUP_DESTINATIONS) {
      entries.push({
        id,
        envKey: isValidBackupDestinationId(id) ? normalizeDestinationEnvKey(id) : null,
        errorCode: 'max_destinations_exceeded',
        errorDetail: `Destination "${id}" exceeds the maximum of ${MAX_BACKUP_DESTINATIONS} configured destinations.`,
      })
      continue
    }
    if (!isValidBackupDestinationId(id)) {
      entries.push({
        id,
        envKey: null,
        errorCode: 'invalid_destination_id',
        errorDetail: `Destination ID "${id}" must match ${BACKUP_DESTINATION_ID_PATTERN.source} and cannot be reserved.`,
      })
      continue
    }
    const envKey = normalizeDestinationEnvKey(id)
    const firstIndex = seenKeys.get(envKey)
    if (firstIndex !== undefined) {
      if (entries[firstIndex].id === id) {
        entries[firstIndex] = {
          ...entries[firstIndex],
          errorCode: 'duplicate_destination_key',
          errorDetail: `Destination "${id}" is declared more than once in OM_BACKUP_DESTINATIONS.`,
        }
        continue
      }
      entries.push({
        id,
        envKey,
        errorCode: 'duplicate_destination_key',
        errorDetail: `Destination "${id}" collides with "${entries[firstIndex].id}" on env key OM_BACKUP_DEST_${envKey}_*.`,
      })
      continue
    }
    seenKeys.set(envKey, entries.length)
    entries.push({
      id,
      envKey,
      errorCode: null,
      errorDetail: null,
    })
  }

  // Prefix-shadowing guard: reject any pair where <KEY_A>_ is a prefix of <KEY_B>_
  const validIndexes = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry.errorCode === null && entry.envKey !== null)

  for (let i = 0; i < validIndexes.length; i += 1) {
    const a = validIndexes[i]
    const prefixA = `${a.entry.envKey!}_`
    for (let j = 0; j < validIndexes.length; j += 1) {
      if (i === j) continue
      const b = validIndexes[j]
      const prefixB = `${b.entry.envKey!}_`
      if (prefixB.startsWith(prefixA)) {
        if (a.entry.errorCode === null) {
          a.entry.errorCode = 'ambiguous_destination_prefix'
          a.entry.errorDetail = `Destination "${a.entry.id}" env prefix OM_BACKUP_DEST_${prefixA}* shadows "${b.entry.id}" (OM_BACKUP_DEST_${prefixB}*).`
        }
        if (b.entry.errorCode === null) {
          b.entry.errorCode = 'ambiguous_destination_prefix'
          b.entry.errorDetail = `Destination "${b.entry.id}" env prefix OM_BACKUP_DEST_${prefixB}* is shadowed by "${a.entry.id}" (OM_BACKUP_DEST_${prefixA}*).`
        }
      }
    }
  }

  return entries
}

export function buildScopedDestinationEnv(
  baseEnv: NodeJS.ProcessEnv,
  targetEnvKey: string,
  allDeclaredEnvKeys: readonly string[] = [targetEnvKey],
): { env: NodeJS.ProcessEnv; warnings: string[] } {
  const scoped: Record<string, string | undefined> = {}
  const warnings: string[] = []

  // Preserve non-OM_BACKUP_* keys and global runtime allowlist keys
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (!key.startsWith('OM_BACKUP_')) {
      scoped[key] = value
      continue
    }
    if (GLOBAL_BACKUP_ENV_ALLOWLIST.has(key) || key.startsWith('OM_BACKUP_HEARTBEAT_')) {
      scoped[key] = value
    }
  }

  // Sort declared keys longest-first so every OM_BACKUP_DEST_* variable belongs strictly to the single longest-matching key
  const sortedKeys = Array.from(new Set([...allDeclaredEnvKeys, targetEnvKey])).sort(
    (left, right) => right.length - left.length,
  )

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || !key.startsWith('OM_BACKUP_DEST_')) continue
    const remainder = key.slice('OM_BACKUP_DEST_'.length)
    let matchedKey: string | null = null
    for (const candidateKey of sortedKeys) {
      if (remainder.startsWith(`${candidateKey}_`)) {
        matchedKey = candidateKey
        break
      }
    }
    if (matchedKey !== targetEnvKey) continue
    const suffix = remainder.slice(targetEnvKey.length + 1)
    if (!suffix || DESTINATION_METADATA_SUFFIXES.has(suffix)) continue
    if (RESERVED_DESTINATION_ENV_SUFFIXES.has(suffix)) {
      const globalVarName = suffix === 'RECOVERY_ROOT' ? 'OM_RECOVERY_ROOT' : `OM_BACKUP_${suffix}`
      warnings.push(
        `Ignored reserved destination env variable ${key}; set global ${globalVarName} instead.`,
      )
      continue
    }
    scoped[`OM_BACKUP_${suffix}`] = value
  }

  return { env: scoped as NodeJS.ProcessEnv, warnings }
}

export function collectMultiDestinationStaleWarnings(env: NodeJS.ProcessEnv): string[] {
  const warnings: string[] = []
  for (const key of Object.keys(env).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const val = env[key]
    if (typeof val !== 'string' || val.trim().length === 0) continue
    if (key.startsWith('OM_BACKUP_DEST_')) continue
    if (
      STALE_TOP_LEVEL_STORAGE_EXACT.has(key) ||
      STALE_TOP_LEVEL_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      warnings.push(
        `${key} is set alongside OM_BACKUP_DESTINATIONS and will be ignored. Move storage settings under OM_BACKUP_DEST_<KEY>_*.`,
      )
    }
  }
  return warnings
}

export function extractTargetLocationDetails(target: BackupTargetConfig | null): DestinationLocationDetails {
  let endpointHost: string | null = null
  let bucket: string | null = null
  let container: string | null = null
  let host: string | null = null
  let region: string | null = null
  let prefix: string | null = null
  let directoryName: string | null = null

  if (target) {
    if ('driver' in target && target.destination) {
      bucket = target.destination.bucket ?? null
      container = target.destination.container ?? null
      host = target.destination.host ?? null
      region = target.destination.region ?? null
      prefix = target.destination.prefix ?? null
      endpointHost = target.destination.endpointHost ?? null
      directoryName = target.destination.directoryName ?? null
    } else if (target.kind === 's3' && 'bucket' in target) {
      bucket = target.bucket
      region = target.region
      prefix = target.prefix
      if (target.endpoint) {
        try {
          endpointHost = new URL(target.endpoint).host || null
        } catch {
          endpointHost = null
        }
      }
    } else if (target.kind === 'directory' && 'outputDir' in target) {
      directoryName = basename(target.outputDir) || 'directory'
    }
  }

  let locationSummary: string | null = null
  if (target) {
    if (target.kind === 'ssh') {
      locationSummary = [host, prefix ?? directoryName].filter(Boolean).join(' / ') || target.label
    } else if (target.kind === 'azure-blob') {
      locationSummary =
        [container ? `${container}${prefix ? `/${prefix}` : ''}` : target.label, endpointHost]
          .filter(Boolean)
          .join(' — ') || target.label
    } else if (target.kind === 'directory') {
      locationSummary = directoryName ?? target.label
    } else {
      locationSummary =
        [bucket ? `${bucket}${prefix ? `/${prefix}` : ''}` : target.label, region, endpointHost]
          .filter(Boolean)
          .join(' — ') || target.label
    }
  }

  return {
    locationSummary,
    bucket,
    container,
    host,
    region,
    prefix,
    endpointHost,
    directoryName,
  }
}

export function resolveBackupRetentionExpiresAt(completedAt: Date, retentionDays: number): Date {
  return new Date(completedAt.getTime() + retentionDays * 24 * 60 * 60 * 1000)
}

function resolveBuiltinS3Target(
  env: NodeJS.ProcessEnv,
  missing: string[],
): BackupS3TargetConfig | null {
  const s3Bucket = readEnvString(env, 'OM_BACKUP_S3_BUCKET')
  if (!s3Bucket) {
    missing.push('OM_BACKUP_S3_BUCKET')
    return null
  }
  const region = readEnvString(env, 'OM_BACKUP_S3_REGION') ?? 'us-east-1'
  const rawEndpoint = readEnvString(env, 'OM_BACKUP_S3_ENDPOINT')
  let endpoint: string | null = null
  let endpointInvalid = false
  if (rawEndpoint) {
    try {
      const parsed = new URL(rawEndpoint)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        endpointInvalid = true
      } else {
        endpoint = rawEndpoint
      }
    } catch {
      endpointInvalid = true
    }
  }
  const accessKeyId = readEnvString(env, 'OM_BACKUP_S3_ACCESS_KEY_ID')
  const secretAccessKey = readEnvString(env, 'OM_BACKUP_S3_SECRET_ACCESS_KEY')
  const sessionToken = readEnvString(env, 'OM_BACKUP_S3_SESSION_TOKEN')
  const prefix = sanitizePrefix(readEnvString(env, 'OM_BACKUP_S3_PREFIX'))
  const forcePathStyle = parseBooleanWithDefault(env.OM_BACKUP_S3_FORCE_PATH_STYLE, Boolean(endpoint))

  if (endpointInvalid) {
    missing.push('OM_BACKUP_S3_ENDPOINT')
  }
  if (!accessKeyId || !secretAccessKey) {
    missing.push('OM_BACKUP_S3_CREDENTIALS')
    return null
  }
  if (endpointInvalid) return null

  return {
    kind: 's3',
    providerId: BUILTIN_S3_PROVIDER_ID,
    mode: 'remote',
    bucket: s3Bucket,
    region,
    endpoint,
    prefix,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    forcePathStyle,
    timeoutMs: readPositiveInt(env, 'OM_BACKUP_S3_TIMEOUT_MS', DEFAULT_BACKUP_S3_TIMEOUT_MS, 1, 24 * 60 * 60 * 1000),
    label: `S3 · ${region}`,
    capabilities: BUILTIN_S3_CAPABILITIES,
  }
}

function resolveBuiltinDirectoryTarget(
  env: NodeJS.ProcessEnv,
  missing: string[],
): BackupDirectoryTargetConfig | null {
  const outputDir = readEnvString(env, 'OM_BACKUP_OUTPUT_DIR')
  if (!outputDir || !isAbsolute(outputDir)) {
    missing.push('OM_BACKUP_OUTPUT_DIR')
    return null
  }
  const normalized = resolve(outputDir)
  const dirName = basename(normalized) || 'directory'
  return {
    kind: 'directory',
    providerId: BUILTIN_DIRECTORY_PROVIDER_ID,
    mode: 'local',
    outputDir: normalized,
    label: `Directory · ${dirName}`,
    capabilities: BUILTIN_DIRECTORY_CAPABILITIES,
  }
}

function buildBuiltinMissingHints(missingVars: readonly string[], envKey: string | null): BackupStorageEnvHint[] {
  const defaults: Record<string, string> = {
    OM_BACKUP_S3_BUCKET: 'Target S3 bucket name',
    OM_BACKUP_S3_CREDENTIALS: 'Set S3 access key ID and secret access key',
    OM_BACKUP_S3_ENDPOINT: 'Valid http:// or https:// endpoint URL for S3-compatible target',
    OM_BACKUP_OUTPUT_DIR: 'Absolute path to owner-only directory target',
  }
  return missingVars.map((envVar) => {
    const remapped = envKey ? remapDestinationEnvVar(envVar, envKey) : envVar
    const defaultHint =
      envVar === 'OM_BACKUP_S3_CREDENTIALS' && envKey
        ? `Set OM_BACKUP_DEST_${envKey}_S3_ACCESS_KEY_ID and OM_BACKUP_DEST_${envKey}_S3_SECRET_ACCESS_KEY`
        : (defaults[envVar] ?? `Configure ${remapped}`)
    return {
      envVar: remapped,
      ...(envKey ? {} : { hintKey: `backups.ui.unconfigured.items.${envVar}` }),
      defaultHint,
    }
  })
}

async function resolveSingleProviderTarget(params: {
  providerId: string
  env: NodeJS.ProcessEnv
  envKey: string | null
  options: ResolveBackupConfigOptions
}): Promise<{
  target: BackupTargetConfig | null
  missing: string[]
  missingHints: BackupStorageEnvHint[]
  errorCode: string | null
  kind: BackupStorageKind | null
  mode: BackupStorageMode | null
}> {
  const { providerId, env, envKey, options } = params
  if (providerId === BUILTIN_S3_PROVIDER_ID) {
    const rawMissing: string[] = []
    const target = resolveBuiltinS3Target(env, rawMissing)
    const missing = envKey ? rawMissing.map((m) => remapDestinationEnvVar(m, envKey)) : rawMissing
    const missingHints = buildBuiltinMissingHints(rawMissing, envKey)
    return {
      target,
      missing,
      missingHints,
      errorCode: target ? null : 'invalid_settings',
      kind: 's3',
      mode: 'remote',
    }
  }
  if (providerId === BUILTIN_DIRECTORY_PROVIDER_ID) {
    const rawMissing: string[] = []
    const target = resolveBuiltinDirectoryTarget(env, rawMissing)
    const missing = envKey ? rawMissing.map((m) => remapDestinationEnvVar(m, envKey)) : rawMissing
    const missingHints = buildBuiltinMissingHints(rawMissing, envKey)
    return {
      target,
      missing,
      missingHints,
      errorCode: target ? null : 'invalid_settings',
      kind: 'directory',
      mode: 'local',
    }
  }

  try {
    const plugin = await resolveRegisteredBackupStorageProvider(providerId, env, options)
    if (plugin.ok && plugin.driver && plugin.descriptor) {
      const pluginKind: BackupPluginTargetConfig['kind'] =
        plugin.descriptor.kind === 'directory' || plugin.descriptor.kind === 's3'
          ? 'custom'
          : plugin.descriptor.kind
      return {
        target: {
          kind: pluginKind,
          providerId: plugin.descriptor.providerId,
          mode: plugin.descriptor.mode,
          label: plugin.descriptor.label,
          fingerprint: plugin.descriptor.fingerprint,
          timeoutMs: plugin.descriptor.timeoutMs,
          capabilities: plugin.descriptor.capabilities,
          destination: plugin.descriptor.destination,
          driver: plugin.driver,
        },
        missing: [],
        missingHints: [],
        errorCode: null,
        kind: pluginKind,
        mode: plugin.descriptor.mode,
      }
    }
    const missing = envKey ? plugin.missing.map((m) => remapDestinationEnvVar(m, envKey)) : [...plugin.missing]
    const missingHints = envKey
      ? plugin.missingHints.map((h) => remapDestinationHint(h, envKey))
      : [...plugin.missingHints]
    return {
      target: null,
      missing,
      missingHints,
      errorCode: plugin.errorCode ?? (plugin.ok ? null : 'invalid_settings'),
      kind: null,
      mode: null,
    }
  } catch (error) {
    reportTelemetryError(error, {
      module: 'backups',
      code: 'backups.provider_resolve_failed',
      attributes: { providerId },
    })
    const fallbackVar = envKey ? `OM_BACKUP_DEST_${envKey}_PROVIDER` : BACKUP_STORAGE_PROVIDER_ENV
    return {
      target: null,
      missing: [fallbackVar],
      missingHints: [
        {
          envVar: fallbackVar,
          defaultHint: `Failed to initialize backup storage provider "${providerId}".`,
        },
      ],
      errorCode: 'invalid_settings',
      kind: null,
      mode: null,
    }
  }
}

const closedDrivers = new WeakSet<BackupStorageDriverInstance>()

async function safeCloseDriver(
  driver: BackupStorageDriverInstance | null | undefined,
  providerId?: string | null,
): Promise<void> {
  if (!driver || typeof driver.close !== 'function') return
  if (closedDrivers.has(driver)) return
  closedDrivers.add(driver)
  try {
    await driver.close()
  } catch (error) {
    reportTelemetryError(error, {
      module: 'backups',
      code: 'backups.driver_close_failed',
      attributes: providerId ? { providerId } : undefined,
    })
  }
}

export async function closeBackupConfigDrivers(config: ResolvedBackupConfig | null | undefined): Promise<void> {
  if (!config) return
  const seen = new Map<BackupStorageDriverInstance, string | null>()
  const collectDriver = (target: BackupTargetConfig | null | undefined) => {
    if (target && 'driver' in target && target.driver && !seen.has(target.driver)) {
      seen.set(target.driver, getBackupTargetProviderId(target))
    }
  }
  collectDriver(config.target)
  for (const dest of config.destinations ?? []) {
    collectDriver(dest.target)
  }
  await Promise.all(
    Array.from(seen.entries()).map(([driver, providerId]) => safeCloseDriver(driver, providerId)),
  )
}

export async function resolveBackupConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveBackupConfigOptions = {},
): Promise<ResolvedBackupConfig> {
  const missing: string[] = []
  const missingHints: BackupStorageEnvHint[] = []
  const providerWarnings: string[] = []
  let providerErrorCode: string | null = null

  const freshnessHours = readPositiveNumber(env, 'OM_BACKUP_FRESHNESS_HOURS', DEFAULT_BACKUP_FRESHNESS_HOURS)
  const retentionDays = readPositiveInt(env, 'OM_BACKUP_RETENTION_DAYS', DEFAULT_BACKUP_RETENTION_DAYS, 1, 3650)
  const requireVerifiedForFreshness = parseBooleanWithDefault(env.OM_BACKUP_REQUIRE_VERIFIED_FOR_FRESHNESS, false)
  const defaultCron = readEnvString(env, 'OM_BACKUP_CRON') ?? DEFAULT_BACKUP_CRON
  const heartbeatStaleMs = readPositiveInt(env, 'OM_BACKUP_HEARTBEAT_STALE_MS', DEFAULT_HEARTBEAT_STALE_MS, 1000)
  const heartbeatIntervalMs = readPositiveInt(env, 'OM_BACKUP_HEARTBEAT_INTERVAL_MS', DEFAULT_HEARTBEAT_INTERVAL_MS, 250)
  const progressThrottleMs = readPositiveInt(env, 'OM_BACKUP_PROGRESS_THROTTLE_MS', DEFAULT_PROGRESS_THROTTLE_MS, 50)
  const jobs = readPositiveInt(env, 'OM_BACKUP_JOBS', DEFAULT_BACKUP_JOBS, 1, 8)
  const reserveRaw = readEnvString(env, 'OM_BACKUP_RESERVE_BYTES')
  const reserveBytes = reserveRaw && /^\d+$/.test(reserveRaw) ? BigInt(reserveRaw) : undefined

  // Recipients file (age encryption is mandatory for admin-panel backups)
  const recipientsFile = readEnvString(env, 'OM_BACKUP_RECIPIENTS_FILE')
  let recipients: string[] = []
  let fingerprint: string | null = null
  if (!recipientsFile) {
    missing.push('OM_BACKUP_RECIPIENTS_FILE')
  } else {
    try {
      recipients = await recipientsFromFile(recipientsFile)
      fingerprint = recipientFingerprint(recipients)
    } catch {
      missing.push('OM_BACKUP_RECIPIENTS_FILE')
    }
  }

  const identityFile = readEnvString(env, 'OM_BACKUP_IDENTITY_FILE')
  const sourceService = readEnvString(env, 'OM_BACKUP_SOURCE_SERVICE')
  if (!sourceService) {
    missing.push('OM_BACKUP_SOURCE_SERVICE')
  }
  const serviceFile = readEnvString(env, 'PGSERVICEFILE')
  const passwordFile = readEnvString(env, 'PGPASSFILE')
  const binariesDir = readEnvString(env, 'OM_BACKUP_BINARIES_DIR') ?? ''

  const rawDestinations = readEnvString(env, 'OM_BACKUP_DESTINATIONS')

  // Multi-destination mode
  if (rawDestinations) {
    providerWarnings.push(...collectMultiDestinationStaleWarnings(env))
    const declared = parseDeclaredDestinations(rawDestinations)
    const allValidKeys = declared
      .filter((entry) => entry.errorCode === null && entry.envKey !== null)
      .map((entry) => entry.envKey!)

    const requestedDefault = readEnvString(env, 'OM_BACKUP_DEFAULT_DESTINATION')
    let defaultDestinationId: string | null = null
    if (requestedDefault) {
      if (declared.some((entry) => entry.id === requestedDefault)) {
        defaultDestinationId = requestedDefault
      } else {
        providerWarnings.push(
          `OM_BACKUP_DEFAULT_DESTINATION="${requestedDefault}" does not match any entry in OM_BACKUP_DESTINATIONS; falling back to the first destination.`,
        )
      }
    }
    if (!defaultDestinationId) {
      defaultDestinationId =
        declared.find((entry) => entry.errorCode === null)?.id ?? declared[0]?.id ?? null
    }

    const defaultEntryIndex = (() => {
      if (!defaultDestinationId) return -1
      const validMatch = declared.findIndex((entry) => entry.id === defaultDestinationId && entry.errorCode === null)
      if (validMatch !== -1) return validMatch
      return declared.findIndex((entry) => entry.id === defaultDestinationId)
    })()

    const destinations: ResolvedBackupDestination[] = []
    const seenFingerprints = new Map<string, string>()
    let hasAnyRemoteDeclared = false

    for (let entryIndex = 0; entryIndex < declared.length; entryIndex += 1) {
      const entry = declared[entryIndex]
      const isDefault = entryIndex === defaultEntryIndex
      const envKey = entry.envKey
      const explicitLabel = envKey ? readEnvString(env, `OM_BACKUP_DEST_${envKey}_LABEL`) : null
      const destRetentionDays = envKey
        ? readPositiveInt(env, `OM_BACKUP_DEST_${envKey}_RETENTION_DAYS`, retentionDays, 1, 3650)
        : retentionDays
      const destFreshnessHours = envKey
        ? readPositiveNumber(env, `OM_BACKUP_DEST_${envKey}_FRESHNESS_HOURS`, freshnessHours)
        : freshnessHours
      const providerId = envKey ? readEnvString(env, `OM_BACKUP_DEST_${envKey}_PROVIDER`) : null

      if (providerId && providerId !== BUILTIN_DIRECTORY_PROVIDER_ID) {
        hasAnyRemoteDeclared = true
      }

      if (entry.errorCode) {
        const hintVar = envKey ? `OM_BACKUP_DEST_${envKey}_PROVIDER` : 'OM_BACKUP_DESTINATIONS'
        destinations.push({
          id: entry.id,
          envKey,
          label: explicitLabel ?? entry.id,
          isDefault,
          configured: false,
          missing: [hintVar],
          missingHints: [{ envVar: hintVar, defaultHint: entry.errorDetail ?? entry.errorCode }],
          errorCode: entry.errorCode,
          providerId,
          kind: null,
          mode: null,
          target: null,
          fingerprint: null,
          locationSummary: null,
          bucket: null,
          container: null,
          host: null,
          region: null,
          prefix: null,
          endpointHost: null,
          directoryName: null,
          retentionDays: destRetentionDays,
          freshnessHours: destFreshnessHours,
        })
        continue
      }

      if (!providerId) {
        const providerVar = `OM_BACKUP_DEST_${envKey!}_PROVIDER`
        destinations.push({
          id: entry.id,
          envKey,
          label: explicitLabel ?? entry.id,
          isDefault,
          configured: false,
          missing: [providerVar],
          missingHints: [
            {
              envVar: providerVar,
              defaultHint: `Set ${providerVar} (e.g. open-mercato/directory, open-mercato/s3, open-mercato/ssh, open-mercato/cloudflare-r2)`,
            },
          ],
          errorCode: 'missing_provider',
          providerId: null,
          kind: null,
          mode: null,
          target: null,
          fingerprint: null,
          locationSummary: null,
          bucket: null,
          container: null,
          host: null,
          region: null,
          prefix: null,
          endpointHost: null,
          directoryName: null,
          retentionDays: destRetentionDays,
          freshnessHours: destFreshnessHours,
        })
        continue
      }

      const { env: scopedEnv, warnings: scopeWarnings } = buildScopedDestinationEnv(env, envKey!, allValidKeys)
      providerWarnings.push(...scopeWarnings)

      // Always resolve target descriptors across all destinations so duplicate_target_fingerprint
      // cannot be bypassed under options.destinationId; immediately close drivers that won't be used.
      const resolved = await resolveSingleProviderTarget({
        providerId,
        env: scopedEnv,
        envKey: envKey!,
        options,
      })

      let destTarget = resolved.target
      let destFingerprint = destTarget ? backupTargetFingerprint(destTarget) : null
      let destErrorCode = resolved.errorCode
      const destMissing = [...resolved.missing]
      const destMissingHints = [...resolved.missingHints]

      if (destTarget && getBackupTargetMode(destTarget) === 'remote') {
        hasAnyRemoteDeclared = true
      }

      if (destTarget && destFingerprint) {
        const existingOwner = seenFingerprints.get(destFingerprint)
        if (existingOwner) {
          if ('driver' in destTarget && destTarget.driver) {
            await safeCloseDriver(destTarget.driver, providerId)
          }
          destTarget = null
          destFingerprint = null
          destErrorCode = 'duplicate_target_fingerprint'
          const providerVar = `OM_BACKUP_DEST_${envKey!}_PROVIDER`
          destMissing.push(providerVar)
          destMissingHints.push({
            envVar: providerVar,
            defaultHint: `Destination "${entry.id}" resolves to the same physical target as "${existingOwner}". Point each destination to a distinct storage target.`,
          })
        } else {
          seenFingerprints.set(destFingerprint, entry.id)
        }
      }

      const location = extractTargetLocationDetails(destTarget)
      const shouldCloseDriverImmediately =
        Boolean(options.describeOnly) ||
        Boolean(options.destinationId && options.destinationId !== entry.id)
      if (shouldCloseDriverImmediately && destTarget && 'driver' in destTarget && destTarget.driver) {
        await safeCloseDriver(destTarget.driver, providerId)
      }
      const destConfigured = options.staticOnly
        ? destErrorCode === null && destMissing.length === 0
        : destTarget !== null && destMissing.length === 0 && destErrorCode === null

      destinations.push({
        id: entry.id,
        envKey,
        label: explicitLabel ?? destTarget?.label ?? entry.id,
        isDefault,
        configured: destConfigured,
        missing: destMissing,
        missingHints: destMissingHints,
        errorCode: destErrorCode,
        providerId,
        kind: destTarget?.kind ?? resolved.kind,
        mode: getBackupTargetMode(destTarget) ?? resolved.mode,
        ...(destTarget?.capabilities ? { capabilities: destTarget.capabilities } : {}),
        target: destTarget,
        fingerprint: destFingerprint,
        ...location,
        retentionDays: destRetentionDays,
        freshnessHours: destFreshnessHours,
      })
    }

    // Persistent workspace directory: if ANY declared destination is remote, workspace must be explicitly set
    const explicitWorkspace = readEnvString(env, 'OM_BACKUP_WORKSPACE')
    const recoveryRoot = readEnvString(env, 'OM_RECOVERY_ROOT')
    let workspaceDir: string | null = null
    if (explicitWorkspace && isAbsolute(explicitWorkspace)) {
      workspaceDir = resolve(explicitWorkspace)
    } else if (recoveryRoot && isAbsolute(recoveryRoot)) {
      workspaceDir = resolve(join(recoveryRoot, 'workspace'))
    } else if (!hasAnyRemoteDeclared) {
      const defaultLocal =
        destinations.find((d) => d.isDefault && d.target?.kind === 'directory' && 'outputDir' in d.target) ??
        destinations.find((d) => d.target?.kind === 'directory' && 'outputDir' in d.target)
      if (defaultLocal?.target && defaultLocal.target.kind === 'directory' && 'outputDir' in defaultLocal.target) {
        workspaceDir = resolve(join(defaultLocal.target.outputDir, '.workspace'))
      } else {
        missing.push('OM_BACKUP_WORKSPACE')
      }
    } else {
      missing.push('OM_BACKUP_WORKSPACE')
    }

    const configuredDestinations = destinations.filter((d) => d.configured)
    const primaryDest =
      (options.destinationId
        ? destinations.find((d) => d.id === options.destinationId && d.configured) ??
          destinations.find((d) => d.id === options.destinationId)
        : null) ??
      destinations.find((d) => d.isDefault && d.configured) ??
      configuredDestinations[0] ??
      destinations.find((d) => d.isDefault) ??
      destinations[0] ??
      null

    if (configuredDestinations.length === 0) {
      if (destinations.length === 0) {
        missing.push('OM_BACKUP_DESTINATIONS')
      } else {
        for (const dest of destinations) {
          for (const key of dest.missing) {
            if (!missing.includes(key)) missing.push(key)
          }
          for (const hint of dest.missingHints) {
            if (!missingHints.some((existing) => existing.envVar === hint.envVar)) {
              missingHints.push(hint)
            }
          }
        }
      }
      providerErrorCode = primaryDest?.errorCode ?? null
    }

    const primaryTarget = primaryDest?.target ?? null
    const targetSummary: BackupTargetSummary | null = primaryTarget
      ? {
          kind: primaryTarget.kind,
          providerId: getBackupTargetProviderId(primaryTarget) ?? undefined,
          mode: getBackupTargetMode(primaryTarget) ?? undefined,
          label: primaryDest?.label ?? primaryTarget.label,
          ...(primaryTarget.capabilities ? { capabilities: primaryTarget.capabilities } : {}),
        }
      : null

    const globalCustodyOk = recipients.length > 0 && workspaceDir !== null && sourceService !== null
    return {
      configured: globalCustodyOk && configuredDestinations.length > 0,
      missing,
      missingHints,
      providerId: primaryDest?.providerId ?? null,
      providerWarnings,
      providerErrorCode,
      multiDestination: true,
      defaultDestinationId,
      destinations,
      recipientsFile,
      recipients,
      recipientCount: recipients.length,
      recipientSetFingerprint: fingerprint,
      identityFile,
      target: primaryTarget,
      targetSummary,
      workspaceDir,
      sourceService,
      serviceFile,
      passwordFile,
      binariesDir,
      freshnessHours: primaryDest?.freshnessHours ?? freshnessHours,
      retentionDays: primaryDest?.retentionDays ?? retentionDays,
      requireVerifiedForFreshness,
      defaultCron,
      heartbeatStaleMs,
      heartbeatIntervalMs,
      progressThrottleMs,
      jobs,
      reserveBytes,
    }
  }

  // Legacy / single-destination mode (unchanged behavior, synthesized as 1-element destinations array with id='default')
  const explicitProvider = readEnvString(env, BACKUP_STORAGE_PROVIDER_ENV)
  let target: BackupTargetConfig | null = null
  let resolvedProviderId: string | null = explicitProvider
  const targetMissing: string[] = []

  if (explicitProvider) {
    providerWarnings.push(...collectStaleLegacyBackupTargetWarnings(explicitProvider, env))
    if (explicitProvider === BUILTIN_S3_PROVIDER_ID) {
      target = resolveBuiltinS3Target(env, targetMissing)
    } else if (explicitProvider === BUILTIN_DIRECTORY_PROVIDER_ID) {
      target = resolveBuiltinDirectoryTarget(env, targetMissing)
    } else {
      const plugin = await resolveRegisteredBackupStorageProvider(explicitProvider, env, options)
      if (plugin.ok && plugin.driver && plugin.descriptor) {
        const pluginKind: BackupPluginTargetConfig['kind'] =
          plugin.descriptor.kind === 'directory' || plugin.descriptor.kind === 's3'
            ? 'custom'
            : plugin.descriptor.kind
        target = {
          kind: pluginKind,
          providerId: plugin.descriptor.providerId,
          mode: plugin.descriptor.mode,
          label: plugin.descriptor.label,
          fingerprint: plugin.descriptor.fingerprint,
          timeoutMs: plugin.descriptor.timeoutMs,
          capabilities: plugin.descriptor.capabilities,
          destination: plugin.descriptor.destination,
          driver: plugin.driver,
        }
      } else {
        providerErrorCode = plugin.errorCode ?? null
        for (const key of plugin.missing) {
          if (!targetMissing.includes(key)) targetMissing.push(key)
        }
        missingHints.push(...plugin.missingHints)
      }
    }
  } else {
    const s3Bucket = readEnvString(env, 'OM_BACKUP_S3_BUCKET')
    const outputDir = readEnvString(env, 'OM_BACKUP_OUTPUT_DIR')
    if (s3Bucket) {
      resolvedProviderId = BUILTIN_S3_PROVIDER_ID
      target = resolveBuiltinS3Target(env, targetMissing)
    } else if (outputDir) {
      resolvedProviderId = BUILTIN_DIRECTORY_PROVIDER_ID
      target = resolveBuiltinDirectoryTarget(env, targetMissing)
    } else {
      targetMissing.push('OM_BACKUP_TARGET')
    }
  }

  for (const key of targetMissing) {
    if (!missing.includes(key)) missing.push(key)
  }

  // Persistent workspace directory
  const explicitWorkspace = readEnvString(env, 'OM_BACKUP_WORKSPACE')
  const recoveryRoot = readEnvString(env, 'OM_RECOVERY_ROOT')
  let workspaceDir: string | null = null
  if (explicitWorkspace && isAbsolute(explicitWorkspace)) {
    workspaceDir = resolve(explicitWorkspace)
  } else if (recoveryRoot && isAbsolute(recoveryRoot)) {
    workspaceDir = resolve(join(recoveryRoot, 'workspace'))
  } else if (target?.kind === 'directory' && 'outputDir' in target) {
    workspaceDir = resolve(join(target.outputDir, '.workspace'))
  } else {
    missing.push('OM_BACKUP_WORKSPACE')
  }

  const targetSummary: BackupTargetSummary | null = target
    ? {
        kind: target.kind,
        providerId:
          target.providerId ??
          (target.kind === 'directory' ? BUILTIN_DIRECTORY_PROVIDER_ID : BUILTIN_S3_PROVIDER_ID),
        mode: target.mode ?? (target.kind === 'directory' ? 'local' : 'remote'),
        label: target.label,
        ...(target.capabilities ? { capabilities: target.capabilities } : {}),
      }
    : null

  const location = extractTargetLocationDetails(target)
  const targetFingerprint = target ? backupTargetFingerprint(target) : null
  if (options.describeOnly && target && 'driver' in target && target.driver) {
    await safeCloseDriver(target.driver, resolvedProviderId)
  }
  const defaultDest: ResolvedBackupDestination = {
    id: DEFAULT_BACKUP_DESTINATION_ID,
    envKey: null,
    label: target?.label ?? DEFAULT_BACKUP_DESTINATION_ID,
    isDefault: true,
    configured: options.staticOnly
      ? targetMissing.length === 0 && providerErrorCode === null
      : target !== null && targetMissing.length === 0,
    missing: targetMissing,
    missingHints,
    errorCode: providerErrorCode,
    providerId: getBackupTargetProviderId(target) ?? resolvedProviderId,
    kind: target?.kind ?? null,
    mode: getBackupTargetMode(target),
    ...(target?.capabilities ? { capabilities: target.capabilities } : {}),
    target,
    fingerprint: targetFingerprint,
    ...location,
    retentionDays,
    freshnessHours,
  }

  return {
    configured: missing.length === 0 && target !== null && recipients.length > 0 && workspaceDir !== null,
    missing,
    missingHints,
    providerId: resolvedProviderId,
    providerWarnings,
    providerErrorCode,
    multiDestination: false,
    defaultDestinationId: DEFAULT_BACKUP_DESTINATION_ID,
    destinations: [defaultDest],
    recipientsFile,
    recipients,
    recipientCount: recipients.length,
    recipientSetFingerprint: fingerprint,
    identityFile,
    target,
    targetSummary,
    workspaceDir,
    sourceService,
    serviceFile,
    passwordFile,
    binariesDir,
    freshnessHours,
    retentionDays,
    requireVerifiedForFreshness,
    defaultCron,
    heartbeatStaleMs,
    heartbeatIntervalMs,
    progressThrottleMs,
    jobs,
    reserveBytes,
  }
}

export async function loadBackupIdentities(config: ResolvedBackupConfig): Promise<string[] | null> {
  if (!config.identityFile) return null
  const info = await lstat(config.identityFile).catch(() => null)
  if (!info || !info.isFile()) return null
  return identitiesFromFile(config.identityFile)
}

export interface FreshnessRunSnapshot {
  status: BackupRunStatus
  verifyStatus: BackupVerifyStatus
  finishedAt: Date | null | undefined
  verifiedAt?: Date | null | undefined
}

export function computeFreshnessState(params: {
  latestCompleted: FreshnessRunSnapshot | null
  latestVerifiedCompleted: FreshnessRunSnapshot | null
  freshnessHours: number
  requireVerifiedForFreshness: boolean
  now?: Date
}): BackupFreshnessState {
  const { latestCompleted, latestVerifiedCompleted, freshnessHours, requireVerifiedForFreshness } = params
  const now = params.now ?? new Date()

  if (!latestCompleted || !latestCompleted.finishedAt) {
    return 'never'
  }

  const thresholdMs = freshnessHours * 60 * 60 * 1000

  if (requireVerifiedForFreshness) {
    if (!latestVerifiedCompleted || !latestVerifiedCompleted.finishedAt) {
      return 'stale'
    }
    const ageMs = now.getTime() - latestVerifiedCompleted.finishedAt.getTime()
    return ageMs <= thresholdMs ? 'ok' : 'stale'
  }

  if (latestCompleted.verifyStatus === 'failed') {
    return 'stale'
  }

  const ageMs = now.getTime() - latestCompleted.finishedAt.getTime()
  return ageMs <= thresholdMs ? 'ok' : 'stale'
}

export interface AggregateFreshnessInput {
  multiDestination: boolean
  monitoredDestinationIds: readonly string[]
  destinationsById: ReadonlyMap<
    string,
    {
      configured: boolean
      freshnessState: BackupFreshnessState
      hasCompleted: boolean
    }
  >
}

/**
 * Computes aggregate top-level freshness in multi-destination mode per spec:
 * 1. Any monitored ID is missing from registry or resolves as unconfigured -> 'stale'
 * 2. No monitored destination has completed a backup for its current target -> 'never'
 * 3. Any monitored destination is 'stale' or 'never' -> 'stale'
 * 4. Every monitored destination is 'ok' -> 'ok'
 */
export function computeAggregateFreshnessState(input: AggregateFreshnessInput): BackupFreshnessState {
  const { monitoredDestinationIds, destinationsById } = input
  if (monitoredDestinationIds.length === 0) {
    return 'never'
  }

  let anyCompleted = false
  let anyNotOk = false

  for (const id of monitoredDestinationIds) {
    const dest = destinationsById.get(id)
    if (!dest || !dest.configured) {
      return 'stale'
    }
    if (dest.hasCompleted) {
      anyCompleted = true
    }
    if (dest.freshnessState !== 'ok') {
      anyNotOk = true
    }
  }

  if (!anyCompleted) {
    return 'never'
  }
  return anyNotOk ? 'stale' : 'ok'
}
