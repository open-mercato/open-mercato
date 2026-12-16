import { randomUUID } from 'node:crypto'
import { link, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectLink } from './live'

export function neonProvisioning(cwd: string, project: ProjectLink) {
  const name = `mercato-preview-${project.projectId.toLowerCase().replace(/^prj_/, '')}`
  const path = join(cwd, '.vercel', `mercato-neon-${project.projectId}.json`)
  const contents = JSON.stringify({ team: project.orgId, project: project.projectId, resource: name }) + '\n'

  async function pending() {
    try {
      if (await readFile(path, 'utf8') !== contents) throw new Error()
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new Error('Cannot verify the local Neon provisioning checkpoint. Check the linked project before retrying.')
    }
  }

  async function begin() {
    const temp = path + '.' + randomUUID()
    try {
      await writeFile(temp, contents, { flag: 'wx', mode: 0o600 })
      await link(temp, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another release started Neon provisioning. Retry after it completes.')
      throw error
    } finally { await rm(temp, { force: true }) }
  }

  return { name, pending, begin, clear: () => rm(path, { force: true }) }
}
