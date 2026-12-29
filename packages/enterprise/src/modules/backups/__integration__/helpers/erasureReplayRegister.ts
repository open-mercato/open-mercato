import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { atomicStream, privateDirectory, privateFile, readBoundedFile } from '@open-mercato/enterprise/modules/backups/lib/engine/artifacts'
import { decryptBytes, encryptBytes } from '@open-mercato/enterprise/modules/backups/lib/engine/crypto'
import { bytes } from '@open-mercato/enterprise/modules/backups/lib/engine/streams'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_RE = /^[0-9a-f]{64}$/

export const replaySubjectSchema = z.object({
  kind: z.string().min(1).max(128),
  id: z.string().regex(UUID_RE),
})

export const replayIdentifierSchema = z.object({
  kind: z.string().min(1).max(64),
  value: z.string().min(1).max(512),
})

export const externalErasureReplayEntrySchema = z.object({
  entryId: z.string().min(1).max(128),
  finishedAt: z.string().datetime({ offset: true }),
  tenantId: z.string().regex(UUID_RE),
  organizationId: z.string().regex(UUID_RE).nullable(),
  actorUserId: z.string().regex(UUID_RE),
  mode: z.enum(['anonymize', 'hard_delete']),
  hardDeletePolicy: z.enum(['strict', 'fallback_anonymize']).default('strict'),
  subjects: z.array(replaySubjectSchema).min(1).max(20),
  verifiedIdentifiers: z.array(replayIdentifierSchema).max(10).default([]),
  sourceRunId: z.string().regex(UUID_RE),
  sourceCertificateSha256: z.string().regex(SHA256_RE),
  reasonCode: z
    .enum(['dsr_art17_request', 'retention_review', 'account_closure', 'duplicate_cleanup', 'other'])
    .default('dsr_art17_request'),
  ticketRef: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .nullable()
    .optional(),
})

export const externalErasureReplayRegisterSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.array(externalErasureReplayEntrySchema),
})

export type ExternalErasureReplayEntry = z.infer<typeof externalErasureReplayEntrySchema>
export type ExternalErasureReplayRegister = z.infer<typeof externalErasureReplayRegisterSchema>

const MAX_REGISTER_BYTES = 16 * 1024 * 1024

async function canonicalPath(targetPath: string): Promise<string> {
  const absolute = resolve(targetPath)
  const existing = await lstat(absolute).catch(() => null)
  if (existing) {
    return realpath(absolute)
  }
  const parent = dirname(absolute)
  const parentReal = await realpath(parent).catch(() => parent)
  return resolve(parentReal, relative(parent, absolute))
}

function pathsOverlap(first: string, second: string): boolean {
  if (first === second) return true
  const firstToSecond = relative(first, second)
  if (firstToSecond && !firstToSecond.startsWith('..') && !isAbsolute(firstToSecond)) return true
  const secondToFirst = relative(second, first)
  if (secondToFirst && !secondToFirst.startsWith('..') && !isAbsolute(secondToFirst)) return true
  return first.startsWith(`${second}${sep}`) || second.startsWith(`${first}${sep}`)
}

/**
 * Ensures the off-database erasure replay register is physically separate from
 * the backup archive root so restoring or pruning archives cannot roll back or
 * co-locate replay input with backup media.
 */
export async function assertRegisterSeparateFromBackupArchive(
  registerPath: string,
  backupArchiveRoot: string,
): Promise<void> {
  if (!isAbsolute(registerPath) || !isAbsolute(backupArchiveRoot)) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_ABSOLUTE_PATH_REQUIRED')
  }
  const [resolvedRegister, resolvedArchive] = await Promise.all([
    canonicalPath(registerPath),
    canonicalPath(backupArchiveRoot),
  ])
  if (pathsOverlap(resolvedRegister, resolvedArchive)) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_MUST_BE_SEPARATE_FROM_BACKUP_ARCHIVE')
  }
}

export async function writeEncryptedReplayRegister(
  registerPath: string,
  register: ExternalErasureReplayRegister,
  recipients: readonly string[],
  options: { backupArchiveRoot?: string } = {},
): Promise<void> {
  if (!isAbsolute(registerPath)) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_ABSOLUTE_PATH_REQUIRED')
  }
  if (recipients.length === 0) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_RECIPIENTS_REQUIRED')
  }
  if (options.backupArchiveRoot) {
    await assertRegisterSeparateFromBackupArchive(registerPath, options.backupArchiveRoot)
  }
  const validated = externalErasureReplayRegisterSchema.parse(register)
  await privateDirectory(dirname(registerPath), true)
  const plaintext = Buffer.from(JSON.stringify(validated), 'utf8')
  const ciphertext = await encryptBytes(plaintext, [...recipients])
  await atomicStream(registerPath, bytes(ciphertext))
}

export async function readEncryptedReplayRegister(
  registerPath: string,
  identities: readonly string[],
): Promise<ExternalErasureReplayRegister> {
  if (!isAbsolute(registerPath)) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_ABSOLUTE_PATH_REQUIRED')
  }
  if (identities.length === 0) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_IDENTITIES_REQUIRED')
  }
  await privateFile(registerPath)
  const ciphertext = await readBoundedFile(registerPath, MAX_REGISTER_BYTES)
  const plaintext = await decryptBytes(ciphertext, [...identities], MAX_REGISTER_BYTES)
  return externalErasureReplayRegisterSchema.parse(JSON.parse(plaintext.toString('utf8')))
}

/**
 * Selects every erasure completed strictly after the restored backup timestamp `T`,
 * ordered chronologically so replays execute in the original completion order.
 */
export function selectReplayEntriesAfterBackup(
  register: ExternalErasureReplayRegister,
  backupTimestamp: Date | string,
): ExternalErasureReplayEntry[] {
  const cutoffMs = (backupTimestamp instanceof Date ? backupTimestamp : new Date(backupTimestamp)).getTime()
  if (!Number.isFinite(cutoffMs)) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_INVALID_BACKUP_TIMESTAMP')
  }
  return register.entries
    .filter((entry) => Date.parse(entry.finishedAt) > cutoffMs)
    .sort((left, right) => {
      const timeDiff = Date.parse(left.finishedAt) - Date.parse(right.finishedAt)
      if (timeDiff !== 0) return timeDiff
      return left.sourceRunId.localeCompare(right.sourceRunId)
    })
}

/**
 * Drops replay entries older than the deployment's maximum backup retention window
 * so the off-database erasure register does not retain replay identifiers beyond
 * the oldest restorable backup.
 */
export function pruneEntriesBeyondBackupHorizon(
  register: ExternalErasureReplayRegister,
  maxBackupRetentionDays: number,
  now: Date = new Date(),
): { kept: ExternalErasureReplayEntry[]; prunedCount: number } {
  if (!Number.isFinite(maxBackupRetentionDays) || maxBackupRetentionDays < 1) {
    throw new Error('EXTERNAL_REPLAY_REGISTER_INVALID_RETENTION_DAYS')
  }
  const horizonMs = now.getTime() - maxBackupRetentionDays * 24 * 60 * 60 * 1000
  const kept: ExternalErasureReplayEntry[] = []
  let prunedCount = 0
  for (const entry of register.entries) {
    if (Date.parse(entry.finishedAt) >= horizonMs) {
      kept.push(entry)
    } else {
      prunedCount += 1
    }
  }
  return { kept, prunedCount }
}
