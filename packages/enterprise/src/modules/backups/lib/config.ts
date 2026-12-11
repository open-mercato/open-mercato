import { basename, isAbsolute, join, resolve } from 'node:path'
import { lstat } from 'node:fs/promises'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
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

export const DEFAULT_BACKUP_FRESHNESS_HOURS = 26
export const DEFAULT_BACKUP_RETENTION_DAYS = 35
export const DEFAULT_BACKUP_CRON = '0 2 * * *'
export const DEFAULT_HEARTBEAT_STALE_MS = 10 * 60 * 1000
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 1000
export const DEFAULT_PROGRESS_THROTTLE_MS = 2 * 1000
export const DEFAULT_BACKUP_JOBS = 2
export const BACKUP_ENGINE_VERSION = '1'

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

export interface ResolvedBackupConfig {
  configured: boolean
  missing: string[]
  missingHints?: BackupStorageEnvHint[]
  providerId?: string | null
  providerWarnings?: string[]
  providerErrorCode?: string | null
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

  // Target: explicit OM_BACKUP_STORAGE_PROVIDER wins over legacy S3/directory env vars
  const explicitProvider = readEnvString(env, BACKUP_STORAGE_PROVIDER_ENV)
  let target: BackupTargetConfig | null = null
  let resolvedProviderId: string | null = explicitProvider

  if (explicitProvider) {
    providerWarnings.push(...collectStaleLegacyBackupTargetWarnings(explicitProvider, env))
    if (explicitProvider === BUILTIN_S3_PROVIDER_ID) {
      target = resolveBuiltinS3Target(env, missing)
    } else if (explicitProvider === BUILTIN_DIRECTORY_PROVIDER_ID) {
      target = resolveBuiltinDirectoryTarget(env, missing)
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
          if (!missing.includes(key)) missing.push(key)
        }
        missingHints.push(...plugin.missingHints)
      }
    }
  } else {
    const s3Bucket = readEnvString(env, 'OM_BACKUP_S3_BUCKET')
    const outputDir = readEnvString(env, 'OM_BACKUP_OUTPUT_DIR')
    if (s3Bucket) {
      resolvedProviderId = BUILTIN_S3_PROVIDER_ID
      target = resolveBuiltinS3Target(env, missing)
    } else if (outputDir) {
      resolvedProviderId = BUILTIN_DIRECTORY_PROVIDER_ID
      target = resolveBuiltinDirectoryTarget(env, missing)
    } else {
      missing.push('OM_BACKUP_TARGET')
    }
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

  const sourceService = readEnvString(env, 'OM_BACKUP_SOURCE_SERVICE')
  if (!sourceService) {
    missing.push('OM_BACKUP_SOURCE_SERVICE')
  }
  const serviceFile = readEnvString(env, 'PGSERVICEFILE')
  const passwordFile = readEnvString(env, 'PGPASSFILE')
  const binariesDir = readEnvString(env, 'OM_BACKUP_BINARIES_DIR') ?? ''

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

  return {
    configured: missing.length === 0 && target !== null && recipients.length > 0 && workspaceDir !== null,
    missing,
    missingHints,
    providerId: resolvedProviderId,
    providerWarnings,
    providerErrorCode,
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
