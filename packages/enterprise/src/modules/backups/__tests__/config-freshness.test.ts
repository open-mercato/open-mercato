import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { computeFreshnessState, resolveBackupConfig } from '../lib/config'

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
})
