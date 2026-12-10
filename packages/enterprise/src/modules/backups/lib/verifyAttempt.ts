import { randomUUID } from 'node:crypto'
import type { BackupRun } from '../data/entities'

export function reserveBackupVerification(run: BackupRun, now: Date): string {
  const attemptId = randomUUID()
  run.verifyStatus = 'running'
  run.verifyAttemptId = attemptId
  run.verifyStartedAt = null
  run.verifyHeartbeatAt = now
  run.updatedAt = now
  return attemptId
}

export function hasLiveBackupVerification(run: BackupRun, staleMs: number, now: Date): boolean {
  const heartbeat = run.verifyHeartbeatAt ?? run.updatedAt
  return run.verifyStatus === 'running' && now.getTime() - heartbeat.getTime() <= staleMs
}
