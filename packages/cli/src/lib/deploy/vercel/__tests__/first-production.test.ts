import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureFirstProduction } from '../first-production'

const link = { orgId: 'team_one', projectId: 'prj_one', projectName: 'shop' }
const deployment = { id: 'dpl_static', url: 'static.vercel.app', target: 'production', readyState: 'READY' }
const active = { ...deployment, readySubstate: 'PROMOTED', teamId: link.orgId }
let scratch: string
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'om-first-production-')); await mkdir(join(scratch, '.vercel')) })
afterEach(async () => { await rm(scratch, { recursive: true, force: true }) })

function setup() {
  const options = { competing: false, otherActive: false, wrongOwner: false, uncertainPromotion: false, hasHistory: false }
  let staged = false
  let promoted = false
  let attempt = ''
  const run = jest.fn(async (_command: string, args: string[], cwd: string) => {
    const [verb, path] = args
    expect(args).toContain(link.orgId)
    if (verb === 'api' && path.startsWith('/v6/deployments?')) {
      const deployments = staged ? [{ uid: deployment.id }] : []
      if (options.hasHistory || (staged && options.competing)) deployments.push({ uid: 'dpl_other' })
      return JSON.stringify({ deployments })
    }
    if (verb === 'deploy') {
      expect(args).toEqual(expect.arrayContaining(['--prebuilt', '--prod', '--skip-domain', '--project', link.projectId]))
      expect(await readdir(cwd)).toEqual(['.vercel'])
      const output = join(cwd, '.vercel', 'output')
      expect((await readdir(output)).sort()).toEqual(['config.json', 'static'])
      expect(await readdir(join(output, 'static'))).toEqual(['404.html'])
      expect(JSON.parse(await readFile(join(output, 'config.json'), 'utf8'))).toEqual({ version: 3, routes: [{ src: '/.*', dest: '/404.html', status: 404 }] })
      attempt = args[args.indexOf('--meta') + 1].split('=')[1]
      staged = true
      return JSON.stringify({ deployment: { ...deployment, url: 'https://' + deployment.url } })
    }
    if (verb === 'api' && path === '/v13/deployments/dpl_static?teamId=team_one') {
      return JSON.stringify({ ...deployment, readySubstate: promoted ? 'PROMOTED' : 'STAGED', meta: { omFirstProduction: attempt }, projectId: link.projectId, ownerId: options.wrongOwner ? 'team_other' : link.orgId })
    }
    if (verb === 'api' && path === '/v9/projects/prj_one?teamId=team_one') {
      const target = options.otherActive ? { ...active, id: 'dpl_other' } : promoted ? active : null
      return JSON.stringify({ id: link.projectId, accountId: link.orgId, targets: { production: target } })
    }
    if (verb !== 'promote' || args[1] !== deployment.id) throw new Error('Unexpected Vercel command')
    promoted = true
    if (options.uncertainPromotion) throw new Error('CLI connection lost')
    return ''
  })
  const approve = jest.fn(async () => true)
  return { run, options, approve, start: () => ensureFirstProduction(scratch, scratch, link, 'team', run, approve) }
}

it.each([false, true])('publishes the isolated 404 and verifies the active project target after promotion (uncertain exit %s)', async uncertainPromotion => {
  const { run, options, start, approve } = setup()
  options.uncertainPromotion = uncertainPromotion
  await start()
  expect(approve).toHaveBeenCalledWith(link)
  expect(run.mock.calls.filter(([, args]) => args[0] === 'promote')).toHaveLength(1)
  expect(run.mock.calls.at(-1)?.[1][1]).toBe('/v9/projects/prj_one?teamId=team_one')
})

it.each(['competing', 'otherActive', 'wrongOwner'] as const)('leaves existing routes alone for %s', async issue => {
  const { run, options, start } = setup()
  options[issue] = true
  await expect(start()).rejects.toThrow()
  expect(run.mock.calls.some(([, args]) => args[0] === 'promote')).toBe(false)
})

it('requires explicit target approval and skips the bootstrap for an existing deployment', async () => {
  const { run, options, start, approve } = setup()
  approve.mockResolvedValue(false)
  await expect(start()).rejects.toThrow('--bootstrap-empty-project')
  expect(run).toHaveBeenCalledTimes(1)
  options.hasHistory = true
  await start()
  expect(approve).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(2)
})

it('refuses to upload after another deployment appears while confirming', async () => {
  const { run, options, start, approve } = setup()
  approve.mockImplementation(async () => { options.hasHistory = true; return true })
  await expect(start()).rejects.toThrow('Another deployment appeared')
  expect(run.mock.calls.some(([, args]) => args[0] === 'deploy')).toBe(false)
})

it('resumes its own staged placeholder after interruption without uploading twice', async () => {
  const { run, options, start } = setup()
  options.wrongOwner = true
  await expect(start()).rejects.toThrow('belongs to the selected')
  options.wrongOwner = false
  await start()
  expect(run.mock.calls.filter(([, args]) => args[0] === 'deploy')).toHaveLength(1)
  expect(run.mock.calls.filter(([, args]) => args[0] === 'promote')).toHaveLength(1)
  expect(await readdir(join(scratch, '.vercel'))).toEqual([])
})
