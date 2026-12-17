import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { PassThrough } from 'node:stream'
import { run as runCli } from '../../../../mercato'
import * as live from '../live'
import { previewReleaseEnvironment } from '../release'
import { database, ep, serverProject, setupPreviewFixture, team, url } from './preview-fixture'

jest.mock('node:readline/promises', () => ({ createInterface: jest.fn() }))

it('resumes first-time standalone setup and redeploys a changed revision with the same project, database and keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mercato-first-preview-'))
  const cwd = join(root, 'shop')
  const home = join(root, 'operator')
  const streams = [process.stdin, process.stdout].map(stream => ({
    stream, original: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
  }))
  try {
    await Promise.all([mkdir(cwd), mkdir(home)])
    const template = resolve(__dirname, '../../../../../../create-app/template')
    const manifest = await readFile(join(template, 'package.json.template'), 'utf8')
    await writeFile(join(cwd, 'package.json'), manifest.replaceAll('{{APP_NAME}}', 'shop').replaceAll('{{PACKAGE_VERSION}}', '1.0.0'))
    await copyFile(join(template, 'next.config.ts'), join(cwd, 'next.config.ts'))
    jest.replaceProperty(process, 'env', { PATH: process.env.PATH, HOME: home, USERPROFILE: home })
    for (const { stream } of streams) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true })
    jest.spyOn(process, 'cwd').mockReturnValue(cwd)
    const log = jest.spyOn(console, 'log').mockImplementation()
    const errors = jest.spyOn(console, 'error').mockImplementation()
    const question = jest.fn(async (message: string) => {
      if (message.includes('team number')) return '1'
      if (message.includes('project name')) return ''
      if (message.includes('static 404') || message.includes('automation bypass')) return 'yes'
      if (message.includes('administrator')) return 'owner@example.test'
      throw new Error('Unexpected question: ' + message)
    })
    const readline = jest.requireActual<typeof import('node:readline/promises')>('node:readline/promises')
    jest.mocked(createInterface).mockImplementation(() => {
      const prompt = readline.createInterface({ input: new PassThrough() })
      jest.spyOn(prompt, 'question').mockImplementation(question)
      return prompt
    })
    const { deps, bindings, resources, provision, storeHints } = setupPreviewFixture(cwd, true, false)
    const localCommand = live.run
    jest.spyOn(live, 'run').mockImplementation(async (command, args, workingDir, input, signal) => {
      if (command === 'git') return localCommand(command, args, workingDir, input, signal)
      if (command === 'corepack') return ''
      expect([command, ...args.slice(0, 2)]).toEqual(['vercel', 'teams', 'list'])
      return JSON.stringify({ teams: [team] })
    })
    const releasePreview = live.runVercelPreview
    jest.spyOn(live, 'runVercelPreview').mockImplementation(options => releasePreview(options, deps))
    deps.stageSource.mockImplementation(live.stageSource)
    deps.fetch.mockImplementation(async () => new Response(null, { status: 401 }))
    deps.release.mockRejectedValueOnce(new Error('interrupted release')).mockImplementation(async options => {
      const env = previewReleaseEnvironment(options)
      expect(env.DATABASE_URL).toContain('@' + ep + '.')
      expect(env.OM_INIT_SUPERADMIN_EMAIL).toBe('owner@example.test')
    })
    const deploy = () => runCli(['node', 'mercato', 'deploy', 'vercel'])
    provision.lostReply = true
    await expect(deploy()).resolves.toBe(1)
    expect(JSON.stringify(errors.mock.calls)).toContain('Neon free Preview provisioning did not complete')
    expect(resources).toHaveLength(1)
    expect(deps.release).not.toHaveBeenCalled()
    provision.lostReply = false
    const checkpoint = join(cwd, '.vercel', `mercato-neon-${serverProject.id}.json`)
    const intent = await readFile(checkpoint)
    await rm(checkpoint)
    await expect(deploy()).resolves.toBe(1)
    expect(JSON.stringify(errors.mock.calls)).toContain('--existing-neon-endpoint')
    expect(deps.release).not.toHaveBeenCalled()
    await writeFile(checkpoint, intent)
    storeHints.DATABASE_URL_UNPOOLED = 'store_other'
    await expect(deploy()).resolves.toBe(1)
    expect(JSON.stringify(errors.mock.calls)).toContain('does not match the Neon resource')
    expect(deps.release).not.toHaveBeenCalled()
    storeHints.DATABASE_URL_UNPOOLED = resources[0].id
    await expect(deploy()).resolves.toBe(1)
    expect(JSON.stringify(errors.mock.calls)).toContain('interrupted release')
    expect(deps.run.mock.calls.filter(([, args]) => args.includes('OM_TYPES_VERIFIED=1'))).toHaveLength(0)
    const endpoint = JSON.parse(await readFile(join(cwd, '.vercel', 'mercato-preview.json'), 'utf8'))
    expect(endpoint).toEqual({ orgId: team.id, projectId: serverProject.id, endpointId: ep })

    await expect(deploy()).resolves.toBe(0)
    await writeFile(join(cwd, 'release.txt'), 'second revision')
    await expect(deploy()).resolves.toBe(0)
    expect(log.mock.calls.filter(([line]) => line === 'Vercel Preview: ' + url)).toHaveLength(2)
    expect(resources).toHaveLength(1)
    await expect(readFile(checkpoint)).rejects.toMatchObject({ code: 'ENOENT' })
    const args = deps.run.mock.calls.map(([, command]) => command)
    expect(args.filter(command => command.includes('POST'))).toHaveLength(1)
    expect(args.filter(command => command.includes('--prebuilt'))).toHaveLength(1)
    expect(args.filter(command => command.includes('free_v3'))).toHaveLength(1)
    const deployments = args.filter(command => command.includes('OM_TYPES_VERIFIED=1'))
    expect(deployments).toHaveLength(2)
    expect(new Set(deployments.map(command => command.find(arg => arg.startsWith('omSourceDigest=')))).size).toBe(2)
    const releases = deps.release.mock.calls.map(([options]) => options)
    expect(releases).toHaveLength(3)
    const first = releases[0].runtimeEnv
    for (const release of releases) {
      expect(release.databaseUrl).toBe(database.DATABASE_URL)
      expect(release.directDatabaseUrl).toBe(database.DATABASE_URL_UNPOOLED)
      expect(release.runtimeEnv).toMatchObject({
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: first.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, LOOKUP_HASH_PEPPER: first.LOOKUP_HASH_PEPPER,
        OM_INIT_SUPERADMIN_EMAIL: 'owner@example.test', OM_INIT_SUPERADMIN_PASSWORD: first.OM_INIT_SUPERADMIN_PASSWORD,
      })
    }
    for (const key of ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER', 'OM_INIT_SUPERADMIN_PASSWORD']) {
      expect(first[key]).toBeTruthy()
      expect(JSON.stringify([log.mock.calls, errors.mock.calls, args])).not.toContain(first[key])
    }
    expect(bindings.OM_INIT_SUPERADMIN_PASSWORD).toBeUndefined()
    expect(question.mock.calls.filter(([message]) => message.includes('administrator'))).toHaveLength(1)
  } finally {
    for (const { stream, original } of streams) {
      if (original) Object.defineProperty(stream, 'isTTY', original)
      else Reflect.deleteProperty(stream, 'isTTY')
    }
    jest.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  }
})
