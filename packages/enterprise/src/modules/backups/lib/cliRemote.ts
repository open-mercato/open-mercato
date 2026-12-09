import { lstat, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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
  type BackupStorageProviderRegistration,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { BackupError } from './engine/errors'
import { resolveBackupConfig } from './config'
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

const SIXTY_FIVE_MIB = 65n * 1024n * 1024n

export type CliStorageProviderSource =
  | 'legacy-env'
  | 'built-in'
  | 'app-manifest'
  | 'installation-package'
  | 'cli-module'

export interface CliStaticStorageInspection {
  readonly storageProviderId: string | null
  readonly storageProviderSource: CliStorageProviderSource | null
  readonly requiredEnv: readonly BackupStorageEnvHint[]
  readonly missingEnv: readonly string[]
  readonly warnings: readonly string[]
  readonly errorCode?: string
}

export interface CliResolvedBackupStorage {
  readonly providerId: string
  readonly source: CliStorageProviderSource
  readonly storage: BackupArtifactStorage
  readonly isRemote: boolean
  readonly warnings: readonly string[]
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

/**
 * Strictly static provider inspection for `mercato-backup configure`.
 * NEVER calls `import()` on any external driver module and safe on an unattested host.
 */
export async function inspectCliBackupStorageStatic(params: {
  providerFlag?: string
  providerModuleFlag?: string
  env?: Record<string, string | undefined>
  registrations?: readonly BackupStorageProviderRegistration[]
}): Promise<CliStaticStorageInspection> {
  const env = params.env ?? process.env
  const requestedId = params.providerFlag?.trim() || env[BACKUP_STORAGE_PROVIDER_ENV]?.trim() || null
  const warnings = requestedId ? collectStaleLegacyBackupTargetWarnings(requestedId, env) : []

  if (params.providerModuleFlag) {
    try {
      const inspected = await readAndValidateStaticPackage(params.providerModuleFlag, requestedId, {
        allowSymlinkTopDir: false,
      })
      const missingEnv = inspected.driver.requiredEnv
        .filter((h) => !env[h.envVar]?.trim())
        .map((h) => h.envVar)
      return {
        storageProviderId: inspected.driver.id,
        storageProviderSource: 'cli-module',
        requiredEnv: inspected.driver.requiredEnv,
        missingEnv,
        warnings,
      }
    } catch (error) {
      return {
        storageProviderId: requestedId,
        storageProviderSource: 'cli-module',
        requiredEnv: [],
        missingEnv: [BACKUP_STORAGE_PROVIDER_ENV],
        warnings,
        errorCode: isBackupStorageDriverError(error) ? error.code : 'incompatible_driver',
      }
    }
  }

  if (!requestedId) {
    if (env.OM_BACKUP_S3_BUCKET?.trim()) {
      const missingEnv =
        !env.OM_BACKUP_S3_ACCESS_KEY_ID?.trim() || !env.OM_BACKUP_S3_SECRET_ACCESS_KEY?.trim()
          ? ['OM_BACKUP_S3_CREDENTIALS']
          : []
      return {
        storageProviderId: BUILTIN_S3_PROVIDER_ID,
        storageProviderSource: 'legacy-env',
        requiredEnv: [],
        missingEnv,
        warnings,
      }
    }
    if (env.OM_BACKUP_OUTPUT_DIR?.trim()) {
      return {
        storageProviderId: BUILTIN_DIRECTORY_PROVIDER_ID,
        storageProviderSource: 'legacy-env',
        requiredEnv: [],
        missingEnv: [],
        warnings,
      }
    }
    return {
      storageProviderId: null,
      storageProviderSource: null,
      requiredEnv: [],
      missingEnv: [],
      warnings,
    }
  }

  if (requestedId === BUILTIN_S3_PROVIDER_ID || requestedId === BUILTIN_DIRECTORY_PROVIDER_ID) {
    const missingEnv: string[] = []
    if (requestedId === BUILTIN_S3_PROVIDER_ID) {
      if (!env.OM_BACKUP_S3_BUCKET?.trim()) missingEnv.push('OM_BACKUP_S3_BUCKET')
      if (!env.OM_BACKUP_S3_ACCESS_KEY_ID?.trim() || !env.OM_BACKUP_S3_SECRET_ACCESS_KEY?.trim()) {
        missingEnv.push('OM_BACKUP_S3_CREDENTIALS')
      }
    } else if (!env.OM_BACKUP_OUTPUT_DIR?.trim()) {
      missingEnv.push('OM_BACKUP_OUTPUT_DIR')
    }
    return {
      storageProviderId: requestedId,
      storageProviderSource: 'built-in',
      requiredEnv: [],
      missingEnv,
      warnings,
    }
  }

  const registrations = params.registrations ?? (await readBackupStorageProviderManifest())
  const reg = registrations.find((entry) => entry.id === requestedId)
  if (reg) {
    const missingEnv = reg.requiredEnv.filter((h) => !env[h.envVar]?.trim()).map((h) => h.envVar)
    return {
      storageProviderId: reg.id,
      storageProviderSource: 'app-manifest',
      requiredEnv: reg.requiredEnv,
      missingEnv,
      warnings,
    }
  }

  const installDir = resolveFirstPartyPackageDirFromInstallation(requestedId)
  if (installDir) {
    try {
      const inspected = await readAndValidateStaticPackage(installDir, requestedId, {
        allowSymlinkTopDir: true,
      })
      const missingEnv = inspected.driver.requiredEnv
        .filter((h) => !env[h.envVar]?.trim())
        .map((h) => h.envVar)
      return {
        storageProviderId: inspected.driver.id,
        storageProviderSource: 'installation-package',
        requiredEnv: inspected.driver.requiredEnv,
        missingEnv,
        warnings,
      }
    } catch (error) {
      return {
        storageProviderId: requestedId,
        storageProviderSource: 'installation-package',
        requiredEnv: [],
        missingEnv: [BACKUP_STORAGE_PROVIDER_ENV],
        warnings,
        errorCode: isBackupStorageDriverError(error) ? error.code : 'incompatible_driver',
      }
    }
  }

  return {
    storageProviderId: requestedId,
    storageProviderSource: null,
    requiredEnv: [],
    missingEnv: [BACKUP_STORAGE_PROVIDER_ENV],
    warnings,
    errorCode: 'not_registered',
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

/**
 * Resolves an active backup storage provider for standalone `mercato-backup` commands.
 * Enforces all 3 Enterprise/commercial-rights gates BEFORE any external lookup or `import()`.
 */
export async function resolveCliBackupStorage(params: {
  providerFlag?: string
  providerModuleFlag?: string
  env?: Record<string, string | undefined>
  registrations?: readonly BackupStorageProviderRegistration[]
}): Promise<CliResolvedBackupStorage | null> {
  const env = params.env ?? process.env
  const requestedId = params.providerFlag?.trim() || env[BACKUP_STORAGE_PROVIDER_ENV]?.trim() || null
  if (!requestedId && !params.providerModuleFlag) {
    return null
  }

  // Enforce all 3 Enterprise + commercial-rights flags BEFORE any external lookup or import()
  assertEnterpriseCliRights(env)

  const warnings = requestedId ? collectStaleLegacyBackupTargetWarnings(requestedId, env) : []

  try {
    if (params.providerModuleFlag) {
      const inspected = await readAndValidateStaticPackage(params.providerModuleFlag, requestedId, {
        allowSymlinkTopDir: false,
      })
      const storage = await importAndInstantiateFromStaticPackage(inspected, env)
      return {
        providerId: inspected.driver.id,
        source: 'cli-module',
        storage,
        isRemote: isRemoteBackupStorage(storage),
        warnings,
      }
    }

    if (requestedId === BUILTIN_DIRECTORY_PROVIDER_ID || requestedId === BUILTIN_S3_PROVIDER_ID) {
      const cfg = await resolveBackupConfig({
        ...env,
        [BACKUP_STORAGE_PROVIDER_ENV]: requestedId,
      })
      if (!cfg.target) {
        throw new BackupStorageDriverError(
          'invalid_settings',
          `Built-in provider "${requestedId}" is missing required environment variables: ${cfg.missing.join(', ')}`,
          { missing: cfg.missing },
        )
      }
      const storage = createBackupArtifactStorage(cfg.target)
      return {
        providerId: requestedId,
        source: 'built-in',
        storage,
        isRemote: isRemoteBackupStorage(storage),
        warnings,
      }
    }

    // Check registered app manifest first
    const registrations = params.registrations ?? (await readBackupStorageProviderManifest())
    const reg = registrations.find((entry) => entry.id === requestedId)
    if (reg) {
      const cfg = await resolveBackupConfig(
        { ...env, [BACKUP_STORAGE_PROVIDER_ENV]: requestedId! },
        { registrations },
      )
      if (!cfg.target) {
        throw new BackupStorageDriverError(
          (cfg.providerErrorCode as BackupStorageDriverError['code']) || 'invalid_settings',
          `Backup storage provider "${requestedId}" could not be initialized.`,
          { missing: cfg.missing },
        )
      }
      const storage = createBackupArtifactStorage(cfg.target)
      return {
        providerId: requestedId!,
        source: 'app-manifest',
        storage,
        isRemote: isRemoteBackupStorage(storage),
        warnings,
      }
    }

    // Isolated recovery host: closed first-party ID -> package table anchored to installation
    const installDir = resolveFirstPartyPackageDirFromInstallation(requestedId!)
    if (!installDir) {
      throw new BackupStorageDriverError(
        'not_registered',
        `Backup storage provider "${requestedId}" is not registered or installed.`,
      )
    }
    const inspected = await readAndValidateStaticPackage(installDir, requestedId, {
      allowSymlinkTopDir: true,
    })
    const storage = await importAndInstantiateFromStaticPackage(inspected, env)
    return {
      providerId: inspected.driver.id,
      source: 'installation-package',
      storage,
      isRemote: isRemoteBackupStorage(storage),
      warnings,
    }
  } catch (error) {
    throw mapDriverErrorToBackupError(error)
  }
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
