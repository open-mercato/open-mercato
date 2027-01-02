import { randomUUID } from 'node:crypto'
import { link as linkFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ProjectLink } from './live'
import { readActiveProduction } from './production-route'

type Run = Parameters<typeof readActiveProduction>[1]
const production = z.object({
  id: z.string().regex(/^dpl_[\w-]+$/), target: z.literal('production'), readyState: z.literal('READY'), url: z.string(),
})
const receipt = z.union([z.object({ deployment: production }).transform(result => result.deployment), production])
const history = z.object({ deployments: z.array(z.object({ uid: production.shape.id })) })
const candidate = production.extend({
  ownerId: z.string(), projectId: z.string(), readySubstate: z.enum(['PROMOTED', 'STAGED']),
  meta: z.object({ omFirstProduction: z.string().uuid() }),
})
const project = z.object({
  id: z.string(), accountId: z.string(), targets: z.object({ production: z.object({ id: z.string(), readySubstate: z.string().nullish() }).nullish() }),
})

async function readAttempt(path: string) {
  try {
    return z.string().uuid().parse((await readFile(path, 'utf8')).trim())
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Cannot read the local first-deployment checkpoint. Check the linked project before retrying.')
  }
}

async function startAttempt(path: string) {
  const attempt = randomUUID()
  const temp = path + '.' + attempt
  try {
    await writeFile(temp, attempt, { flag: 'wx', mode: 0o600 })
    await linkFile(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
  return attempt
}

export async function ensureFirstProduction(
  scratch: string, appDir: string, link: ProjectLink, teamSlug: string, run: Run,
  approve?: (link: ProjectLink) => Promise<boolean>,
) {
  const { projectId, orgId } = link
  const checkpoint = join(appDir, '.vercel', `mercato-first-production-${projectId}`)
  const control = join(scratch, 'provider')
  const api = async (path: string) => JSON.parse(await run('vercel', ['api', path, '--scope', orgId], control, undefined, AbortSignal.timeout(30_000))) as unknown
  const list = async (limit: number) => history.parse(await api(`/v6/deployments?projectId=${projectId}&teamId=${orgId}&limit=${limit}`)).deployments
  const [existing] = await list(1)
  const pending = await readAttempt(checkpoint)
  if (existing && !pending) return
  if (!await approve?.(link)) {
    throw new Error(`Vercel requires the first deployment of ${teamSlug}/${link.projectName} to target Production. Approve an empty static 404 for this project or rerun with --bootstrap-empty-project.`)
  }
  const attempt = pending ?? await startAttempt(checkpoint)
  let id = existing?.uid
  let url: string | undefined
  if (!existing) {
    const cwd = await mkdtemp(join(scratch, 'placeholder-'))
    const output = join(cwd, '.vercel', 'output')
    await mkdir(join(output, 'static'), { recursive: true })
    await writeFile(join(output, 'config.json'), JSON.stringify({ version: 3, routes: [{ src: '/.*', dest: '/404.html', status: 404 }] }))
    await writeFile(join(output, 'static', '404.html'), '<!doctype html><title>Not found</title>\n')
    if ((await list(1)).length) {
      if (!pending) await rm(checkpoint)
      throw new Error('Another deployment appeared during first-deployment setup. Check the project and rerun.')
    }
    console.log(`Publishing the approved static 404 for ${teamSlug}/${link.projectName}…`)
    const result = await run('vercel', ['deploy', '--prebuilt', '--prod', '--skip-domain', '--scope', orgId, '--project', projectId, '--yes', '--json', '--meta', `omFirstProduction=${attempt}`],
      cwd, undefined, AbortSignal.timeout(5 * 60_000))
    const staged = receipt.parse(JSON.parse(result))
    id = staged.id
    url = staged.url
  }
  const details = candidate.parse(await api(`/v13/deployments/${id}?teamId=${orgId}`))
  if (details.id !== id || details.projectId !== projectId || details.ownerId !== orgId || details.meta.omFirstProduction !== attempt
    || (url && url !== `https://${details.url}`)) {
    throw new Error('Could not verify the static deployment belongs to the selected Vercel project.')
  }
  const deployments = await list(2)
  if (deployments.length !== 1 || deployments[0].uid !== details.id) throw new Error('Concurrent Vercel deployment detected. Check the selected project before retrying.')
  const target = project.parse(await api(`/v9/projects/${projectId}?teamId=${orgId}`))
  if (target.id !== projectId || target.accountId !== orgId || (target.targets.production && target.targets.production.id !== details.id)) {
    throw new Error('The active Production target changed during first-deployment setup. Check the project before retrying.')
  }
  if (details.readySubstate === 'STAGED' && target.targets.production?.readySubstate !== 'PROMOTED') {
    try {
      await run('vercel', ['promote', details.id, '--scope', orgId, '--yes', '--timeout', '3m'], control, undefined, AbortSignal.timeout(190_000))
    } catch {
      console.log('Checking whether Vercel completed the placeholder promotion…')
    }
  }
  const active = await readActiveProduction({ ...link, cwd: control }, run)
  if (active.id !== details.id || active.url !== `https://${details.url}`) throw new Error('Could not confirm the static 404 as the active Production deployment.')
  await rm(checkpoint, { force: true })
}
