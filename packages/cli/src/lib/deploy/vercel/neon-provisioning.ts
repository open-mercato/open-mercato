import { randomUUID } from 'node:crypto'
import { link, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ProjectLink } from './live'
import { readNeonUrl } from './release'

export async function pullProvisionedNeon(
  target: 'Preview' | 'Production',
  pull: (signal: AbortSignal) => Promise<NodeJS.ProcessEnv>,
  wait: (ms: number) => Promise<void> = sleep,
) {
  const signal = AbortSignal.timeout(90_000)
  const delays = [1000, 2000, 4000, 8000, 15000, 30000]
  for (let attempt = 0; ; attempt++) {
    const env = await pull(signal)
    const pooled = env.DATABASE_URL
    const direct = env.DATABASE_URL_UNPOOLED ?? env.POSTGRES_URL_NON_POOLING
    if (pooled !== undefined) readNeonUrl(pooled)
    if (direct !== undefined) readNeonUrl(direct)
    if (pooled && direct) return env
    if (attempt === delays.length || signal.aborted) {
      throw new Error(`Vercel has not published both ${target} Neon connection bindings. Retry this deployment after the integration finishes connecting.`)
    }
    if (attempt === 0) console.log(`Waiting for Vercel to publish the new Neon ${target} bindings…`)
    await wait(delays[attempt])
  }
}

export function pullProvisionedPreview(pull: (signal: AbortSignal) => Promise<NodeJS.ProcessEnv>, wait?: (ms: number) => Promise<void>) {
  return pullProvisionedNeon('Preview', pull, wait)
}

export function neonProvisioning(cwd: string, project: ProjectLink, target: 'preview' | 'production' = 'preview') {
  const name = `mercato-${target}-${project.projectId.toLowerCase().replace(/^prj_/, '')}`
  const path = join(cwd, '.vercel', `mercato-neon-${target === 'production' ? 'production-' : ''}${project.projectId}.json`)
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
