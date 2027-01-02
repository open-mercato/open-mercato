import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runVercelDeploy, selectVercelTeam } from '..'
import * as live from '../live'
import * as production from '../production'

jest.mock('../production', () => ({ promoteVercelPreview: jest.fn() }))

describe('mercato deploy vercel', () => {
  let cwd: string
  let output: jest.SpyInstance

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'mercato-vercel-'))
    output = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(async () => {
    output.mockRestore()
    await rm(cwd, { recursive: true, force: true })
  })

  async function createScaffold() {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'storefront', dependencies: { next: '16', '@open-mercato/core': '1' },
      scripts: { build: 'yarn generate && next build', generate: 'mercato generate' },
    }))
  }

  it('explains the deployment targets outside an app', async () => {
    await runVercelDeploy(['--help'], cwd)
    expect(output).toHaveBeenCalledWith(expect.stringContaining('--dry-run'))
    expect(output).toHaveBeenCalledWith(expect.stringContaining('--environment <preview|production>'))
    expect(await readdir(cwd)).toEqual([])
  })

  it('plans promotion offline and requires an explicit linked immutable Preview', async () => {
    await createScaffold()
    const args = ['--promote', 'https://shop-123.vercel.app', '--dry-run']
    await expect(runVercelDeploy(args, cwd)).rejects.toThrow('requires a linked standalone app')
    await mkdir(join(cwd, '.vercel'))
    await writeFile(join(cwd, '.vercel/project.json'), JSON.stringify({ projectId: 'prj_123', orgId: 'team_456' }))
    await runVercelDeploy(args, cwd)
    expect(output).toHaveBeenCalledWith(expect.stringContaining('automatic domain assignment disabled'))
    expect(await readdir(join(cwd, '.vercel'))).toEqual(['project.json'])
    await expect(runVercelDeploy([...args, '--verify=https://other.vercel.app'], cwd)).rejects.toThrow('--promote accepts')
    await expect(runVercelDeploy(['--promote', 'https://example.com', '--dry-run'], cwd)).rejects.toThrow('immutable')
  })

  it('plans the Production database release and domain cutover offline', async () => {
    await createScaffold()
    await runVercelDeploy(['--environment=production', '--dry-run'], cwd)
    expect(output.mock.calls[0][0]).toContain('Environment: production')
    expect(output.mock.calls[0][0]).toContain('verify isolation from Preview')
    expect(output.mock.calls[0][0]).toContain('using Production credentials')
    expect(output.mock.calls[0][0]).toContain('switch the project domain')
    expect(await readdir(cwd)).toEqual(['package.json'])
    await expect(runVercelDeploy(['--environment=production', '--env=preview', '--dry-run'], cwd)).rejects.toThrow('Select one')
  })

  it('prepares Production only after verifying a Preview in the selected project', async () => {
    await createScaffold()
    const target = { orgId: 'team_456', projectId: 'prj_123', projectName: 'shop' }
    const url = 'https://shop-123.vercel.app'
    const preview = jest.spyOn(live, 'runVercelPreview').mockRejectedValueOnce(new Error('Preview failed')).mockResolvedValue({ ...target, url })
    const promote = jest.spyOn(production, 'promoteVercelPreview').mockResolvedValue({
      productionUrl: 'https://shop.example.com', previous: { id: 'dpl_old', url }, staged: { id: 'dpl_new', url: 'https://production-123.vercel.app' },
    })
    try {
      const args = ['--environment=production', '--scope=commerce', '--project=shop', '--with-worker', '--allow-protection-bypass']
      await expect(runVercelDeploy(args, cwd)).rejects.toThrow('Preview failed')
      expect(promote).not.toHaveBeenCalled()
      await runVercelDeploy(args, cwd)
      expect(output).toHaveBeenLastCalledWith(expect.stringContaining('Vercel Production: https://shop.example.com\nImmutable deployment: https://production-123.vercel.app'))
      expect(preview).toHaveBeenCalledWith(expect.objectContaining({ checkProductionIsolation: true, withWorker: true }))
      expect(promote).toHaveBeenCalledWith(cwd, target, url, true, undefined, true, { prepareProduction: true })
      await mkdir(join(cwd, '.vercel'))
      await writeFile(join(cwd, '.vercel/project.json'), JSON.stringify(target))
      preview.mockClear()
      await runVercelDeploy(['--env=production', '--promote', url], cwd)
      expect(preview).not.toHaveBeenCalled()
      expect(promote).toHaveBeenLastCalledWith(cwd, target, url, false, undefined, false, { prepareProduction: true })
      promote.mockResolvedValueOnce({
        productionUrl: undefined, previous: { id: 'dpl_old', url }, staged: { id: 'dpl_new', url: 'https://production-123.vercel.app' },
      })
      await runVercelDeploy(['--promote', url], cwd)
      expect(output).toHaveBeenLastCalledWith(expect.stringContaining('Vercel Project Settings → Domains.\nImmutable deployment: https://production-123.vercel.app'))
      expect(promote).toHaveBeenLastCalledWith(cwd, target, url, false, undefined, false, { prepareProduction: false })
    } finally {
      preview.mockRestore()
      promote.mockRestore()
    }
  })

  it('requires an explicit team and project to deploy an unlinked app', async () => {
    await createScaffold()
    await expect(runVercelDeploy([], cwd)).rejects.toThrow('Provide --scope and --project')
    expect(await readdir(cwd)).toEqual(['package.json'])
  })

  it('routes --verify through the linked project without invoking the deployment path', async () => {
    await createScaffold()
    const url = 'https://shop-123.vercel.app'
    const link = { projectId: 'prj_123', orgId: 'team_456' }
    const verify = jest.spyOn(live, 'verifyLinkedVercelPreview').mockResolvedValue(url)
    const deploy = jest.spyOn(live, 'runVercelPreview')
    try {
      await expect(runVercelDeploy(['--verify', url], cwd)).rejects.toThrow('requires a linked standalone app')
      await mkdir(join(cwd, '.vercel'))
      await writeFile(join(cwd, '.vercel/project.json'), JSON.stringify(link))
      await runVercelDeploy(['--verify', url, '--allow-protection-bypass'], cwd)
      expect(verify).toHaveBeenCalledWith(cwd, link, url, true)
      expect(deploy).not.toHaveBeenCalled()
      expect(output).toHaveBeenCalledWith(`Vercel Preview: ${url}`)
    } finally {
      verify.mockRestore()
      deploy.mockRestore()
    }
  })

  it.each(['--environment=production', '--with-worker', '--dry-run', '--scope=commerce', '--project=shop', '--existing-neon-endpoint=ep-shop-test'])(
    'rejects --verify combined with %s before reading the app', async argument => {
      await expect(runVercelDeploy(['--verify=https://shop-123.vercel.app', argument], cwd)).rejects.toThrow('--verify uses the local project link')
    },
  )

  it('plans an unlinked standalone app without creating link or state files', async () => {
    await createScaffold()
    await runVercelDeploy(['--dry-run'], cwd)
    const plan = output.mock.calls[0][0]
    expect(plan).toContain('Project: storefront')
    expect(plan).toContain('empty static placeholder')
    expect(plan).toContain('Local link: unlinked')
    expect(plan).toContain('Environment: preview')
    expect(plan).toContain('exact revision')
    expect(plan).toContain('.mercato/next')
    expect(plan).toContain('PDF.js')
    expect(plan).toContain('direct connection')
    expect(plan).toContain('pooled connection')
    expect(await readdir(cwd)).toEqual(['package.json'])
  })

  it('shows when the paid worker starts and keeps both worker plans offline', async () => {
    await createScaffold()
    await runVercelDeploy(['--dry-run', '--with-worker'], cwd)
    expect(output).toHaveBeenLastCalledWith(expect.stringContaining('Vercel runs daemons only in Production'))
    await mkdir(join(cwd, '.vercel'))
    await writeFile(join(cwd, '.vercel/project.json'), JSON.stringify({ projectId: 'prj_123', orgId: 'team_456' }))
    await runVercelDeploy(['--promote', 'https://shop-123.vercel.app', '--dry-run', '--with-worker'], cwd)
    expect(output).toHaveBeenLastCalledWith(expect.stringContaining('one billable BullMQ worker daemon in iad1'))
    expect((await readdir(cwd)).sort()).toEqual(['.vercel', 'package.json'])
  })

  it('requires an explicit team and project for noninteractive placeholder approval', async () => {
    await createScaffold()
    await expect(runVercelDeploy(['--bootstrap-empty-project'], cwd)).rejects.toThrow('explicit --scope and --project')
    await expect(runVercelDeploy(['--promote', 'https://store.vercel.app', '--bootstrap-empty-project'], cwd)).rejects.toThrow('--promote accepts')
  })

  it('accepts a numbered team selection or a team ID outside the listing', async () => {
    const teams = ['first', 'second']
    expect(await selectVercelTeam(teams, async () => '2')).toBe('second')
    expect(await selectVercelTeam(teams, async () => 'team_other')).toBe('team_other')
  })

  it('allows an explicit team and project in preview', async () => {
    await createScaffold()
    await runVercelDeploy(['--scope', 'commerce-team', '--project=preview-shop', '--env=preview', '--dry-run'], cwd)
    expect(output.mock.calls[0][0]).toContain('Scope: commerce-team')
    expect(output.mock.calls[0][0]).toContain('Project: preview-shop')
  })

  it('uses the existing link while preserving its exact contents and omitting unrelated fields', async () => {
    await createScaffold()
    const linkPath = join(cwd, '.vercel', 'project.json')
    const link = JSON.stringify({ projectId: 'prj_123', orgId: 'team_456', projectName: 'linked-shop', extra: 'sensitive-placeholder' })
    await mkdir(join(cwd, '.vercel'))
    await writeFile(linkPath, link)
    await runVercelDeploy(['--dry-run'], cwd)
    expect(output.mock.calls[0][0]).toContain('Project: linked-shop')
    expect(output.mock.calls[0][0]).toContain('Local link: team_456/prj_123')
    expect(output.mock.calls[0][0]).not.toContain('sensitive-placeholder')
    await expect(runVercelDeploy(['--project=other', '--dry-run'], cwd)).rejects.toThrow('differs from the local')
    expect(await readFile(linkPath, 'utf8')).toBe(link)
  })

  it('supports linked projects with IDs only and rejects contradictory IDs', async () => {
    await createScaffold()
    await mkdir(join(cwd, '.vercel'))
    await writeFile(join(cwd, '.vercel', 'project.json'), JSON.stringify({ projectId: 'prj_123', orgId: 'team_456' }))
    await runVercelDeploy(['--dry-run'], cwd)
    expect(output.mock.calls[0][0]).toContain('Project: prj_123')
    await runVercelDeploy(['--dry-run', '--scope=some-team', '--project=some-shop'], cwd)
    expect(output.mock.calls[1][0]).toContain('Scope: some-team (team slug unverified offline)')
    expect(output.mock.calls[1][0]).toContain('Project: some-shop (project name unverified offline)')
    await expect(runVercelDeploy(['--project=prj_other', '--dry-run'], cwd)).rejects.toThrow('differs from the local')
    await expect(runVercelDeploy(['--scope=team_other', '--dry-run'], cwd)).rejects.toThrow('differs from the local')
  })

  it('rejects an invalid project link without treating the project as unlinked', async () => {
    await createScaffold()
    await mkdir(join(cwd, '.vercel'))
    await writeFile(join(cwd, '.vercel', 'project.json'), '{}')
    await expect(runVercelDeploy(['--dry-run'], cwd)).rejects.toThrow('Invalid .vercel/project.json')
  })

  it('rejects the monorepo app even when build, generate and Next.js are present', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: '@open-mercato/app', dependencies: { next: '16', '@open-mercato/core': 'workspace:*' },
      scripts: { build: 'next build', generate: 'mercato generate' },
    }))
    await expect(runVercelDeploy(['--dry-run'], cwd)).rejects.toThrow('standalone Open Mercato')
  })

  it('rejects unrelated workspaces', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'repo', workspaces: ['apps/*'] }))
    await expect(runVercelDeploy(['--dry-run'], cwd)).rejects.toThrow('standalone Open Mercato')
  })

  it.each([
    ['--environment=staging', 'Select one Vercel environment'],
    ['--project=', 'Use a Vercel project'],
    ['--token=secret-placeholder', 'Invalid Vercel deploy arguments'],
  ])('rejects unsupported arguments before reading files (%s)', async (argument, message) => {
    await expect(runVercelDeploy(['--dry-run', argument], cwd)).rejects.toThrow(message)
    expect(output).not.toHaveBeenCalled()
  })
})
