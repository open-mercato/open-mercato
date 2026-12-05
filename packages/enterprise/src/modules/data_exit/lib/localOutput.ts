import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'

export async function prepareFreshOutputDir(target: string): Promise<string> {
  const resolved = path.resolve(target)
  const existing = await fs.lstat(resolved).catch(() => null)
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error('[internal] Output directory must not be a symbolic link')
    if (!existing.isDirectory()) throw new Error('[internal] Output path exists and is not a directory')
    const entries = await fs.readdir(resolved)
    if (entries.length > 0) throw new Error('[internal] Output directory must be empty')
    await fs.chmod(resolved, 0o700)
    return resolved
  }
  await fs.mkdir(resolved, { recursive: false, mode: 0o700 })
  return resolved
}

export async function moveIntoOutputDir(source: string, outputDir: string, fileName: string): Promise<string> {
  const destination = path.join(outputDir, fileName)
  await fs.copyFile(source, destination, fsConstants.COPYFILE_EXCL)
  await fs.chmod(destination, 0o600)
  await fs.rm(source, { force: true })
  return destination
}
