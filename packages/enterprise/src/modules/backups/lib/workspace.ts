import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicStream, contained, privateDirectory, privateFile } from './engine/artifacts'
import { acquireBackupLock } from './engine/lock'
import { bytes } from './engine/streams'

const WORKSPACE_MARKER = '.backups-workspace-id'
const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function readWorkspaceMarker(marker: string): Promise<string | null> {
  try {
    await privateFile(marker)
    const id = await readFile(marker, 'utf8')
    return WORKSPACE_ID.test(id) ? id : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function resolveBackupWorkspaceId(directory: string, create: boolean): Promise<string | null> {
  try {
    await privateDirectory(directory, create)
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const marker = join(directory, WORKSPACE_MARKER)
  const existing = await readWorkspaceMarker(marker)
  if (existing || !create) return existing
  const created = randomUUID()
  try {
    await atomicStream(marker, bytes(Buffer.from(created)))
    return created
  } catch (error) {
    const competingId = await readWorkspaceMarker(marker)
    if (competingId) return competingId
    throw error
  }
}

export async function acquireSealedBackupLock(workspace: string, backupId: string): Promise<() => Promise<void>> {
  return acquireBackupLock(await contained(workspace, `${backupId}.sealed.lock`), randomUUID())
}
