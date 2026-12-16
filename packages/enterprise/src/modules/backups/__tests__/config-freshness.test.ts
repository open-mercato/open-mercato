import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  defineBackupStorageDriver,
  defineBackupStorageProviderRegistration,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import {
  buildScopedDestinationEnv,
  closeBackupConfigDrivers,
  computeAggregateFreshnessState,
  computeFreshnessState,
  resolveBackupConfig,
} from '../lib/config'
import {
  backupTargetFingerprint,
  findDestinationByFingerprint,
  findDestinationById,
  resolveRunDestination,
} from '../lib/storageTarget'

describe('backups config and freshness', () => {
  let tempDir: string
  let recipientsFile: string
  let outputDir: string
  let workspaceDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'om-backups-cfg-'))
    await chmod(tempDir, 0o700)
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    recipientsFile = join(tempDir, 'recipients.txt')
    await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
    outputDir = join(tempDir, 'output')
    workspaceDir = join(tempDir, 'workspace')
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('reports missing configuration items when env is empty', async () => {
    const config = await resolveBackupConfig({})
    expect(config.configured).toBe(false)
    expect(config.missing).toContain('OM_BACKUP_RECIPIENTS_FILE')
    expect(config.missing).toContain('OM_BACKUP_TARGET')
    expect(config.missing).toContain('OM_BACKUP_WORKSPACE')
    expect(config.missing).toContain('OM_BACKUP_SOURCE_SERVICE')
    expect(config.target).toBeNull()
    expect(config.recipientCount).toBe(0)
  })

  it('resolves valid directory target and age recipients with fingerprint', async () => {
    const config = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_OUTPUT_DIR: outputDir,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_FRESHNESS_HOURS: '12',
      OM_BACKUP_RETENTION_DAYS: '14',
    })
    expect(config.configured).toBe(true)
    expect(config.missing).toEqual([])
    expect(config.recipientCount).toBe(1)
    expect(config.recipientSetFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(config.targetSummary).toMatchObject({
      kind: 'directory',
      providerId: 'open-mercato/directory',
      mode: 'local',
      label: 'Directory · output',
    })
    expect(config.freshnessHours).toBe(12)
    expect(config.retentionDays).toBe(14)
  })

  it('resolves S3 target and requires credentials', async () => {
    const unconfiguredS3 = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_S3_BUCKET: 'acme-backups',
      OM_BACKUP_S3_REGION: 'eu-central-1',
      OM_BACKUP_WORKSPACE: workspaceDir,
    })
    expect(unconfiguredS3.configured).toBe(false)
    expect(unconfiguredS3.missing).toContain('OM_BACKUP_S3_CREDENTIALS')

    const configuredS3 = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_S3_BUCKET: 'acme-backups',
      OM_BACKUP_S3_REGION: 'eu-central-1',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'secret-example',
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(configuredS3.configured).toBe(true)
    expect(configuredS3.targetSummary).toMatchObject({
      kind: 's3',
      providerId: 'open-mercato/s3',
      mode: 'remote',
      label: 'S3 · eu-central-1',
    })

    const badEndpointS3 = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_S3_BUCKET: 'acme-backups',
      OM_BACKUP_S3_ENDPOINT: 'not-a-valid-url',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'secret-example',
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(badEndpointS3.configured).toBe(false)
    expect(badEndpointS3.missing).toContain('OM_BACKUP_S3_ENDPOINT')
  })

  it('computes freshness states accurately across ok, stale, never, and failed verification', () => {
    const now = new Date('2026-12-07T12:00:00.000Z')

    expect(
      computeFreshnessState({
        latestCompleted: null,
        latestVerifiedCompleted: null,
        freshnessHours: 26,
        requireVerifiedForFreshness: false,
        now,
      }),
    ).toBe('never')

    expect(
      computeFreshnessState({
        latestCompleted: { status: 'completed', verifyStatus: 'none', finishedAt: new Date('2026-12-07T06:00:00.000Z') },
        latestVerifiedCompleted: null,
        freshnessHours: 26,
        requireVerifiedForFreshness: false,
        now,
      }),
    ).toBe('ok')

    expect(
      computeFreshnessState({
        latestCompleted: { status: 'completed', verifyStatus: 'none', finishedAt: new Date('2026-12-05T06:00:00.000Z') },
        latestVerifiedCompleted: null,
        freshnessHours: 26,
        requireVerifiedForFreshness: false,
        now,
      }),
    ).toBe('stale')

    // Failed verification marks freshness stale even when recent
    expect(
      computeFreshnessState({
        latestCompleted: { status: 'completed', verifyStatus: 'failed', finishedAt: new Date('2026-12-07T11:00:00.000Z') },
        latestVerifiedCompleted: null,
        freshnessHours: 26,
        requireVerifiedForFreshness: false,
        now,
      }),
    ).toBe('stale')

    // Require verified for freshness
    expect(
      computeFreshnessState({
        latestCompleted: { status: 'completed', verifyStatus: 'none', finishedAt: new Date('2026-12-07T11:00:00.000Z') },
        latestVerifiedCompleted: null,
        freshnessHours: 26,
        requireVerifiedForFreshness: true,
        now,
      }),
    ).toBe('stale')

    expect(
      computeFreshnessState({
        latestCompleted: { status: 'completed', verifyStatus: 'none', finishedAt: new Date('2026-12-07T11:00:00.000Z') },
        latestVerifiedCompleted: { status: 'completed', verifyStatus: 'passed', finishedAt: new Date('2026-12-07T02:00:00.000Z') },
        freshnessHours: 26,
        requireVerifiedForFreshness: true,
        now,
      }),
    ).toBe('ok')
  })

  it('synthesizes legacy single-destination config as default destination with identical fingerprint', async () => {
    await mkdir(outputDir, { mode: 0o700 })
    const config = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_OUTPUT_DIR: outputDir,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(config.multiDestination).toBe(false)
    expect(config.defaultDestinationId).toBe('default')
    expect(config.destinations).toHaveLength(1)
    expect(config.destinations[0]).toMatchObject({
      id: 'default',
      isDefault: true,
      configured: true,
      providerId: 'open-mercato/directory',
      mode: 'local',
      fingerprint: backupTargetFingerprint(config.target!),
    })
  })

  it('resolves heterogeneous multi-destination configs (directory + s3 + plugin) with isolated env projection', async () => {
    const localDir = join(tempDir, 'local-nvme')
    await mkdir(localDir, { mode: 0o700 })
    const closeSpy = jest.fn().mockResolvedValue(undefined)

    const mockSshDriver = defineBackupStorageDriver({
      contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
      id: 'open-mercato/ssh',
      kind: 'ssh',
      mode: 'remote',
      edition: 'enterprise',
      settingsSchema: z.object({
        host: z.string().min(1, 'OM_BACKUP_SSH_HOST is required'),
        remoteDir: z.string().min(1, 'OM_BACKUP_SSH_REMOTE_DIR is required'),
        knownHostsFile: z.string().min(1, 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE is required'),
      }),
      create(settings) {
        return {
          descriptor: {
            providerId: 'open-mercato/ssh',
            kind: 'ssh',
            mode: 'remote',
            label: `SSH · ${settings.host}`,
            fingerprint: `ssh-fp-${settings.host}-${settings.remoteDir}`.padEnd(64, '0').slice(0, 64),
            timeoutMs: 30_000,
            capabilities: {
              multipartUpload: false,
              chunkVerification: true,
              orphanedUploadCleanup: true,
              atomicManifestPublish: true,
            },
            destination: {
              host: settings.host,
              prefix: settings.remoteDir,
            },
          },
          storagePrefixForBackup: (id) => `${settings.remoteDir}/${id}`,
          probe: async () => ({ ok: true }),
          uploadFile: async () => undefined,
          listUploadedPaths: async () => new Set(),
          downloadFile: async () => null,
          downloadArtifact: async (_p, d) => d,
          deleteArtifact: async () => undefined,
          close: closeSpy,
        }
      },
    })

    const registrations = [
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-backup-storage-ssh',
          openMercato: {
            backupStorageDriver: {
              contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
              id: 'open-mercato/ssh',
              kind: 'ssh',
              mode: 'remote',
              edition: 'enterprise',
              requiredEnv: [
                { envVar: 'OM_BACKUP_SSH_HOST', defaultHint: 'SSH hostname' },
                { envVar: 'OM_BACKUP_SSH_REMOTE_DIR', defaultHint: 'SSH remote dir' },
                { envVar: 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE', defaultHint: 'Path to known_hosts' },
              ],
            },
          },
        },
        load: async () => mockSshDriver,
        settings: (env = process.env) => ({
          host: env.OM_BACKUP_SSH_HOST?.trim() ?? '',
          remoteDir: env.OM_BACKUP_SSH_REMOTE_DIR?.trim() ?? '',
          knownHostsFile: env.OM_BACKUP_SSH_KNOWN_HOSTS_FILE?.trim() ?? '',
        }),
      }),
    ]

    const config = await resolveBackupConfig(
      {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
        OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
        OM_BACKUP_WORKSPACE: workspaceDir,
        OM_BACKUP_SOURCE_SERVICE: 'mercato',
        OM_BACKUP_OUTPUT_DIR: '/stale/top-level',
        OM_BACKUP_DESTINATIONS: 'local-disk,offsite-ssh,s3-archive',
        OM_BACKUP_DEFAULT_DESTINATION: 'offsite-ssh',
        OM_BACKUP_DEST_LOCAL_DISK_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_LOCAL_DISK_LABEL: 'Local NVMe',
        OM_BACKUP_DEST_LOCAL_DISK_RETENTION_DAYS: '7',
        OM_BACKUP_DEST_LOCAL_DISK_FRESHNESS_HOURS: '14',
        OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: localDir,
        OM_BACKUP_DEST_OFFSITE_SSH_PROVIDER: 'open-mercato/ssh',
        OM_BACKUP_DEST_OFFSITE_SSH_LABEL: 'EU Offsite SSH',
        OM_BACKUP_DEST_OFFSITE_SSH_RETENTION_DAYS: '35',
        OM_BACKUP_DEST_OFFSITE_SSH_FRESHNESS_HOURS: '26',
        OM_BACKUP_DEST_OFFSITE_SSH_SSH_HOST: 'backup-eu.internal',
        OM_BACKUP_DEST_OFFSITE_SSH_SSH_REMOTE_DIR: '/srv/backups',
        OM_BACKUP_DEST_OFFSITE_SSH_SSH_KNOWN_HOSTS_FILE: '/etc/om/known_hosts',
        OM_BACKUP_DEST_S3_ARCHIVE_PROVIDER: 'open-mercato/s3',
        OM_BACKUP_DEST_S3_ARCHIVE_LABEL: 'S3 DR',
        OM_BACKUP_DEST_S3_ARCHIVE_RETENTION_DAYS: '90',
        OM_BACKUP_DEST_S3_ARCHIVE_FRESHNESS_HOURS: '170',
        OM_BACKUP_DEST_S3_ARCHIVE_S3_BUCKET: 'om-prod-dr',
        OM_BACKUP_DEST_S3_ARCHIVE_S3_REGION: 'eu-central-1',
        OM_BACKUP_DEST_S3_ARCHIVE_S3_ACCESS_KEY_ID: 'AKIA',
        OM_BACKUP_DEST_S3_ARCHIVE_S3_SECRET_ACCESS_KEY: 'SECRET',
      },
      { registrations },
    )

    expect(config.configured).toBe(true)
    expect(config.multiDestination).toBe(true)
    expect(config.defaultDestinationId).toBe('offsite-ssh')
    expect(config.destinations).toHaveLength(3)
    expect(config.providerWarnings?.some((w) => w.includes('OM_BACKUP_OUTPUT_DIR'))).toBe(true)

    const local = findDestinationById(config, 'local-disk')!
    const ssh = findDestinationById(config, 'offsite-ssh')!
    const s3 = findDestinationById(config, 's3-archive')!

    expect(local).toMatchObject({
      configured: true,
      label: 'Local NVMe',
      retentionDays: 7,
      freshnessHours: 14,
      mode: 'local',
      isDefault: false,
    })
    expect(ssh).toMatchObject({
      configured: true,
      label: 'EU Offsite SSH',
      retentionDays: 35,
      freshnessHours: 26,
      mode: 'remote',
      isDefault: true,
    })
    expect(s3).toMatchObject({
      configured: true,
      label: 'S3 DR',
      retentionDays: 90,
      freshnessHours: 170,
      mode: 'remote',
      isDefault: false,
    })
    expect(new Set([local.fingerprint, ssh.fingerprint, s3.fingerprint]).size).toBe(3)
    expect(findDestinationByFingerprint(config, s3.fingerprint)?.id).toBe('s3-archive')
    expect(resolveRunDestination(config, { storageTargetFingerprint: local.fingerprint })?.id).toBe('local-disk')
    expect(resolveRunDestination(config, { storageTargetFingerprint: 'unknown-fp' })).toBeNull()

    await closeBackupConfigDrivers(config)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('isolates two destinations of the same provider kind and remaps missing hints to OM_BACKUP_DEST_<KEY>_*', async () => {
    const mockSshDriver = defineBackupStorageDriver({
      contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
      id: 'open-mercato/ssh',
      kind: 'ssh',
      mode: 'remote',
      edition: 'enterprise',
      settingsSchema: z.object({
        host: z.string().min(1),
        remoteDir: z.string().min(1),
        knownHostsFile: z.string().min(1, 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE is required'),
      }),
      create(settings) {
        return {
          descriptor: {
            providerId: 'open-mercato/ssh',
            kind: 'ssh',
            mode: 'remote',
            label: `SSH · ${settings.host}`,
            fingerprint: `fp-${settings.host}`.padEnd(64, 'a').slice(0, 64),
            timeoutMs: 30_000,
            capabilities: {
              multipartUpload: false,
              chunkVerification: true,
              orphanedUploadCleanup: true,
              atomicManifestPublish: true,
            },
          },
          storagePrefixForBackup: (id) => `${settings.remoteDir}/${id}`,
          probe: async () => ({ ok: true }),
          uploadFile: async () => undefined,
          listUploadedPaths: async () => new Set(),
          downloadFile: async () => null,
          downloadArtifact: async (_p, d) => d,
          deleteArtifact: async () => undefined,
        }
      },
    })

    const registrations = [
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-backup-storage-ssh',
          openMercato: {
            backupStorageDriver: {
              contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
              id: 'open-mercato/ssh',
              kind: 'ssh',
              mode: 'remote',
              edition: 'enterprise',
              requiredEnv: [
                { envVar: 'OM_BACKUP_SSH_HOST', defaultHint: 'SSH host' },
                { envVar: 'OM_BACKUP_SSH_REMOTE_DIR', defaultHint: 'Remote dir' },
                { envVar: 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE', defaultHint: 'OM_BACKUP_SSH_KNOWN_HOSTS_FILE path' },
              ],
            },
          },
        },
        load: async () => mockSshDriver,
        settings: (env = process.env) => ({
          host: env.OM_BACKUP_SSH_HOST?.trim() ?? '',
          remoteDir: env.OM_BACKUP_SSH_REMOTE_DIR?.trim() ?? '',
          knownHostsFile: env.OM_BACKUP_SSH_KNOWN_HOSTS_FILE?.trim() ?? '',
        }),
      }),
    ]

    const config = await resolveBackupConfig(
      {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
        OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
        OM_BACKUP_WORKSPACE: workspaceDir,
        OM_BACKUP_SOURCE_SERVICE: 'mercato',
        // Top-level SSH var must NEVER bleed into ssh-us
        OM_BACKUP_SSH_KNOWN_HOSTS_FILE: '/etc/top-level/known_hosts',
        OM_BACKUP_DESTINATIONS: 'ssh-eu,ssh-us',
        OM_BACKUP_DEST_SSH_EU_PROVIDER: 'open-mercato/ssh',
        OM_BACKUP_DEST_SSH_EU_SSH_HOST: 'eu.example.internal',
        OM_BACKUP_DEST_SSH_EU_SSH_REMOTE_DIR: '/srv/eu',
        OM_BACKUP_DEST_SSH_EU_SSH_KNOWN_HOSTS_FILE: '/etc/eu/known_hosts',
        OM_BACKUP_DEST_SSH_US_PROVIDER: 'open-mercato/ssh',
        OM_BACKUP_DEST_SSH_US_SSH_HOST: 'us.example.internal',
        OM_BACKUP_DEST_SSH_US_SSH_REMOTE_DIR: '/srv/us',
      },
      { registrations },
    )

    expect(config.configured).toBe(true)
    const eu = findDestinationById(config, 'ssh-eu')!
    const us = findDestinationById(config, 'ssh-us')!
    expect(eu.configured).toBe(true)
    expect(us.configured).toBe(false)
    expect(us.missing).toContain('OM_BACKUP_DEST_SSH_US_SSH_KNOWN_HOSTS_FILE')
    expect(us.missingHints.some((h) => h.envVar === 'OM_BACKUP_DEST_SSH_US_SSH_KNOWN_HOSTS_FILE')).toBe(true)
  })

  it('rejects duplicate normalized keys, prefix-shadowing pairs, duplicate fingerprints, and requires explicit workspace when remote is declared', async () => {
    const dirA = join(tempDir, 'dir-a')
    await mkdir(dirA, { mode: 0o700 })

    const dupKeyCfg = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_DESTINATIONS: 'local-disk,local_disk',
      OM_BACKUP_DEST_LOCAL_DISK_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: dirA,
    })
    expect(dupKeyCfg.destinations[0].configured).toBe(true)
    expect(dupKeyCfg.destinations[1].configured).toBe(false)
    expect(dupKeyCfg.destinations[1].errorCode).toBe('duplicate_destination_key')

    // Repeating an exact identical destination ID collapses to a single invalid entry (never duplicate IDs or two defaults)
    const exactDupCfg = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_DESTINATIONS: 'local-disk,local-disk',
      OM_BACKUP_DEST_LOCAL_DISK_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: dirA,
    })
    expect(exactDupCfg.destinations).toHaveLength(1)
    expect(exactDupCfg.destinations[0].id).toBe('local-disk')
    expect(exactDupCfg.destinations[0].errorCode).toBe('duplicate_destination_key')
    expect(exactDupCfg.destinations[0].configured).toBe(false)
    expect(exactDupCfg.destinations.filter((d) => d.isDefault)).toHaveLength(1)

    const prefixCfg = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_DESTINATIONS: 'ssh,ssh-eu',
      OM_BACKUP_DEST_SSH_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_SSH_OUTPUT_DIR: dirA,
      OM_BACKUP_DEST_SSH_EU_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_SSH_EU_OUTPUT_DIR: join(tempDir, 'dir-b'),
    })
    expect(prefixCfg.destinations[0].errorCode).toBe('ambiguous_destination_prefix')
    expect(prefixCfg.destinations[1].errorCode).toBe('ambiguous_destination_prefix')
    expect(prefixCfg.configured).toBe(false)

    const dupFpCfg = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_DESTINATIONS: 'primary-dir,alias-dir',
      OM_BACKUP_DEST_PRIMARY_DIR_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_PRIMARY_DIR_OUTPUT_DIR: dirA,
      OM_BACKUP_DEST_ALIAS_DIR_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_ALIAS_DIR_OUTPUT_DIR: dirA,
    })
    expect(dupFpCfg.destinations[0].configured).toBe(true)
    expect(dupFpCfg.destinations[1].configured).toBe(false)
    expect(dupFpCfg.destinations[1].errorCode).toBe('duplicate_target_fingerprint')

    // Mixed local + remote without explicit OM_BACKUP_WORKSPACE must NOT derive from local outputDir
    const mixedNoWorkspace = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
      OM_BACKUP_DESTINATIONS: 'local-disk,s3-offsite',
      OM_BACKUP_DEST_LOCAL_DISK_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: dirA,
      OM_BACKUP_DEST_S3_OFFSITE_PROVIDER: 'open-mercato/s3',
      OM_BACKUP_DEST_S3_OFFSITE_S3_BUCKET: 'offsite-bkt',
      OM_BACKUP_DEST_S3_OFFSITE_S3_ACCESS_KEY_ID: 'k',
      OM_BACKUP_DEST_S3_OFFSITE_S3_SECRET_ACCESS_KEY: 's',
    })
    expect(mixedNoWorkspace.workspaceDir).toBeNull()
    expect(mixedNoWorkspace.missing).toContain('OM_BACKUP_WORKSPACE')
    expect(mixedNoWorkspace.configured).toBe(false)

    // Reserved suffix never projected
    const { env: scopedEnv, warnings } = buildScopedDestinationEnv(
      {
        OM_BACKUP_RECIPIENTS_FILE: '/real/recipients',
        OM_BACKUP_DEST_LOCAL_DISK_RECIPIENTS_FILE: '/evil/recipients',
        OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: dirA,
      },
      'LOCAL_DISK',
      ['LOCAL_DISK'],
    )
    expect(scopedEnv.OM_BACKUP_RECIPIENTS_FILE).toBe('/real/recipients')
    expect(scopedEnv.OM_BACKUP_OUTPUT_DIR).toBe(dirA)
    expect(warnings).toHaveLength(1)
  })

  it('computes aggregate multi-destination freshness with fail-closed unavailable precedence', () => {
    expect(
      computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds: ['local-disk', 'offsite-ssh'],
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'ok', hasCompleted: true }],
          ['offsite-ssh', { configured: false, freshnessState: 'never', hasCompleted: false }],
        ]),
      }),
    ).toBe('stale')

    expect(
      computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds: ['local-disk', 'removed-dest'],
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'ok', hasCompleted: true }],
        ]),
      }),
    ).toBe('stale')

    expect(
      computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds: ['local-disk', 'offsite-ssh'],
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'never', hasCompleted: false }],
          ['offsite-ssh', { configured: true, freshnessState: 'never', hasCompleted: false }],
        ]),
      }),
    ).toBe('never')

    expect(
      computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds: ['local-disk', 'offsite-ssh'],
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'ok', hasCompleted: true }],
          ['offsite-ssh', { configured: true, freshnessState: 'never', hasCompleted: false }],
        ]),
      }),
    ).toBe('stale')

    expect(
      computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds: ['local-disk', 'offsite-ssh'],
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'ok', hasCompleted: true }],
          ['offsite-ssh', { configured: true, freshnessState: 'ok', hasCompleted: true }],
        ]),
      }),
    ).toBe('ok')
  })
})
