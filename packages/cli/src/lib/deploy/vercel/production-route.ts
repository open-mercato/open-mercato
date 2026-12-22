import { z } from 'zod'

type Project = { cwd: string; orgId: string; projectId: string }
type ProductionDeployment = { id: string; url: string }
type Run = (command: string, args: string[], cwd: string, input?: string, signal?: AbortSignal) => Promise<string>

const productionTarget = z.object({
  id: z.string().regex(/^dpl_[\w-]+$/),
  url: z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app$/),
  target: z.literal('production'),
  readyState: z.literal('READY'),
})
const activeProject = z.object({
  id: z.string(), accountId: z.string(),
  targets: z.object({ production: productionTarget.extend({ teamId: z.string(), readySubstate: z.literal('PROMOTED') }) }),
})
const stagedDeployment = productionTarget.extend({
  ownerId: z.string(), projectId: z.string(), readySubstate: z.literal('STAGED'),
})

function checkLink(project: Project) {
  if (!/^team_[\w-]+$/.test(project.orgId) || !/^prj_[\w-]+$/.test(project.projectId)) {
    throw new Error('Production promotion requires a linked Vercel team and project.')
  }
}

async function readApi(project: Project, path: string, run: Run, filters: Record<string, string> = {}): Promise<unknown> {
  const query = new URLSearchParams({ teamId: project.orgId, ...filters })
  const response = await run('vercel', ['api', `${path}?${query}`, '--scope', project.orgId], project.cwd, undefined, AbortSignal.timeout(30_000))
  try {
    return JSON.parse(response)
  } catch {
    throw new Error('Vercel returned malformed Production deployment metadata.')
  }
}

export async function readActiveProduction(project: Project, run: Run): Promise<ProductionDeployment> {
  checkLink(project)
  const response = await readApi(project, `/v9/projects/${project.projectId}`, run)
  const result = activeProject.safeParse(response)
  if (!result.success || result.data.id !== project.projectId || result.data.accountId !== project.orgId
    || result.data.targets.production.teamId !== project.orgId) {
    throw new Error('Cannot identify the currently promoted Production deployment of the linked Vercel project.')
  }
  const { id, url } = result.data.targets.production
  return { id, url: `https://${url}` }
}

const projectDomains = z.object({
  domains: z.array(z.object({
    name: z.string(), projectId: z.string(), verified: z.boolean(),
    redirect: z.string().nullish(), gitBranch: z.string().nullish(), customEnvironmentId: z.string().nullish(),
  })),
})
const assignedAliases = z.object({ aliases: z.array(z.object({ alias: z.string(), redirect: z.string().nullish() })) })
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

async function findProductionUrl(project: Project, deployment: ProductionDeployment, run: Run): Promise<string | undefined> {
  try {
    const [domains, assigned] = await Promise.all([
      readApi(project, `/v9/projects/${project.projectId}/domains`, run, { target: 'production', verified: 'true', redirects: 'false' }),
      readApi(project, `/v2/deployments/${deployment.id}/aliases`, run),
    ])
    const aliases = new Set(assignedAliases.parse(assigned).aliases.filter(alias => !alias.redirect).map(alias => alias.alias))
    const names = projectDomains.parse(domains).domains.filter(domain => domain.projectId === project.projectId
      && domain.verified && !domain.redirect && !domain.gitBranch && !domain.customEnvironmentId
      && domain.name.length <= 253 && hostname.test(domain.name) && aliases.has(domain.name)).map(domain => domain.name)
    const domain = names.find(name => !name.endsWith('.vercel.app')) ?? names[0]
    return domain ? `https://${domain}` : undefined
  } catch {
    return undefined
  }
}

export async function promoteStagedProduction(project: Project, previous: ProductionDeployment, staged: ProductionDeployment, run: Run): Promise<string | undefined> {
  checkLink(project)
  if (staged.id === previous.id || !/^dpl_[\w-]+$/.test(staged.id)) throw new Error('Expected a separate staged Production deployment.')
  const response = await readApi(project, `/v13/deployments/${staged.id}`, run)
  const candidate = stagedDeployment.safeParse(response)
  if (!candidate.success || candidate.data.ownerId !== project.orgId || candidate.data.projectId !== project.projectId
    || candidate.data.id !== staged.id || `https://${candidate.data.url}` !== staged.url) {
    throw new Error('The deployment is not the expected ready, staged Production build of the linked project.')
  }
  const active = await readActiveProduction(project, run)
  if (active.id !== previous.id || active.url !== previous.url) throw new Error('Production changed while preparing this release. Review its current deployment before retrying.')

  const rollback = `vercel rollback ${active.id} --scope ${project.orgId}`
  console.log(`Previous Production deployment: ${active.id} (${active.url}).`)
  console.log(`If this release needs to be reverted, confirm ${staged.id} is still current, then run ${rollback}.`)
  let promotionFailed = false
  try {
    await run('vercel', ['promote', staged.id, '--scope', project.orgId, '--yes', '--timeout', '3m'], project.cwd, undefined, AbortSignal.timeout(190_000))
  } catch {
    promotionFailed = true
  }
  let current
  try {
    current = await readActiveProduction(project, run)
  } catch {
    throw new Error(`Could not confirm the Production route after the promotion request. Check vercel promote status --scope ${project.orgId}. If ${staged.id} is current and needs recovery, run ${rollback}.`)
  }
  if (current.id === staged.id && current.url === staged.url) return findProductionUrl(project, staged, run)
  if (current.id !== active.id || current.url !== active.url) {
    throw new Error(`Production now points to a different deployment (${current.id}). Review the active release before making further changes.`)
  }
  const outcome = promotionFailed ? 'The promotion command failed or timed out.' : 'Vercel has not confirmed the new active deployment.'
  throw new Error(`${outcome} Production still points to ${active.id}. Check vercel promote status --scope ${project.orgId} before retrying. If ${staged.id} later becomes current and needs recovery, run ${rollback}.`)
}
