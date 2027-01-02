import { randomUUID } from 'node:crypto'
import { link, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { saveLink, type ProjectLink, type run as runCommand } from './live'
import { readNeonProvisioningRegion } from './build-profile'
import { neonProvisioning, pullProvisionedNeon } from './neon-provisioning'
import { binding, checkVercelDatabaseIsolation, projectBindings } from './production-config'
import { resolveNeonDatabasePair } from './release'

const storeHint = z.object({ type: z.literal('integration-store-secret'), storeId: z.string().min(1) })
const resources = z.object({ resources: z.array(z.object({ id: z.string().min(1), name: z.string(), projects: z.array(z.string()).optional() })) })
const databaseKeys = ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_PRISMA_URL', 'PGHOST', 'PGHOST_UNPOOLED']

export async function ensureVercelProductionDatabase(
  ctx: ProjectLink & { cwd: string }, expectedPreviewEndpoint: string, run: typeof runCommand, upload: string,
) {
  const { cwd, projectId, orgId } = ctx
  if (!/^prj_[\w-]+$/.test(projectId) || !/^team_[\w-]+$/.test(orgId)) throw new Error('Invalid Vercel project or team ID.')
  const vc = (args: string[], signal?: AbortSignal) => run('vercel', [...args, '--scope', orgId], cwd, undefined, signal)
  const project = z.object({ id: z.string(), accountId: z.string(), name: z.string().min(1) }).parse(JSON.parse(
    await vc(['api', `/v9/projects/${projectId}?teamId=${orgId}`]),
  ))
  if (project.id !== projectId || project.accountId !== orgId || (ctx.projectName && project.name !== ctx.projectName)) {
    throw new Error('Production Neon provisioning requires the linked Vercel project and team.')
  }
  await saveLink(cwd, { orgId, projectId, projectName: project.name })
  const checkpoint = neonProvisioning(cwd, ctx, 'production')
  const list = async (signal?: AbortSignal) => resources.parse(JSON.parse(
    await vc(['integration', 'list', '--all', '--integration', 'neon', '--json'], signal),
  )).resources
  const { inventory, readValue } = await projectBindings(ctx, run)
  const preview = binding(inventory, 'preview', 'DATABASE_URL')
  const directKey = inventory.some(item => item.key === 'DATABASE_URL_UNPOOLED' && item.target?.includes('preview'))
    ? 'DATABASE_URL_UNPOOLED' : 'POSTGRES_URL_NON_POOLING'
  const previewPair = resolveNeonDatabasePair(await readValue(preview, 'preview'), await readValue(binding(inventory, 'preview', directKey), 'preview'))
  if (previewPair.endpoint !== expectedPreviewEndpoint) throw new Error('The Preview database binding has changed since this release was built.')

  const existing = await list()
  const pending = await checkpoint.pending()
  if (!pending) {
    if (existing.some(resource => resource.name === checkpoint.name)
      || inventory.some(record => databaseKeys.includes(record.key) && record.target?.includes('production'))) {
      throw new Error('Existing Production database resources require the original provisioning checkpoint. Use the existing Production promotion workflow for separately managed databases.')
    }
    const region = await readNeonProvisioningRegion(upload)
    await checkpoint.begin()
    try {
      await vc(['integration', 'add', 'neon', '--name', checkpoint.name, '--billing-plan', 'free_v3', '--meta', `region=${region}`, '--meta', 'auth=false', '--environment', 'production', '--no-env-pull', '--json'])
    } catch {
      throw new Error('Production Neon provisioning did not complete. Check the named resource in Vercel Marketplace before retrying.')
    }
  } else if (!existing.some(resource => resource.name === checkpoint.name)) {
    throw new Error(`Production Neon provisioning was interrupted. Verify the Marketplace resource ${checkpoint.name} and its Production connection before retrying.`)
  }

  let storeId: string | undefined
  const env = await pullProvisionedNeon('Production', async signal => {
    const matches = (await list(signal)).filter(resource => resource.name === checkpoint.name)
    if (!matches.length) return {}
    const [resource] = matches
    if (matches.length !== 1 || resource.projects?.some(name => name !== project.name)) {
      throw new Error('The Production Neon resource is ambiguous or connected to another project.')
    }
    if (resource.projects?.length !== 1) return {}
    if (storeId && storeId !== resource.id) throw new Error('Production Neon resource changed while verifying bindings.')
    storeId = resource.id
    const scoped = await projectBindings(ctx, run)
    const keys = new Set(scoped.inventory.filter(record => record.target?.includes('production')).map(record => record.key))
    const result: NodeJS.ProcessEnv = {}
    for (const key of ['DATABASE_URL', keys.has('DATABASE_URL_UNPOOLED') ? 'DATABASE_URL_UNPOOLED' : 'POSTGRES_URL_NON_POOLING']) {
      if (!keys.has(key)) continue
      const record = binding(scoped.inventory, 'production', key)
      if (storeHint.safeParse(record.contentHint).data?.storeId !== resource.id) {
        throw new Error(`Production ${key} belongs to a different resource. Reconcile the Marketplace connection before retrying.`)
      }
      result[key] = await scoped.readValue(record, 'production', resource.id)
    }
    return result
  })
  const databaseUrl = env.DATABASE_URL!
  const directDatabaseUrl = (env.DATABASE_URL_UNPOOLED ?? env.POSTGRES_URL_NON_POOLING)!
  const { endpoint } = resolveNeonDatabasePair(databaseUrl, directDatabaseUrl)
  const isolation = await checkVercelDatabaseIsolation(ctx, run)
  if (isolation.previewEndpoint !== expectedPreviewEndpoint || isolation.productionEndpoint !== endpoint) {
    throw new Error('The project database bindings changed during Production preparation.')
  }
  const receipt = join(cwd, '.vercel', `mercato-production-${projectId}.json`)
  const contents = JSON.stringify({ orgId, projectId, storeId, endpoint }) + '\n'
  const temporary = `${receipt}.${randomUUID()}`
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 })
    try {
      await link(temporary, receipt)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (await readFile(receipt, 'utf8') !== contents) throw new Error('The original Production Neon resource or endpoint has changed.')
    }
  } finally { await rm(temporary, { force: true }) }
  return { databaseUrl, directDatabaseUrl, expectedNeonEndpointId: endpoint }
}
