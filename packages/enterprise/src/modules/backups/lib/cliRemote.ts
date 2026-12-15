import { lstat, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BACKUP_STORAGE_FIRST_PARTY_SCOPE,
  BACKUP_STORAGE_PROVIDER_ENV,
  BACKUP_STORAGE_RESERVED_NAMESPACE,
  BackupStorageDriverError,
  isBackupStorageDriverError,
  readBackupStorageProviderManifest,
  validateBackupStorageDriverPackageMetadata,
  type BackupStorageDriverDefinition,
  type BackupStorageEnvHint,
  type BackupStorageMode,
  type BackupStorageProviderRegistration,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { BackupError } from './engine/errors'
import {
  DEFAULT_BACKUP_DESTINATION_ID,
  buildScopedDestinationEnv,
  closeBackupConfigDrivers,
  collectMultiDestinationStaleWarnings,
  parseDeclaredDestinations,
  remapDestinationEnvVar,
  resolveBackupConfig,
  type DeclaredDestinationEntry,
} from './config'
import {
  BackupStorageError,
  createBackupArtifactStorage,
  isRemoteBackupStorage,
  listLocalArtifactFiles,
  type BackupArtifactStorage,
} from './storage'
import {
  BUILTIN_DIRECTORY_PROVIDER_ID,
  BUILTIN_S3_PROVIDER_ID,
  adaptDriverToBackupArtifactStorage,
  collectStaleLegacyBackupTargetWarnings,
} from './storageHost'
import { backupTargetFingerprint } from './storageTarget'

const logger = createLogger('backups').child({ component: 'cliRemote' })

/**
 * Closed ID -> package table for first-party Enterprise backup storage providers on isolated
 * disaster-recovery hosts. Never accepts arbitrary package names from env or CLI.
 */
export const FIRST_PARTY_BACKUP_STORAGE_PACKAGES: Readonly<Record<string, string>> = Object.freeze({
  'open-mercato/cloudflare-r2': '@open-mercato/enterprise-backup-storage-cloudflare-r2',
  'open-mercato/gcs': '@open-mercato/enterprise-backup-storage-gcs',
  'open-mercato/azure-blob': '@open-mercato/enterprise-backup-storage-azure-blob',
  'open-mercato/ssh': '@open-mercato/enterprise-backup-storage-ssh',
})

export const BACKUP_DESTINATION_ENV = 'OM_BACKUP_DESTINATION'
export const BACKUP_DESTINATIONS_ENV = 'OM_BACKUP_DESTINATIONS'
export const BACKUP_DEFAULT_DESTINATION_ENV = 'OM_BACKUP_DEFAULT_DESTINATION'

const SIXTY_FIVE_MIB = 65n * 1024n * 1024n

export type CliStorageProviderSource =
  | 'legacy-env'
  | 'built-in'
  | 'app-manifest'
  | 'installation-package'
  | 'cli-module'

export interface CliStaticDestinationInspection {
  readonly id: string
  readonly label: string
  readonly isDefault: boolean
  readonly providerId: string | null
  readonly mode: BackupStorageMode | null
  readonly configured: boolean
  readonly missingEnv: readonly string[]
  readonly warnings: readonly string[]
  readonly errorCode?: string
}

export interface CliStaticStorageInspection {
  readonly storageProviderId: string | null
  readonly storageProviderSource: CliStorageProviderSource | null
  readonly requiredEnv: readonly BackupStorageEnvHint[]
  readonly missingEnv: readonly string[]
  readonly warnings: readonly string[]
  readonly errorCode?: string
  readonly destinationId?: string | null
  readonly destinations?: readonly CliStaticDestinationInspection[]
}

export interface CliResolvedBackupStorage {
  readonly providerId: string
  readonly source: CliStorageProviderSource
  readonly storage: BackupArtifactStorage
  readonly isRemote: boolean
  readonly warnings: readonly string[]
  readonly destinationId?: string
  readonly outputDir?: string
}

export function assertEnterpriseCliRights(
  env: Record<string, string | undefined> = process.env,
): void {
  if (
    !parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) ||
    !parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS, false) ||
    !parseBooleanWithDefault(env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED, false)
  ) {
    throw new BackupError('BACKUP_ENTERPRISE_RIGHTS_REQUIRED', 3)
  }
}

export function mapDriverErrorToBackupError(error: unknown): BackupError {
  if (error instanceof BackupError) return error
  if (isBackupStorageDriverError(error)) {
    switch (error.code) {
      case 'enterprise_required':
        return new BackupError('BACKUP_ENTERPRISE_RIGHTS_REQUIRED', 3)
      case 'not_registered':
      case 'incompatible_driver':
      case 'invalid_settings':
      case 'custody_permissions_unsafe':
      case 'unsupported_server_extension':
        return new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
      case 'host_key_mismatch':
      case 'auth_failed':
      case 'permission_denied':
        return new BackupError('BACKUP_STORAGE_AUTH_FAILED', 3)
      case 'artifact_not_found':
      case 'manifest_not_found':
        return new BackupError('BACKUP_ARTIFACT_INTEGRITY_FAILED', 4)
      case 'staging_limit_exceeded':
        return new BackupError('BACKUP_STORAGE_DOWNLOAD_LIMIT', 4)
      case 'upload_failed':
      case 'download_failed':
      case 'delete_failed':
      case 'timeout':
      case 'probe_failed':
        return new BackupError('BACKUP_STORAGE_TRANSPORT_FAILED', 5, true)
    }
  }
  if (error instanceof BackupStorageError) {
    if (error.code === 'artifact_not_found' || error.code === 'manifest_not_found') {
      return new BackupError('BACKUP_ARTIFACT_INTEGRITY_FAILED', 4)
    }
    if (error.code === 'staging_limit_exceeded') {
      return new BackupError('BACKUP_STORAGE_DOWNLOAD_LIMIT', 4)
    }
    return new BackupError('BACKUP_STORAGE_TRANSPORT_FAILED', 5, true)
  }
  return new BackupError('BACKUP_STORAGE_TRANSPORT_FAILED', 5, true)
}

export function assertSafeRemoteSelector(value: string, label: string): string {
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.includes('\0') ||
    trimmed.includes('\\')
  ) {
    throw new BackupError('BACKUP_INVALID_ARGUMENTS', 2)
  }
  const parts = trimmed.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new BackupError('BACKUP_INVALID_ARGUMENTS', 2)
  }
  if (!label) {
    throw new BackupError('BACKUP_INVALID_ARGUMENTS', 2)
  }
  return parts.join('/')
}

export function computeDefaultMaxDownloadBytes(totalCipherBytes: string | bigint): bigint {
  const total = typeof totalCipherBytes === 'bigint' ? totalCipherBytes : BigInt(totalCipherBytes)
  const withHeadroom = (total * 105n + 99n) / 100n
  return withHeadroom + SIXTY_FIVE_MIB
}

function createInstallationRequire(): NodeRequire {
  return createRequire(import.meta.url)
}

async function assertPackageDirectoryCustody(
  pkgDir: string,
  options: { allowSymlinkTopDir: boolean },
): Promise<string> {
  if (!isAbsolute(pkgDir)) {
    throw new BackupStorageDriverError('invalid_settings', 'Backup storage provider module path must be absolute.')
  }
  let info
  try {
    info = await lstat(pkgDir)
  } catch (error) {
    throw new BackupStorageDriverError(
      'not_registered',
      `Backup storage provider package directory does not exist: ${pkgDir}`,
      { cause: error },
    )
  }
  if (!options.allowSymlinkTopDir && info.isSymbolicLink()) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      'Backup storage provider module directory must not be a symlink.',
    )
  }
  const resolvedDir = await realpath(pkgDir)
  const resolvedInfo = await lstat(resolvedDir)
  if (!resolvedInfo.isDirectory()) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      'Backup storage provider module path must be a directory.',
    )
  }
  // Reject group-writable or world-writable package directories
  if ((resolvedInfo.mode & 0o022) !== 0) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      'Backup storage provider package directory must not be group- or world-writable.',
    )
  }
  return resolvedDir
}

interface StaticPackageInspection {
  readonly pkgDir: string
  readonly pkgJsonPath: string
  readonly packageName: string
  readonly entryRelPath: string
  readonly driver: ReturnType<typeof validateBackupStorageDriverPackageMetadata>['driver']
}

async function readAndValidateStaticPackage(
  pkgDir: string,
  requestedProviderId: string | null,
  options: { allowSymlinkTopDir: boolean },
): Promise<StaticPackageInspection> {
  const safeDir = await assertPackageDirectoryCustody(pkgDir, options)
  const pkgJsonPath = join(safeDir, 'package.json')
  const pkgJsonStat = await lstat(pkgJsonPath).catch(() => null)
  if (!pkgJsonStat || pkgJsonStat.isSymbolicLink() || !pkgJsonStat.isFile()) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package directory "${safeDir}" is missing a valid non-symlink package.json.`,
    )
  }
  if ((pkgJsonStat.mode & 0o022) !== 0) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      `Package manifest "${pkgJsonPath}" must not be group- or world-writable.`,
    )
  }

  let parsedPkg: Record<string, unknown>
  try {
    parsedPkg = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Failed to parse backup storage driver package.json at ${pkgJsonPath}.`,
      { cause: error },
    )
  }

  const validated = validateBackupStorageDriverPackageMetadata(parsedPkg)
  if (requestedProviderId && validated.driver.id !== requestedProviderId) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Package "${validated.packageName}" declares provider "${validated.driver.id}", not "${requestedProviderId}".`,
    )
  }
  if (
    validated.driver.id.startsWith(`${BACKUP_STORAGE_RESERVED_NAMESPACE}/`) &&
    !validated.packageName.startsWith(BACKUP_STORAGE_FIRST_PARTY_SCOPE)
  ) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Reserved provider namespace "${BACKUP_STORAGE_RESERVED_NAMESPACE}/" requires a ${BACKUP_STORAGE_FIRST_PARTY_SCOPE}* package.`,
    )
  }

  // Determine compiled JS entrypoint from exports["."].default or main
  let entryRelPath = './dist/index.js'
  const exportsField = parsedPkg.exports as Record<string, unknown> | undefined
  const dotExport = exportsField?.['.']
  if (typeof dotExport === 'string') {
    entryRelPath = dotExport
  } else if (dotExport && typeof dotExport === 'object') {
    const def = (dotExport as Record<string, unknown>).default
    if (typeof def === 'string') entryRelPath = def
  } else if (typeof parsedPkg.main === 'string') {
    entryRelPath = parsedPkg.main
  }

  return {
    pkgDir: safeDir,
    pkgJsonPath,
    packageName: validated.packageName,
    entryRelPath,
    driver: validated.driver,
  }
}

function resolveFirstPartyPackageDirFromInstallation(providerId: string): string | null {
  const pkgName = FIRST_PARTY_BACKUP_STORAGE_PACKAGES[providerId]
  if (!pkgName) return null
  const installRequire = createInstallationRequire()
  try {
    const pkgJsonPath = installRequire.resolve(`${pkgName}/package.json`)
    return dirname(pkgJsonPath)
  } catch {
    return null
  }
}

function readSettingsForFirstPartyDriver(
  providerId: string,
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  switch (providerId) {
    case 'open-mercato/cloudflare-r2':
      return {
        accountId: env.OM_BACKUP_R2_ACCOUNT_ID?.trim() ?? '',
        bucket: env.OM_BACKUP_R2_BUCKET?.trim() ?? '',
        accessKeyId: env.OM_BACKUP_R2_ACCESS_KEY_ID?.trim() ?? '',
        secretAccessKey: env.OM_BACKUP_R2_SECRET_ACCESS_KEY?.trim() ?? '',
        prefix: env.OM_BACKUP_R2_PREFIX?.trim() || 'backups',
        jurisdiction: env.OM_BACKUP_R2_JURISDICTION?.trim().toLowerCase() || undefined,
        endpoint: env.OM_BACKUP_R2_ENDPOINT?.trim() || undefined,
        timeoutMs: env.OM_BACKUP_R2_TIMEOUT_MS?.trim() || undefined,
      }
    case 'open-mercato/gcs':
      return {
        bucket: env.OM_BACKUP_GCS_BUCKET?.trim() ?? '',
        prefix: env.OM_BACKUP_GCS_PREFIX?.trim() || 'backups',
        projectId: env.OM_BACKUP_GCS_PROJECT_ID?.trim() || undefined,
        keyFilename: env.OM_BACKUP_GCS_KEY_FILE?.trim() || undefined,
        endpoint: env.OM_BACKUP_GCS_ENDPOINT?.trim() || undefined,
        timeoutMs: env.OM_BACKUP_GCS_TIMEOUT_MS?.trim() || undefined,
      }
    case 'open-mercato/azure-blob':
      return {
        container: env.OM_BACKUP_AZURE_CONTAINER?.trim() ?? '',
        accountName: env.OM_BACKUP_AZURE_ACCOUNT?.trim() || undefined,
        connectionString: env.OM_BACKUP_AZURE_CONNECTION_STRING?.trim() || undefined,
        accountKey: env.OM_BACKUP_AZURE_ACCOUNT_KEY?.trim() || undefined,
        sasToken: env.OM_BACKUP_AZURE_SAS_TOKEN?.trim() || undefined,
        prefix: env.OM_BACKUP_AZURE_PREFIX?.trim() || 'backups',
        endpoint: env.OM_BACKUP_AZURE_ENDPOINT?.trim() || undefined,
        timeoutMs: env.OM_BACKUP_AZURE_TIMEOUT_MS?.trim() || undefined,
      }
    case 'open-mercato/ssh':
      return {
        host: env.OM_BACKUP_SSH_HOST?.trim() ?? '',
        port: env.OM_BACKUP_SSH_PORT?.trim() || 22,
        username: env.OM_BACKUP_SSH_USER?.trim() ?? '',
        remoteDir: env.OM_BACKUP_SSH_REMOTE_DIR?.trim() ?? '',
        privateKeyFile: env.OM_BACKUP_SSH_PRIVATE_KEY_FILE?.trim() ?? '',
        knownHostsFile: env.OM_BACKUP_SSH_KNOWN_HOSTS_FILE?.trim() ?? '',
        passphraseFile: env.OM_BACKUP_SSH_PASSPHRASE_FILE?.trim() || undefined,
        timeoutMs: env.OM_BACKUP_SSH_TIMEOUT_MS?.trim() || undefined,
      }
    default:
      return env as Record<string, unknown>
  }
}

function resolveDefaultDestinationId(
  declared: readonly DeclaredDestinationEntry[],
  env: Record<string, string | undefined>,
): { defaultDestinationId: string | null; warning: string | null } {
  const requestedDefault = env[BACKUP_DEFAULT_DESTINATION_ENV]?.trim() || null
  if (requestedDefault) {
    if (declared.some((entry) => entry.id === requestedDefault)) {
      return { defaultDestinationId: requestedDefault, warning: null }
    }
    return {
      defaultDestinationId:
        declared.find((entry) => entry.errorCode === null)?.id ?? declared[0]?.id ?? null,
      warning: `${BACKUP_DEFAULT_DESTINATION_ENV}="${requestedDefault}" does not match any entry in ${BACKUP_DESTINATIONS_ENV}; falling back to the first destination.`,
    }
  }
  return {
    defaultDestinationId:
      declared.find((entry) => entry.errorCode === null)?.id ?? declared[0]?.id ?? null,
    warning: null,
  }
}

function remapEnvHint(hint: BackupStorageEnvHint, envKey: string | null): BackupStorageEnvHint {
  if (!envKey) return hint
  const remapped = remapDestinationEnvVar(hint.envVar, envKey)
  if (remapped === hint.envVar) return hint
  return {
    ...hint,
    envVar: remapped,
    defaultHint: hint.defaultHint.replaceAll(hint.envVar, remapped),
  }
}

function inspectBuiltinProviderStatic(
  providerId: typeof BUILTIN_DIRECTORY_PROVIDER_ID | typeof BUILTIN_S3_PROVIDER_ID,
  env: Record<string, string | undefined>,
  envKey: string | null,
): {
  mode: BackupStorageMode
  missingEnv: string[]
  defaultLabel: string | null
  fingerprint: string | null
} {
  const remap = (name: string) => (envKey ? remapDestinationEnvVar(name, envKey) : name)
  if (providerId === BUILTIN_DIRECTORY_PROVIDER_ID) {
    const rawDir = env.OM_BACKUP_OUTPUT_DIR?.trim() || null
    if (!rawDir || !isAbsolute(rawDir)) {
      return {
        mode: 'local',
        missingEnv: [remap('OM_BACKUP_OUTPUT_DIR')],
        defaultLabel: null,
        fingerprint: null,
      }
    }
    const normalized = resolve(rawDir)
    const dirName = basename(normalized) || 'directory'
    return {
      mode: 'local',
      missingEnv: [],
      defaultLabel: `Directory · ${dirName}`,
      fingerprint: backupTargetFingerprint({
        kind: 'directory',
        outputDir: normalized,
        label: `Directory · ${dirName}`,
      }),
    }
  }

  const missingEnv: string[] = []
  const bucket = env.OM_BACKUP_S3_BUCKET?.trim() || null
  if (!bucket) missingEnv.push(remap('OM_BACKUP_S3_BUCKET'))
  const region = env.OM_BACKUP_S3_REGION?.trim() || 'us-east-1'
  const rawEndpoint = env.OM_BACKUP_S3_ENDPOINT?.trim() || null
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
  if (endpointInvalid) missingEnv.push(remap('OM_BACKUP_S3_ENDPOINT'))
  const accessKeyId = env.OM_BACKUP_S3_ACCESS_KEY_ID?.trim() || null
  const secretAccessKey = env.OM_BACKUP_S3_SECRET_ACCESS_KEY?.trim() || null
  if (!accessKeyId || !secretAccessKey) {
    missingEnv.push(remap('OM_BACKUP_S3_CREDENTIALS'))
  }
  const rawPrefix = env.OM_BACKUP_S3_PREFIX?.trim() || null
  const cleanedPrefix = rawPrefix ? rawPrefix.replace(/^\/+|\/+$/g, '') : ''
  const prefix = cleanedPrefix.length > 0 ? cleanedPrefix : 'backups'
  const forcePathStyle = parseBooleanWithDefault(env.OM_BACKUP_S3_FORCE_PATH_STYLE, Boolean(endpoint))

  const fingerprint =
    missingEnv.length === 0 && bucket && accessKeyId && secretAccessKey
      ? backupTargetFingerprint({
          kind: 's3',
          bucket,
          region,
          endpoint,
          prefix,
          accessKeyId,
          secretAccessKey,
          sessionToken: env.OM_BACKUP_S3_SESSION_TOKEN?.trim() || null,
          forcePathStyle,
          label: `S3 · ${region}`,
        })
      : null

  return {
    mode: 'remote',
    missingEnv,
    defaultLabel: bucket ? `S3 · ${region}` : null,
    fingerprint,
  }
}

interface StaticSingleProviderResult {
  readonly providerId: string | null
  readonly source: CliStorageProviderSource | null
  readonly mode: BackupStorageMode | null
  readonly defaultLabel: string | null
  readonly requiredEnv: readonly BackupStorageEnvHint[]
  readonly missingEnv: readonly string[]
  readonly errorCode?: string
  readonly builtinFingerprint?: string | null
}

async function inspectSingleProviderStatic(params: {
  providerId: string | null
  providerModuleFlag?: string
  env: Record<string, string | undefined>
  envKey: string | null
  getRegistrations: () => Promise<readonly BackupStorageProviderRegistration[]>
}): Promise<StaticSingleProviderResult> {
  const { providerId, providerModuleFlag, env, envKey, getRegistrations } = params
  const providerVar = envKey ? `OM_BACKUP_DEST_${envKey}_PROVIDER` : BACKUP_STORAGE_PROVIDER_ENV

  if (providerModuleFlag) {
    try {
      const inspected = await readAndValidateStaticPackage(providerModuleFlag, providerId, {
        allowSymlinkTopDir: false,
      })
      const requiredEnv = inspected.driver.requiredEnv.map((h) => remapEnvHint(h, envKey))
      const missingEnv = inspected.driver.requiredEnv
        .filter((h) => !env[h.envVar]?.trim())
        .map((h) => (envKey ? remapDestinationEnvVar(h.envVar, envKey) : h.envVar))
      return {
        providerId: inspected.driver.id,
        source: 'cli-module',
        mode: inspected.driver.mode,
        defaultLabel: null,
        requiredEnv,
        missingEnv,
      }
    } catch (error) {
      return {
        providerId,
        source: 'cli-module',
        mode: null,
        defaultLabel: null,
        requiredEnv: [],
        missingEnv: [providerVar],
        errorCode: isBackupStorageDriverError(error) ? error.code : 'incompatible_driver',
      }
    }
  }

  if (!providerId) {
    return {
      providerId: null,
      source: null,
      mode: null,
      defaultLabel: null,
      requiredEnv: [],
      missingEnv: envKey ? [providerVar] : [],
      ...(envKey ? { errorCode: 'missing_provider' } : {}),
    }
  }

  if (providerId === BUILTIN_S3_PROVIDER_ID || providerId === BUILTIN_DIRECTORY_PROVIDER_ID) {
    const builtin = inspectBuiltinProviderStatic(providerId, env, envKey)
    return {
      providerId,
      source: 'built-in',
      mode: builtin.mode,
      defaultLabel: builtin.defaultLabel,
      requiredEnv: [],
      missingEnv: builtin.missingEnv,
      builtinFingerprint: builtin.fingerprint,
    }
  }

  const registrations = await getRegistrations()
  const reg = registrations.find((entry) => entry.id === providerId)
  if (reg) {
    const requiredEnv = reg.requiredEnv.map((h) => remapEnvHint(h, envKey))
    const missingEnv = reg.requiredEnv
      .filter((h) => !env[h.envVar]?.trim())
      .map((h) => (envKey ? remapDestinationEnvVar(h.envVar, envKey) : h.envVar))
    return {
      providerId: reg.id,
      source: 'app-manifest',
      mode: reg.mode,
      defaultLabel: null,
      requiredEnv,
      missingEnv,
    }
  }

  const installDir = resolveFirstPartyPackageDirFromInstallation(providerId)
  if (installDir) {
    try {
      const inspected = await readAndValidateStaticPackage(installDir, providerId, {
        allowSymlinkTopDir: true,
      })
      const requiredEnv = inspected.driver.requiredEnv.map((h) => remapEnvHint(h, envKey))
      const missingEnv = inspected.driver.requiredEnv
        .filter((h) => !env[h.envVar]?.trim())
        .map((h) => (envKey ? remapDestinationEnvVar(h.envVar, envKey) : h.envVar))
      return {
        providerId: inspected.driver.id,
        source: 'installation-package',
        mode: inspected.driver.mode,
        defaultLabel: null,
        requiredEnv,
        missingEnv,
      }
    } catch (error) {
      return {
        providerId,
        source: 'installation-package',
        mode: null,
        defaultLabel: null,
        requiredEnv: [],
        missingEnv: [providerVar],
        errorCode: isBackupStorageDriverError(error) ? error.code : 'incompatible_driver',
      }
    }
  }

  return {
    providerId,
    source: null,
    mode: null,
    defaultLabel: null,
    requiredEnv: [],
    missingEnv: [providerVar],
    errorCode: 'not_registered',
  }
}

/**
 * Strictly static provider inspection for `mercato-backup configure`.
 * NEVER calls `import()` on any external driver module and safe on an unattested host.
 */
export async function inspectCliBackupStorageStatic(params: {
  destinationFlag?: string
  providerFlag?: string
  providerModuleFlag?: string
  env?: Record<string, string | undefined>
  registrations?: readonly BackupStorageProviderRegistration[]
}): Promise<CliStaticStorageInspection> {
  const env = params.env ?? process.env
  const rawDestinations = env[BACKUP_DESTINATIONS_ENV]?.trim() || null
  const requestedDestinationId = params.destinationFlag?.trim() || env[BACKUP_DESTINATION_ENV]?.trim() || null
  const explicitProviderFlag = params.providerFlag?.trim() || null

  let cachedRegistrations: readonly BackupStorageProviderRegistration[] | null = params.registrations ?? null
  const getRegistrations = async () => {
    if (!cachedRegistrations) {
      cachedRegistrations = await readBackupStorageProviderManifest()
    }
    return cachedRegistrations
  }

  // Multi-destination static inspection (ZERO dynamic import() calls)
  if (rawDestinations) {
    const warnings = collectMultiDestinationStaleWarnings(env)
    const declared = parseDeclaredDestinations(rawDestinations)
    const allValidKeys = declared
      .filter((entry) => entry.errorCode === null && entry.envKey !== null)
      .map((entry) => entry.envKey!)

    const { defaultDestinationId, warning: defaultWarning } = resolveDefaultDestinationId(declared, env)
    if (defaultWarning) warnings.push(defaultWarning)

    const seenBuiltinFingerprints = new Map<string, string>()
    const destinations: CliStaticDestinationInspection[] = []
    const destinationMeta = new Map<
      string,
      {
        source: CliStorageProviderSource | null
        requiredEnv: readonly BackupStorageEnvHint[]
      }
    >()

    for (const entry of declared) {
      const isDefault = entry.id === defaultDestinationId
      const envKey = entry.envKey
      const explicitLabel = envKey ? env[`OM_BACKUP_DEST_${envKey}_LABEL`]?.trim() || null : null
      const providerId = envKey ? env[`OM_BACKUP_DEST_${envKey}_PROVIDER`]?.trim() || null : null

      if (entry.errorCode) {
        const missingVar = envKey ? `OM_BACKUP_DEST_${envKey}_PROVIDER` : BACKUP_DESTINATIONS_ENV
        destinations.push({
          id: entry.id,
          label: explicitLabel ?? entry.id,
          isDefault,
          providerId,
          mode: null,
          configured: false,
          missingEnv: [missingVar],
          warnings: [],
          errorCode: entry.errorCode,
        })
        destinationMeta.set(entry.id, { source: null, requiredEnv: [] })
        continue
      }

      if (!providerId) {
        const providerVar = `OM_BACKUP_DEST_${envKey!}_PROVIDER`
        destinations.push({
          id: entry.id,
          label: explicitLabel ?? entry.id,
          isDefault,
          providerId: null,
          mode: null,
          configured: false,
          missingEnv: [providerVar],
          warnings: [],
          errorCode: 'missing_provider',
        })
        destinationMeta.set(entry.id, { source: null, requiredEnv: [] })
        continue
      }

      const { env: scopedEnv, warnings: destWarnings } = buildScopedDestinationEnv(env, envKey!, allValidKeys)
      const useModuleFlag =
        params.providerModuleFlag &&
        (requestedDestinationId === entry.id || (!requestedDestinationId && explicitProviderFlag === providerId))
          ? params.providerModuleFlag
          : undefined

      const inspected = await inspectSingleProviderStatic({
        providerId,
        providerModuleFlag: useModuleFlag,
        env: scopedEnv,
        envKey: envKey!,
        getRegistrations,
      })

      let errorCode = inspected.errorCode
      const missingEnv = [...inspected.missingEnv]
      if (!errorCode && inspected.builtinFingerprint) {
        const existingOwner = seenBuiltinFingerprints.get(inspected.builtinFingerprint)
        if (existingOwner) {
          errorCode = 'duplicate_target_fingerprint'
          const providerVar = `OM_BACKUP_DEST_${envKey!}_PROVIDER`
          if (!missingEnv.includes(providerVar)) missingEnv.push(providerVar)
        } else {
          seenBuiltinFingerprints.set(inspected.builtinFingerprint, entry.id)
        }
      }

      const configured = !errorCode && missingEnv.length === 0
      destinations.push({
        id: entry.id,
        label: explicitLabel ?? inspected.defaultLabel ?? entry.id,
        isDefault,
        providerId: inspected.providerId,
        mode: inspected.mode,
        configured,
        missingEnv,
        warnings: destWarnings,
        ...(errorCode ? { errorCode } : {}),
      })
      destinationMeta.set(entry.id, { source: inspected.source, requiredEnv: inspected.requiredEnv })
      for (const w of destWarnings) {
        if (!warnings.includes(w)) warnings.push(w)
      }
    }

    if (requestedDestinationId) {
      const selected = destinations.find((d) => d.id === requestedDestinationId)
      if (!selected) {
        return {
          destinationId: requestedDestinationId,
          storageProviderId: null,
          storageProviderSource: null,
          requiredEnv: [],
          missingEnv: [BACKUP_DESTINATION_ENV],
          warnings,
          errorCode: 'unknown_destination',
          destinations,
        }
      }
      const meta = destinationMeta.get(selected.id) ?? { source: null, requiredEnv: [] }
      if (explicitProviderFlag && selected.providerId && explicitProviderFlag !== selected.providerId) {
        return {
          destinationId: selected.id,
          storageProviderId: selected.providerId,
          storageProviderSource: meta.source,
          requiredEnv: meta.requiredEnv,
          missingEnv: selected.missingEnv,
          warnings,
          errorCode: 'destination_provider_conflict',
          destinations,
        }
      }
      return {
        destinationId: selected.id,
        storageProviderId: selected.providerId,
        storageProviderSource: meta.source,
        requiredEnv: meta.requiredEnv,
        missingEnv: selected.missingEnv,
        warnings,
        ...(selected.errorCode ? { errorCode: selected.errorCode } : {}),
        destinations,
      }
    }

    if (explicitProviderFlag || params.providerModuleFlag) {
      const explicitInspection = await inspectSingleProviderStatic({
        providerId: explicitProviderFlag,
        providerModuleFlag: params.providerModuleFlag,
        env,
        envKey: null,
        getRegistrations,
      })
      return {
        destinationId: null,
        storageProviderId: explicitInspection.providerId,
        storageProviderSource: explicitInspection.source,
        requiredEnv: explicitInspection.requiredEnv,
        missingEnv: explicitInspection.missingEnv,
        warnings,
        ...(explicitInspection.errorCode ? { errorCode: explicitInspection.errorCode } : {}),
        destinations,
      }
    }

    const primary = destinations.find((d) => d.isDefault) ?? destinations[0] ?? null
    const primaryMeta = primary ? (destinationMeta.get(primary.id) ?? { source: null, requiredEnv: [] }) : { source: null, requiredEnv: [] }
    return {
      destinationId: primary?.id ?? null,
      storageProviderId: primary?.providerId ?? null,
      storageProviderSource: primaryMeta.source,
      requiredEnv: primaryMeta.requiredEnv,
      missingEnv: primary?.missingEnv ?? [],
      warnings,
      ...(primary?.errorCode ? { errorCode: primary.errorCode } : {}),
      destinations,
    }
  }

  // Legacy single-destination mode
  if (requestedDestinationId && requestedDestinationId !== DEFAULT_BACKUP_DESTINATION_ID) {
    return {
      destinationId: requestedDestinationId,
      storageProviderId: null,
      storageProviderSource: null,
      requiredEnv: [],
      missingEnv: [BACKUP_DESTINATION_ENV],
      warnings: [],
      errorCode: 'unknown_destination',
    }
  }

  const requestedId = explicitProviderFlag || env[BACKUP_STORAGE_PROVIDER_ENV]?.trim() || null
  const warnings = requestedId ? collectStaleLegacyBackupTargetWarnings(requestedId, env) : []
  const destinationExtra = requestedDestinationId ? { destinationId: requestedDestinationId } : {}

  if (params.providerModuleFlag) {
    const inspected = await inspectSingleProviderStatic({
      providerId: requestedId,
      providerModuleFlag: params.providerModuleFlag,
      env,
      envKey: null,
      getRegistrations,
    })
    return {
      ...destinationExtra,
      storageProviderId: inspected.providerId,
      storageProviderSource: inspected.source,
      requiredEnv: inspected.requiredEnv,
      missingEnv: inspected.missingEnv,
      warnings,
      ...(inspected.errorCode ? { errorCode: inspected.errorCode } : {}),
    }
  }

  if (!requestedId) {
    if (env.OM_BACKUP_S3_BUCKET?.trim()) {
      const missingEnv =
        !env.OM_BACKUP_S3_ACCESS_KEY_ID?.trim() || !env.OM_BACKUP_S3_SECRET_ACCESS_KEY?.trim()
          ? ['OM_BACKUP_S3_CREDENTIALS']
          : []
      return {
        ...destinationExtra,
        storageProviderId: BUILTIN_S3_PROVIDER_ID,
        storageProviderSource: 'legacy-env',
        requiredEnv: [],
        missingEnv,
        warnings,
      }
    }
    if (env.OM_BACKUP_OUTPUT_DIR?.trim()) {
      return {
        ...destinationExtra,
        storageProviderId: BUILTIN_DIRECTORY_PROVIDER_ID,
        storageProviderSource: 'legacy-env',
        requiredEnv: [],
        missingEnv: [],
        warnings,
      }
    }
    return {
      ...destinationExtra,
      storageProviderId: null,
      storageProviderSource: null,
      requiredEnv: [],
      missingEnv: [],
      warnings,
    }
  }

  const inspected = await inspectSingleProviderStatic({
    providerId: requestedId,
    env,
    envKey: null,
    getRegistrations,
  })
  return {
    ...destinationExtra,
    storageProviderId: inspected.providerId,
    storageProviderSource: inspected.source,
    requiredEnv: inspected.requiredEnv,
    missingEnv: inspected.missingEnv,
    warnings,
    ...(inspected.errorCode ? { errorCode: inspected.errorCode } : {}),
  }
}

async function importAndInstantiateFromStaticPackage(
  inspected: StaticPackageInspection,
  env: Record<string, string | undefined>,
): Promise<BackupArtifactStorage> {
  const entryAbs = resolve(inspected.pkgDir, inspected.entryRelPath)
  const entryReal = await realpath(entryAbs).catch(() => null)
  if (!entryReal) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      `Backup storage driver entrypoint does not exist inside "${inspected.pkgDir}".`,
    )
  }
  const relToPkg = relative(inspected.pkgDir, entryReal)
  if (!relToPkg || relToPkg.startsWith('..') || isAbsolute(relToPkg)) {
    throw new BackupStorageDriverError(
      'custody_permissions_unsafe',
      `Backup storage driver entrypoint escapes package directory "${inspected.pkgDir}".`,
    )
  }

  // Enforce non-symlink, owner-only write custody on every intermediate directory and the entrypoint file
  const segments = relToPkg.split(sep).filter(Boolean)
  let walk = inspected.pkgDir
  for (let i = 0; i < segments.length; i += 1) {
    walk = join(walk, segments[i]!)
    const st = await lstat(walk).catch(() => null)
    const isLeaf = i === segments.length - 1
    if (!st || st.isSymbolicLink() || (isLeaf ? !st.isFile() : !st.isDirectory())) {
      throw new BackupStorageDriverError(
        'custody_permissions_unsafe',
        `Backup storage driver entrypoint path "${walk}" must be a regular non-symlink ${isLeaf ? 'file' : 'directory'}.`,
      )
    }
    if ((st.mode & 0o022) !== 0) {
      throw new BackupStorageDriverError(
        'custody_permissions_unsafe',
        `Backup storage driver entrypoint path "${walk}" must not be group- or world-writable.`,
      )
    }
  }

  const mod = (await import(pathToFileURL(entryReal).href)) as Record<string, unknown>
  const definition = (mod.default ??
    Object.values(mod).find(
      (v) =>
        v &&
        typeof v === 'object' &&
        (v as { contractVersion?: unknown }).contractVersion === BACKUP_STORAGE_DRIVER_CONTRACT_VERSION &&
        typeof (v as { create?: unknown }).create === 'function',
    )) as BackupStorageDriverDefinition | undefined

  if (
    !definition ||
    definition.contractVersion !== BACKUP_STORAGE_DRIVER_CONTRACT_VERSION ||
    definition.id !== inspected.driver.id ||
    definition.kind !== inspected.driver.kind ||
    definition.mode !== inspected.driver.mode ||
    definition.edition !== inspected.driver.edition ||
    typeof definition.create !== 'function' ||
    !definition.settingsSchema ||
    typeof definition.settingsSchema.safeParse !== 'function'
  ) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      `Backup storage driver module "${inspected.packageName}" did not export matching metadata/definition for "${inspected.driver.id}".`,
    )
  }

  const readEnvFn = Object.values(mod).find(
    (v): v is (env?: Record<string, string | undefined>) => Record<string, unknown> =>
      typeof v === 'function' && /^read.*SettingsFromEnv$/.test(v.name),
  )
  const rawSettings = readEnvFn ? readEnvFn(env) : readSettingsForFirstPartyDriver(definition.id, env)
  const parsed = definition.settingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    throw new BackupStorageDriverError(
      'invalid_settings',
      `Invalid configuration for backup storage provider "${definition.id}".`,
    )
  }

  const driver = await definition.create(parsed.data, { logger })
  return adaptDriverToBackupArtifactStorage(driver)
}

async function resolveSingleCliProvider(params: {
  providerId: string | null
  providerModuleFlag?: string
  env: Record<string, string | undefined>
  registrations?: readonly BackupStorageProviderRegistration[]
  warnings: readonly string[]
  destinationId?: string
}): Promise<CliResolvedBackupStorage> {
  const { providerId, providerModuleFlag, env, warnings, destinationId } = params
  const destinationExtra = destinationId ? { destinationId } : {}

  try {
    if (providerModuleFlag) {
      const inspected = await readAndValidateStaticPackage(providerModuleFlag, providerId, {
        allowSymlinkTopDir: false,
      })
      const storage = await importAndInstantiateFromStaticPackage(inspected, env)
      return {
        providerId: inspected.driver.id,
        source: 'cli-module',
        storage,
        isRemote: isRemoteBackupStorage(storage),
        warnings,
        ...destinationExtra,
      }
    }

    if (!providerId) {
      throw new BackupStorageDriverError('invalid_settings', 'Backup storage provider ID is required.')
    }

    const buildSingleProviderEnv = (): NodeJS.ProcessEnv => {
      const nextEnv: NodeJS.ProcessEnv = {
        ...env,
        [BACKUP_STORAGE_PROVIDER_ENV]: providerId,
      }
      delete nextEnv[BACKUP_DESTINATIONS_ENV]
      delete nextEnv[BACKUP_DEFAULT_DESTINATION_ENV]
      delete nextEnv[BACKUP_DESTINATION_ENV]
      return nextEnv
    }

    if (providerId === BUILTIN_DIRECTORY_PROVIDER_ID || providerId === BUILTIN_S3_PROVIDER_ID) {
      const cfg = await resolveBackupConfig(buildSingleProviderEnv())
      if (!cfg.target) {
        await closeBackupConfigDrivers(cfg)
        throw new BackupStorageDriverError(
          'invalid_settings',
          `Built-in provider "${providerId}" is missing required environment variables: ${cfg.missing.join(', ')}`,
          { missing: cfg.missing },
        )
      }
      const storage = createBackupArtifactStorage(cfg.target)
      const outputDir =
        cfg.target.kind === 'directory' && 'outputDir' in cfg.target ? cfg.target.outputDir : undefined
      return {
        providerId,
        source: 'built-in',
        storage,
        isRemote: isRemoteBackupStorage(storage),
        warnings,
        ...destinationExtra,
        ...(outputDir ? { outputDir } : {}),
      }
    }

    // Check registered app manifest first
    const registrations = params.registrations ?? (await readBackupStorageProviderManifest())
    const reg = registrations.find((entry) => entry.id === providerId)
    if (reg) {
      const cfg = await resolveBackupConfig(
        buildSingleProviderEnv(),
        { registrations },
      )
      if (!cfg.target) {
        await closeBackupConfigDrivers(cfg)
        throw new BackupStorageDriverError(
          (cfg.providerErrorCode as BackupStorageDriverError['code']) || 'invalid_settings',
          `Backup storage provider "${providerId}" could not be initialized.`,
          { missing: cfg.missing },
        )
      }
      const storage = createBackupArtifactStorage(cfg.target)
      return {
        providerId,
        source: 'app-manifest',
        storage,
        isRemote: isRemoteBackupStorage(storage),
        warnings,
        ...destinationExtra,
      }
    }

    // Isolated recovery host: closed first-party ID -> package table anchored to installation
    const installDir = resolveFirstPartyPackageDirFromInstallation(providerId)
    if (!installDir) {
      throw new BackupStorageDriverError(
        'not_registered',
        `Backup storage provider "${providerId}" is not registered or installed.`,
      )
    }
    const inspected = await readAndValidateStaticPackage(installDir, providerId, {
      allowSymlinkTopDir: true,
    })
    const storage = await importAndInstantiateFromStaticPackage(inspected, env)
    return {
      providerId: inspected.driver.id,
      source: 'installation-package',
      storage,
      isRemote: isRemoteBackupStorage(storage),
      warnings,
      ...destinationExtra,
    }
  } catch (error) {
    throw mapDriverErrorToBackupError(error)
  }
}

/**
 * Resolves an active backup storage provider or named multi-destination target for standalone
 * `mercato-backup` commands.
 * Enforces all 3 Enterprise/commercial-rights gates BEFORE any destination or driver resolution.
 */
export async function resolveCliBackupStorage(params: {
  command?: string
  operation?: string
  destinationFlag?: string
  providerFlag?: string
  providerModuleFlag?: string
  hasExplicitOutput?: boolean
  hasExplicitArtifact?: boolean
  env?: Record<string, string | undefined>
  registrations?: readonly BackupStorageProviderRegistration[]
}): Promise<CliResolvedBackupStorage | null> {
  const env = params.env ?? process.env
  const rawDestinations = env[BACKUP_DESTINATIONS_ENV]?.trim() || null
  const requestedDestinationId = params.destinationFlag?.trim() || env[BACKUP_DESTINATION_ENV]?.trim() || null
  const explicitProviderFlag = params.providerFlag?.trim() || null
  const envProviderId = env[BACKUP_STORAGE_PROVIDER_ENV]?.trim() || null
  const providerModuleFlag = params.providerModuleFlag?.trim() || undefined
  const hasExplicitLocalPath = Boolean(params.hasExplicitOutput || params.hasExplicitArtifact)

  // Nothing to resolve: pure legacy local path mode
  if (!rawDestinations && !requestedDestinationId && !explicitProviderFlag && !envProviderId && !providerModuleFlag) {
    return null
  }
  // Multi-destination env is set, but user explicitly supplied --output or --artifact with no destination/provider override
  if (rawDestinations && !requestedDestinationId && !explicitProviderFlag && !providerModuleFlag && hasExplicitLocalPath) {
    return null
  }

  // Enforce all 3 Enterprise + commercial-rights flags BEFORE any destination lookup, built-in resolution, or external import()
  assertEnterpriseCliRights(env)

  // Explicit --destination when OM_BACKUP_DESTINATIONS is unset
  if (!rawDestinations && requestedDestinationId) {
    if (requestedDestinationId !== DEFAULT_BACKUP_DESTINATION_ID) {
      throw new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
    }
    const legacyProviderId =
      envProviderId ||
      (env.OM_BACKUP_S3_BUCKET?.trim()
        ? BUILTIN_S3_PROVIDER_ID
        : env.OM_BACKUP_OUTPUT_DIR?.trim()
          ? BUILTIN_DIRECTORY_PROVIDER_ID
          : null)
    if (explicitProviderFlag && legacyProviderId && explicitProviderFlag !== legacyProviderId) {
      throw new BackupError('BACKUP_DESTINATION_PROVIDER_CONFLICT', 3)
    }
    const resolvedProviderId = explicitProviderFlag ?? legacyProviderId
    if (!resolvedProviderId && !providerModuleFlag) {
      throw new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
    }
    const warnings = resolvedProviderId ? collectStaleLegacyBackupTargetWarnings(resolvedProviderId, env) : []
    return resolveSingleCliProvider({
      providerId: resolvedProviderId,
      providerModuleFlag,
      env,
      registrations: params.registrations,
      warnings,
      destinationId: DEFAULT_BACKUP_DESTINATION_ID,
    })
  }

  // Multi-destination mode (OM_BACKUP_DESTINATIONS is set)
  if (rawDestinations) {
    // Explicit --storage-provider / --storage-provider-module without --destination -> isolated-host provider override
    if (!requestedDestinationId && (explicitProviderFlag || providerModuleFlag)) {
      const warnings = explicitProviderFlag ? collectStaleLegacyBackupTargetWarnings(explicitProviderFlag, env) : []
      return resolveSingleCliProvider({
        providerId: explicitProviderFlag,
        providerModuleFlag,
        env,
        registrations: params.registrations,
        warnings,
      })
    }

    const warnings = collectMultiDestinationStaleWarnings(env)
    const declared = parseDeclaredDestinations(rawDestinations)
    const allValidKeys = declared
      .filter((entry) => entry.errorCode === null && entry.envKey !== null)
      .map((entry) => entry.envKey!)

    let selectedId: string | null = requestedDestinationId
    if (!selectedId) {
      const requiresExplicitOnMulti =
        params.command === 'restore' ||
        params.command === 'exercise' ||
        (params.command === 'preflight' && (params.operation === 'restore' || params.operation === 'exercise'))
      if (declared.length > 1 && requiresExplicitOnMulti) {
        throw new BackupError('BACKUP_DESTINATION_REQUIRED', 3)
      }
      const { defaultDestinationId, warning: defaultWarning } = resolveDefaultDestinationId(declared, env)
      if (defaultWarning) warnings.push(defaultWarning)
      selectedId = defaultDestinationId
    }

    const entry = selectedId ? declared.find((candidate) => candidate.id === selectedId) : undefined
    if (!entry || entry.errorCode !== null || !entry.envKey) {
      throw new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
    }

    const destinationProviderId = env[`OM_BACKUP_DEST_${entry.envKey}_PROVIDER`]?.trim() || null
    if (!destinationProviderId) {
      throw new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
    }

    if (explicitProviderFlag && explicitProviderFlag !== destinationProviderId) {
      throw new BackupError('BACKUP_DESTINATION_PROVIDER_CONFLICT', 3)
    }

    // Guard duplicate physical targets for built-in directory/s3 destinations
    if (
      destinationProviderId === BUILTIN_DIRECTORY_PROVIDER_ID ||
      destinationProviderId === BUILTIN_S3_PROVIDER_ID
    ) {
      const seenFingerprints = new Map<string, string>()
      for (const candidate of declared) {
        if (candidate.errorCode !== null || !candidate.envKey) continue
        const candidateProvider = env[`OM_BACKUP_DEST_${candidate.envKey}_PROVIDER`]?.trim() || null
        if (
          candidateProvider !== BUILTIN_DIRECTORY_PROVIDER_ID &&
          candidateProvider !== BUILTIN_S3_PROVIDER_ID
        ) {
          continue
        }
        const { env: candidateScoped } = buildScopedDestinationEnv(env, candidate.envKey, allValidKeys)
        const inspected = inspectBuiltinProviderStatic(candidateProvider, candidateScoped, candidate.envKey)
        if (!inspected.fingerprint) continue
        const owner = seenFingerprints.get(inspected.fingerprint)
        if (owner) {
          if (candidate.id === entry.id) {
            throw new BackupError('BACKUP_STORAGE_CONFIG_INVALID', 3)
          }
        } else {
          seenFingerprints.set(inspected.fingerprint, candidate.id)
        }
      }
    }

    const { env: scopedEnv, warnings: scopeWarnings } = buildScopedDestinationEnv(env, entry.envKey, allValidKeys)
    warnings.push(...scopeWarnings)

    return resolveSingleCliProvider({
      providerId: destinationProviderId,
      providerModuleFlag,
      env: scopedEnv,
      registrations: params.registrations,
      warnings,
      destinationId: entry.id,
    })
  }

  // Legacy single-provider mode
  const requestedId = explicitProviderFlag || envProviderId || null
  const warnings = requestedId ? collectStaleLegacyBackupTargetWarnings(requestedId, env) : []
  return resolveSingleCliProvider({
    providerId: requestedId,
    providerModuleFlag,
    env,
    registrations: params.registrations,
    warnings,
  })
}

/**
 * Uploads any remaining files from a sealed local staging directory to remote storage,
 * guaranteeing `index.age` uploads before `manifest.json` and `manifest.json` uploads strictly LAST.
 */
export async function uploadLocalArtifactToRemoteStorage(params: {
  storage: BackupArtifactStorage
  storagePrefix: string
  localDir: string
  signal?: AbortSignal
}): Promise<void> {
  const { storage, storagePrefix, localDir, signal } = params
  const allFiles = await listLocalArtifactFiles(localDir)
  const existing = await storage.listUploadedPaths(storagePrefix, signal)
  const ordered = allFiles
    .filter((f) => f !== 'manifest.json' && f !== 'index.age')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (allFiles.includes('index.age')) ordered.push('index.age')
  if (allFiles.includes('manifest.json')) ordered.push('manifest.json')

  for (const relPath of ordered) {
    signal?.throwIfAborted()
    if (relPath !== 'manifest.json' && existing.has(relPath)) continue
    await storage.uploadFile(storagePrefix, relPath, join(localDir, relPath), signal)
  }
}
