import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BackupRun } from '../data/entities'
import type { BackupTargetConfig, ResolvedBackupConfig } from './config'
import { getBackupTargetTimeoutMs } from './storageTarget'

const MINIMUM_DELETION_TIMEOUT_MS = 10 * 60 * 1000
const DELETION_TRANSACTION_GRACE_MS = 5000

export function findBackupRunForUpdate(tx: EntityManager, runId: string): Promise<BackupRun | null> {
  return tx.findOne(BackupRun, { id: runId }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
}

export function withBackupRunUpdateLock<T>(
  em: EntityManager,
  runId: string,
  work: (tx: EntityManager, run: BackupRun | null) => Promise<T>,
): Promise<T> {
  const update = async (tx: EntityManager) => work(tx, await findBackupRunForUpdate(tx, runId))
  const fork = em.fork()
  return typeof fork.transactional === 'function' ? fork.transactional(update) : update(fork)
}

export async function beginBoundedArchiveDeletion(
  tx: EntityManager,
  config: ResolvedBackupConfig,
  targetOverride?: BackupTargetConfig | null,
): Promise<AbortSignal> {
  const timeoutMs = Math.max(MINIMUM_DELETION_TIMEOUT_MS, getBackupTargetTimeoutMs(targetOverride ?? config.target))
  if (typeof tx.execute === 'function') {
    await tx.execute("select set_config('idle_in_transaction_session_timeout', ?, true)", [
      `${timeoutMs + DELETION_TRANSACTION_GRACE_MS}ms`,
    ])
  }
  return AbortSignal.timeout(timeoutMs)
}
