import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import packageMetadata from '../package.json' with { type: 'json' }
import type { DefaultQueueDriver } from '@open-mercato/queue-provider-kit/default-provider'
import { resolveLocalQueueBaseDir } from './base-dir'
import { probeLocalQueue } from './probe'
import { createLocalQueue } from './strategy'

const storageIdFile = '.queue-storage-id'

async function readOrCreateStorageId(baseDir: string): Promise<string> {
  const filename = path.join(baseDir, storageIdFile)
  let identity: string
  try {
    identity = await readFile(filename, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const candidate = randomUUID()
    const temporary = path.join(baseDir, `${storageIdFile}.${candidate}.tmp`)
    await writeFile(temporary, candidate, { flag: 'wx', mode: 0o600 })
    try {
      await link(temporary, filename)
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError
    } finally {
      await unlink(temporary)
    }
    identity = await readFile(filename, 'utf8')
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(identity)) {
    throw new Error('[internal] Invalid local queue storage identity')
  }
  return identity
}

export const queueDriver: DefaultQueueDriver<'local'> = {
  contractVersion: 1,
  edition: 'oss',
  strategy: 'local',
  packageVersion: packageMetadata.version,
  createQueue: createLocalQueue,
  probe: probeLocalQueue,
  async resourceIdentity(name, options) {
    const baseDir = path.resolve(resolveLocalQueueBaseDir(options?.baseDir))
    await mkdir(baseDir, { recursive: true })
    const canonical = await realpath(baseDir)
    const storageId = await readOrCreateStorageId(canonical)
    return createHash('sha256').update(JSON.stringify([storageId, path.join(canonical, name)])).digest('hex')
  },
}

export {
  createLocalQueue,
  discoverLocalQueueNames,
  DEFAULT_FAILED_JOB_RETENTION_HOURS,
  FAILED_JOB_SWEEP_INTERVAL_MS,
} from './strategy'
