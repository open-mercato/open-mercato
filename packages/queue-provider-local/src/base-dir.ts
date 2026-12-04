import path from 'node:path'

const DEFAULT_LOCAL_QUEUE_BASE_DIR = '.mercato/queue'

export function resolveLocalQueueBaseDir(baseDir?: string): string {
  const nodeProcess = (globalThis as typeof globalThis & { process?: NodeJS.Process }).process
  return baseDir ?? path.resolve(nodeProcess?.env?.QUEUE_BASE_DIR || DEFAULT_LOCAL_QUEUE_BASE_DIR)
}
