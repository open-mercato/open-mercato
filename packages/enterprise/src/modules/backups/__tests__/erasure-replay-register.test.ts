/** @jest-environment node */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import {
  assertRegisterSeparateFromBackupArchive,
  pruneEntriesBeyondBackupHorizon,
  readEncryptedReplayRegister,
  selectReplayEntriesAfterBackup,
  writeEncryptedReplayRegister,
  type ExternalErasureReplayEntry,
  type ExternalErasureReplayRegister,
} from '../__integration__/helpers/erasureReplayRegister'

function makeEntry(overrides: Partial<ExternalErasureReplayEntry> = {}): ExternalErasureReplayEntry {
  return {
    entryId: `entry-${randomUUID().slice(0, 8)}`,
    finishedAt: '2026-12-14T12:00:00.000Z',
    tenantId: randomUUID(),
    organizationId: randomUUID(),
    actorUserId: randomUUID(),
    mode: 'hard_delete',
    hardDeletePolicy: 'strict',
    subjects: [{ kind: 'customers:person', id: randomUUID() }],
    verifiedIdentifiers: [{ kind: 'email', value: 'replay-fixture@example.test' }],
    sourceRunId: randomUUID(),
    sourceCertificateSha256: createHash('sha256').update(randomUUID()).digest('hex'),
    reasonCode: 'dsr_art17_request',
    ticketRef: 'DSR-REPLAY-1',
    ...overrides,
  }
}

describe('external erasure replay register', () => {
  let rootDir: string

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'om-erasure-replay-reg-'))
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  it('encrypts the off-database replay register with age keys, private 0600 mode, and hides raw identifiers on disk', async () => {
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    const archiveDir = join(rootDir, 'backup-archive')
    const registerPath = join(rootDir, 'external-register', 'erasure-register.age')
    await mkdir(archiveDir, { mode: 0o700, recursive: true })

    const sensitiveEmail = `secret.${randomUUID().slice(0, 8)}@example.test`
    const register: ExternalErasureReplayRegister = {
      schemaVersion: 1,
      entries: [makeEntry({ verifiedIdentifiers: [{ kind: 'email', value: sensitiveEmail }] })],
    }

    await writeEncryptedReplayRegister(registerPath, register, [recipient], { backupArchiveRoot: archiveDir })

    const stats = await lstat(registerPath)
    expect(stats.mode & 0o077).toBe(0)
    const rawOnDisk = await readFile(registerPath, 'utf8')
    expect(rawOnDisk).not.toContain(sensitiveEmail)
    expect(rawOnDisk).not.toContain(register.entries[0]!.sourceRunId)

    const loaded = await readEncryptedReplayRegister(registerPath, [identity])
    expect(loaded).toEqual(register)
  })

  it('refuses storing the replay register inside the backup archive directory', async () => {
    const archiveDir = join(rootDir, 'archive')
    await mkdir(archiveDir, { mode: 0o700, recursive: true })

    await expect(
      assertRegisterSeparateFromBackupArchive(join(archiveDir, 'erasure-register.age'), archiveDir),
    ).rejects.toThrow('EXTERNAL_REPLAY_REGISTER_MUST_BE_SEPARATE_FROM_BACKUP_ARCHIVE')
  })

  it('selects only erasures completed strictly after backup timestamp T in chronological order', () => {
    const before = makeEntry({ entryId: 'before', finishedAt: '2026-12-14T10:00:00.000Z' })
    const exact = makeEntry({ entryId: 'exact', finishedAt: '2026-12-14T11:00:00.000Z' })
    const afterLater = makeEntry({ entryId: 'after-2', finishedAt: '2026-12-14T13:00:00.000Z' })
    const afterEarlier = makeEntry({ entryId: 'after-1', finishedAt: '2026-12-14T11:00:01.000Z' })

    const selected = selectReplayEntriesAfterBackup(
      { schemaVersion: 1, entries: [afterLater, before, exact, afterEarlier] },
      new Date('2026-12-14T11:00:00.000Z'),
    )

    expect(selected.map((entry) => entry.entryId)).toEqual(['after-1', 'after-2'])
  })

  it('prunes replay entries beyond the configured backup retention horizon', () => {
    const now = new Date('2026-12-14T12:00:00.000Z')
    const expired = makeEntry({ entryId: 'expired', finishedAt: '2026-11-01T00:00:00.000Z' })
    const active = makeEntry({ entryId: 'active', finishedAt: '2026-12-10T00:00:00.000Z' })

    const result = pruneEntriesBeyondBackupHorizon(
      { schemaVersion: 1, entries: [expired, active] },
      35,
      now,
    )

    expect(result.prunedCount).toBe(1)
    expect(result.kept.map((entry) => entry.entryId)).toEqual(['active'])
  })
})
