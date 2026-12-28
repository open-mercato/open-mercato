import { randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { basename, dirname } from 'node:path'

function unsafePath(): never {
  throw new Error('[internal] Unsafe hybrid MCP key path. Use a private, user-owned directory (0700) and a regular key file (0600). Move unsafe entries aside and restart development to rotate the key.')
}

async function ensureSecureParentDirectory(filePath: string): Promise<void> {
  const directory = dirname(filePath)
  const uid = process.getuid?.()
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const parent = await fs.lstat(directory)
  if (!parent.isDirectory()) unsafePath()
  if (uid !== undefined) {
    if (parent.uid !== uid || (parent.mode & 0o022) !== 0) unsafePath()
    if ((parent.mode & 0o7777) !== 0o700) {
      if (basename(directory) !== 'mcp-shared' || basename(dirname(directory)) !== '.mercato') unsafePath()
      const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        const opened = await handle.stat()
        if (opened.dev !== parent.dev || opened.ino !== parent.ino) unsafePath()
        await handle.chmod(0o700)
      } finally {
        await handle.close()
      }
    }
  }
}

export async function readHybridMcpFile(filePath: string): Promise<string | null> {
  const uid = process.getuid?.()
  await ensureSecureParentDirectory(filePath)

  const entry = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!entry) return null
  if (!entry.isFile() || entry.nlink !== 1 || (uid !== undefined && entry.uid !== uid)) unsafePath()
  if (uid !== undefined && (entry.mode & 0o7777) !== 0o600) return null
  const file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await file.stat()
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.nlink !== 1 || opened.mode !== entry.mode || opened.uid !== entry.uid) unsafePath()
    return (await file.readFile('utf8')).trim() || null
  } finally {
    await file.close()
  }
}

export async function writeHybridMcpFile(filePath: string, secret: string): Promise<void> {
  await ensureSecureParentDirectory(filePath)
  const existing = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) unsafePath()
  const temporary = `${filePath}.${randomUUID()}.tmp`
  const file = await fs.open(temporary, 'wx', 0o600)
  try {
    try {
      if (process.getuid) await file.chmod(0o600)
      await file.writeFile(`${secret}\n`, 'utf8')
    } finally {
      await file.close()
    }
    await fs.rename(temporary, filePath)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}
