import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previewCredentialStore } from '../preview-credentials'

const target = { orgId: 'team_one', projectId: 'prj_one' }
const email = 'admin@example.test'
let directory: string
let home: string
let app: string
let file: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'vercel-credentials-'))
  app = join(directory, 'app')
  home = join(directory, 'home')
  await Promise.all([mkdir(app), mkdir(home)])
  file = join(home, '.open-mercato', 'vercel-preview', target.orgId, target.projectId + '.json')
})
afterEach(async () => { jest.restoreAllMocks(); await rm(directory, { recursive: true, force: true }) })

it('records one private set of credentials for the project and reports only the path', async () => {
  const store = previewCredentialStore(app, target, home)
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const prompt = jest.fn(async () => email)
  const initial = await store.provision({}, prompt)
  expect(prompt).toHaveBeenCalledTimes(1)
  expect(initial.OM_INIT_SUPERADMIN_EMAIL).toBe(email)
  expect(initial.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toMatch(/^[a-f0-9]{64}$/)
  expect(initial.LOOKUP_HASH_PEPPER).not.toEqual(initial.TENANT_DATA_ENCRYPTION_FALLBACK_KEY)
  expect(initial.OM_INIT_SUPERADMIN_PASSWORD).toHaveLength(47)
  expect(await readdir(app)).toEqual([])
  expect(await store.read()).toEqual(initial)
  expect(await previewCredentialStore(app, { ...target, projectId: 'prj_two' }, home).read()).toBeUndefined()
  if (process.getuid) expect((await lstat(file)).mode & 0o777).toBe(0o600)
  const output = JSON.stringify(log.mock.calls)
  expect(output).toContain(file)
  for (const value of Object.values(initial)) expect(output).not.toContain(value)
})

it('preserves a concurrent winner and never silently replaces its generated keys', async () => {
  const store = previewCredentialStore(app, target, home)
  const [first, second] = await Promise.all([store.provision({}, async () => email), store.provision({}, async () => email)])
  expect(first).toEqual(second)
  expect(await store.read()).toEqual(first)
  await expect(store.provision({ OM_INIT_SUPERADMIN_EMAIL: 'different@example.test' }, async () => email)).rejects.toThrow('different credentials')
})

it('keeps fully supplied CI secrets in memory and rejects invalid operator values', async () => {
  const store = previewCredentialStore(app, target, home)
  const provided = { OM_INIT_SUPERADMIN_EMAIL: email, OM_INIT_SUPERADMIN_PASSWORD: 'Strong-Fixture-Password1!',
    LOOKUP_HASH_PEPPER: 'b'.repeat(64), TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'a'.repeat(64) }
  expect(await store.provision(provided)).toEqual(provided)
  await expect(store.provision({ ...provided, OM_INIT_SUPERADMIN_PASSWORD: 'secret' })).rejects.toThrow()
  await expect(store.provision({})).rejects.toThrow('operator environment')
  expect(await readdir(home)).toEqual([])
})

it('refuses to store generated credentials in source trees, Git checkouts or linked directories', async () => {
  const prompt = async () => email
  await expect(previewCredentialStore(app, target, app).provision({}, prompt)).rejects.toThrow('outside the standalone')
  await mkdir(join(directory, '.git'))
  await expect(previewCredentialStore(app, target, home).provision({}, prompt)).rejects.toThrow('outside Git')
  await rm(join(directory, '.git'), { recursive: true })
  await symlink(app, join(home, '.open-mercato'), 'dir')
  await expect(previewCredentialStore(app, target, home).provision({}, prompt)).rejects.toThrow('private operator-owned')
  expect(await readdir(app)).toEqual([])
})

it('rejects permissive existing credentials and symbolic links', async () => {
  const store = previewCredentialStore(app, target, home)
  await store.provision({}, async () => email)
  if (process.getuid) {
    await chmod(file, 0o644)
    await expect(store.read()).rejects.toThrow('safely read')
  }
  await rm(file)
  await symlink(app, file, 'dir')
  await expect(store.read()).rejects.toThrow('safely read')
})
