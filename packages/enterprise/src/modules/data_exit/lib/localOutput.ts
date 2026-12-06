import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'

async function checkDirectoryPath(resolved: string, allowMissingLeaf = false): Promise<boolean> {
  const { root } = path.parse(resolved)
  let current = root
  for (const component of path.relative(root, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, component)
    const entry = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' && current === resolved && allowMissingLeaf) return null
      throw error
    })
    if (!entry) {
      await verifyDirectoryLocation(path.dirname(resolved))
      return false
    }
    if (entry.isSymbolicLink()) throw new Error('[internal] Output directory path must not contain a symbolic link')
    if (!entry.isDirectory()) throw new Error('[internal] Output path exists and is not a directory')
  }
  await verifyDirectoryLocation(resolved)
  return true
}

async function verifyDirectoryLocation(directory: string): Promise<void> {
  const canonical = await fs.realpath(directory)
  if (path.relative(directory, canonical) !== '') {
    throw new Error('[internal] Output directory path resolves outside its requested location')
  }
}

export async function prepareFreshOutputDir(target: string): Promise<string> {
  const resolved = path.resolve(target)
  if (await checkDirectoryPath(resolved, true)) {
    const entries = await fs.readdir(resolved)
    if (entries.length > 0) throw new Error('[internal] Output directory must be empty')
    await fs.chmod(resolved, 0o700)
    return resolved
  }
  await fs.mkdir(resolved, { recursive: false, mode: 0o700 })
  return resolved
}

export async function moveIntoOutputDir(source: string, outputDir: string, fileName: string): Promise<string> {
  if (!fileName || fileName === '.' || fileName === '..' || /[/:\\]/.test(fileName)) {
    throw new Error('[internal] Archive filename must be a basename inside the output directory')
  }
  const resolved = path.resolve(outputDir)
  await checkDirectoryPath(resolved)
  const destination = path.join(resolved, fileName)
  await fs.copyFile(source, destination, fsConstants.COPYFILE_EXCL)
  await fs.chmod(destination, 0o600)
  await fs.rm(source, { force: true })
  return destination
}
