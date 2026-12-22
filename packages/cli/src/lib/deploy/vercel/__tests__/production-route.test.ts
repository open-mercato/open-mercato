import { promoteStagedProduction, readActiveProduction } from '../production-route'

const project = { orgId: 'team_one', projectId: 'prj_example', cwd: '/app' }
const previous = { id: 'dpl_old', url: 'https://app-old.vercel.app' }
const staged = { id: 'dpl_new', url: 'https://app-new.vercel.app' }
const other = { id: 'dpl_other', url: 'https://app-other.vercel.app' }
const production = { readyState: 'READY', target: 'production' }

function projectResponse(deployment = previous) {
  return JSON.stringify({ id: project.projectId, accountId: project.orgId, targets: { production: {
    ...production, id: deployment.id, url: new URL(deployment.url).hostname, teamId: project.orgId, readySubstate: 'PROMOTED',
  } } })
}

function candidateResponse(overrides = {}) {
  return JSON.stringify({ ...production, id: staged.id, url: new URL(staged.url).hostname, ownerId: project.orgId,
    projectId: project.projectId, readySubstate: 'STAGED', ...overrides })
}

const runner = () => jest.fn<Promise<string>, [string, string[], string, string?, AbortSignal?]>()

it('obtains the active immutable rollback ID from the linked project target', async () => {
  const run = runner().mockResolvedValue(projectResponse())
  await expect(readActiveProduction(project, run)).resolves.toEqual(previous)
  expect(run).toHaveBeenCalledWith('vercel', ['api', '/v9/projects/prj_example?teamId=team_one', '--scope', 'team_one'], '/app', undefined, expect.any(AbortSignal))
})

it('reports malformed metadata without including the response', async () => {
  const run = runner().mockResolvedValue('sensitive response')
  await expect(readActiveProduction(project, run)).rejects.toThrow(/^Vercel returned malformed Production deployment metadata\.$/)
})

it.each([
  { id: 'prj_wrong' }, { accountId: 'team_wrong' }, { targets: {} },
  { targets: { production: { ...JSON.parse(projectResponse()).targets.production, teamId: 'team_wrong' } } },
  { targets: { production: { ...JSON.parse(projectResponse()).targets.production, readySubstate: 'ROLLING' } } },
])('rejects uncertain active targets', async invalid => {
  const run = runner().mockResolvedValue(JSON.stringify({ ...JSON.parse(projectResponse()), ...invalid }))
  await expect(readActiveProduction(project, run)).rejects.toThrow('currently promoted Production deployment')
})

it.each([
  { target: null }, { target: 'preview' }, { readyState: 'ERROR' }, { readySubstate: 'PROMOTED' },
  { ownerId: 'team_wrong' }, { projectId: 'prj_wrong' }, { id: 'dpl_other' }, { url: 'another.vercel.app' },
])('rejects a mismatched stage before any cutover', async invalid => {
  const run = runner().mockResolvedValue(candidateResponse(invalid))
  await expect(promoteStagedProduction(project, previous, staged, run)).rejects.toThrow('expected ready, staged Production build')
  expect(run).toHaveBeenCalledTimes(1)
})

it('rechecks the baseline immediately before cutover', async () => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse(other))
  await expect(promoteStagedProduction(project, previous, staged, run)).rejects.toThrow('Production changed')
  expect(run).toHaveBeenCalledTimes(2)
})

it.each([true, false])('confirms the exact staged ID through the active target even after an uncertain CLI exit (%s)', async fail => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse())
  if (fail) run.mockRejectedValueOnce(new Error('timeout'))
  else run.mockResolvedValueOnce('')
  run.mockResolvedValueOnce(projectResponse(staged))
  const domain = { name: 'shop.example.com', projectId: project.projectId, verified: true }
  run.mockResolvedValueOnce(JSON.stringify({ domains: [
    { ...domain, name: 'shop.vercel.app' }, { ...domain, name: 'unassigned.example.com' }, domain,
  ] })).mockResolvedValueOnce(JSON.stringify({ aliases: [{ alias: 'shop.vercel.app' }, { alias: domain.name }] }))
  await expect(promoteStagedProduction(project, previous, staged, run)).resolves.toBe('https://shop.example.com')
  expect(run.mock.calls.slice(4).map(call => call[1])).toEqual([
    ['api', '/v9/projects/prj_example/domains?teamId=team_one&target=production&verified=true&redirects=false', '--scope', 'team_one'],
    ['api', '/v2/deployments/dpl_new/aliases?teamId=team_one', '--scope', 'team_one'],
  ])
  expect(run.mock.calls[2][1]).toEqual(['promote', staged.id, '--scope', project.orgId, '--yes', '--timeout', '3m'])
})

it.each([
  { projectId: 'prj_other' }, { gitBranch: 'feature' }, { customEnvironmentId: 'env_custom' }, { verified: false },
  { redirect: 'elsewhere.example.com' }, { name: 'shop.example.com/login' }, { name: 'unassigned.example.com' },
])('omits uncertain domains after a successful promotion', async override => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse())
    .mockResolvedValueOnce('').mockResolvedValueOnce(projectResponse(staged))
    .mockResolvedValueOnce(JSON.stringify({ domains: [{ projectId: project.projectId, verified: true, name: 'shop.example.com', ...override }] }))
    .mockResolvedValueOnce(JSON.stringify({ aliases: [{ alias: 'shop.example.com' }] }))
  await expect(promoteStagedProduction(project, previous, staged, run)).resolves.toBeUndefined()
})

it('preserves a confirmed promotion when domain metadata is unavailable', async () => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse())
    .mockResolvedValueOnce('').mockResolvedValueOnce(projectResponse(staged)).mockRejectedValue(new Error('unavailable'))
  await expect(promoteStagedProduction(project, previous, staged, run)).resolves.toBeUndefined()
})

it('reports pending completion and gives a conditional rollback command after a timeout', async () => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse())
    .mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(projectResponse())
  await expect(promoteStagedProduction(project, previous, staged, run)).rejects.toThrow(/still points to dpl_old.*vercel rollback dpl_old/)
  expect(run).toHaveBeenCalledTimes(4)
})

it('keeps rollback instructions available when route verification becomes unavailable', async () => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse())
    .mockResolvedValueOnce('').mockRejectedValueOnce(new Error('offline'))
  await expect(promoteStagedProduction(project, previous, staged, run)).rejects.toThrow(/If dpl_new is current.*vercel rollback dpl_old/)
  expect(run).toHaveBeenCalledTimes(4)
})

it('leaves an independently promoted deployment alone', async () => {
  const run = runner().mockResolvedValueOnce(candidateResponse()).mockResolvedValueOnce(projectResponse())
    .mockResolvedValueOnce('').mockResolvedValueOnce(projectResponse(other))
  await expect(promoteStagedProduction(project, previous, staged, run)).rejects.toThrow('different deployment (dpl_other)')
  expect(run.mock.calls.map(call => call[1][0])).toEqual(['api', 'api', 'promote', 'api'])
})
