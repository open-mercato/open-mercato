import { createHash } from 'node:crypto'
import type { BackupTargetConfig } from './config'

export function backupTargetFingerprint(target: BackupTargetConfig): string {
  const identity = target.kind === 'directory'
    ? [target.kind, target.outputDir]
    : [target.kind, target.bucket, target.region, target.endpoint, target.prefix, target.forcePathStyle]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}
