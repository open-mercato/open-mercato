import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promoteVercelPreview } from '../production'

const digest = '2'.repeat(64)
const cwd = '/standalone'
const link = { orgId: 'team_test', projectId: 'prj_test' }
const old = { id: 'dpl_old', url: 'https://previous.vercel.app' }
const staged = { id: 'dpl_staged', url: 'https://staged.vercel.app' }
const preview = { ...old, id: 'dpl_preview', url: 'https://preview.vercel.app', ownerId: link.orgId, projectId: link.projectId,
  readyState: 'READY' as const, target: null, meta: { omSourceDigest: digest, omPreviewEndpoint: 'ep-preview' } }

function setup(withWorker = false, prepareProduction = false) {
  const events: string[] = []
  const deps = {
    assertManagedProductionKeys: jest.fn(async () => 'original'),
    ensureVercelProductionDatabase: jest.fn(async () => {
      events.push('isolate')
      return { databaseUrl: 'pooled', directDatabaseUrl: 'direct', expectedNeonEndpointId: 'ep-production' }
    }),
    prepareVercelProductionRelease: jest.fn(async () => { events.push('release') }),
    run: jest.fn(), fetch: jest.fn(),
    readActiveProduction: jest.fn(async () => { events.push('baseline'); return old }),
    inspectHealthyPreview: jest.fn(async () => { events.push('preview'); return preview }),
    checkVercelProductionReadiness: jest.fn(async () => { events.push('database'); return { previewEndpoint: 'ep-preview', productionEndpoint: 'ep-production', ...(withWorker && {workerBindingFingerprint: 'verified'}) } }),
    stageSource: jest.fn(async () => { events.push('source'); return digest }),
    stageProductionBuild: jest.fn(async ({ cwd: upload }: { cwd: string }) => {
      events.push('build')
      expect(JSON.parse(await readFile(join(upload, '.vercel/project.json'), 'utf8'))).toMatchObject(link)
      return staged
    }),
    verifyDeploymentHealth: jest.fn(async () => { events.push('health') }),
    promoteStagedProduction: jest.fn(async () => { events.push('route'); return 'https://shop.example.com' }),
  }
  return { deps, events, execute: () => promoteVercelPreview(cwd, link, preview.url, true, deps, withWorker, { prepareProduction }) }
}

it('routes only the staged and health-checked release and retains the rollback ID', async () => {
  const { deps, execute, events } = setup()
  await expect(execute()).resolves.toEqual({ previous: old, staged, productionUrl: 'https://shop.example.com' })
  expect(events).toEqual(['baseline', 'preview', 'source', 'database', 'build', 'health', 'database', 'route'])
  expect(deps.verifyDeploymentHealth).toHaveBeenCalledWith(expect.objectContaining({ url: new URL(staged.url), scope: link.orgId }), deps)
  expect(deps.promoteStagedProduction).toHaveBeenCalledWith({ cwd, ...link }, old, staged, deps.run)
  await expect(access(deps.stageProductionBuild.mock.calls[0][0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['source', 'bindings', 'journals', 'preview'] as const)('rejects invalid %s before creating a Production deployment', async issue => {
  const { deps, execute } = setup()
  if (issue === 'source') deps.stageSource.mockResolvedValue('0'.repeat(64))
  if (issue === 'bindings') deps.checkVercelProductionReadiness.mockResolvedValue({ previewEndpoint: 'ep-other', productionEndpoint: 'ep-production' })
  if (issue === 'journals') deps.checkVercelProductionReadiness.mockRejectedValue(new Error('missing migration'))
  if (issue === 'preview') deps.inspectHealthyPreview.mockResolvedValue({ ...preview, meta: { ...preview.meta, omSourceDigest: '' } })
  await expect(execute()).rejects.toThrow()
  expect(deps.stageProductionBuild).not.toHaveBeenCalled()
  expect(deps.promoteStagedProduction).not.toHaveBeenCalled()
})

it.each(['build', 'health'] as const)('preserves active routing after %s failure', async issue => {
  const { deps, execute } = setup()
  if (issue === 'build') deps.stageProductionBuild.mockRejectedValue(new Error('failed build'))
  else deps.verifyDeploymentHealth.mockRejectedValue(new Error('unhealthy'))
  await expect(execute()).rejects.toThrow()
  expect(deps.promoteStagedProduction).not.toHaveBeenCalled()
})

it('stops cutover when the Production database is rebound during the build', async () => {
  const { deps, execute } = setup()
  deps.checkVercelProductionReadiness.mockResolvedValueOnce({ previewEndpoint: 'ep-preview', productionEndpoint: 'ep-before' })
  await expect(execute()).rejects.toThrow('changed during the Production build')
  expect(deps.promoteStagedProduction).not.toHaveBeenCalled()
})

it('stops cutover when worker bindings change after the staged build', async () => {
  const { deps, execute } = setup(true)
  deps.checkVercelProductionReadiness.mockResolvedValueOnce({
    previewEndpoint: 'ep-preview', productionEndpoint: 'ep-production', workerBindingFingerprint: 'previous',
  })
  await expect(execute()).rejects.toThrow('Worker bindings changed')
  expect(deps.promoteStagedProduction).not.toHaveBeenCalled()
})

it('releases the isolated Production database after matching the source and before staging traffic', async () => {
  const { execute, events } = setup(false, true)
  await execute()
  expect(events).toEqual(['baseline', 'preview', 'source', 'isolate', 'release', 'database', 'build', 'health', 'database', 'route'])
})

it.each(['source', 'isolation', 'migration', 'rebound'] as const)('blocks managed cutover on %s failure', async issue => {
  const { execute, deps } = setup(false, true)
  if (issue === 'source') deps.stageSource.mockResolvedValue('0'.repeat(64))
  if (issue === 'isolation') deps.ensureVercelProductionDatabase.mockRejectedValue(new Error('same branch'))
  if (issue === 'migration') deps.prepareVercelProductionRelease.mockRejectedValue(new Error('migration failed'))
  if (issue === 'rebound') deps.checkVercelProductionReadiness.mockResolvedValue({ previewEndpoint: 'ep-preview', productionEndpoint: 'ep-other' })
  await expect(execute()).rejects.toThrow()
  if (issue === 'source' || issue === 'isolation') expect(deps.prepareVercelProductionRelease).not.toHaveBeenCalled()
  expect(deps.stageProductionBuild).not.toHaveBeenCalled()
  expect(deps.promoteStagedProduction).not.toHaveBeenCalled()
})

it('checks that the managed release keys still match before cutover', async () => {
  const { execute, deps } = setup(false, true)
  deps.assertManagedProductionKeys.mockResolvedValueOnce('original').mockResolvedValueOnce('rotated')
  await expect(execute()).rejects.toThrow('release keys changed')
  expect(deps.promoteStagedProduction).not.toHaveBeenCalled()
})
