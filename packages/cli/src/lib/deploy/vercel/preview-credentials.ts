import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { resolveInitSuperadminCredentials } from '../../init-secrets'

const keys = ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER'] as const
const names = [...keys, 'OM_INIT_SUPERADMIN_EMAIL', 'OM_INIT_SUPERADMIN_PASSWORD'] as const
const record = z.object({
  TENANT_DATA_ENCRYPTION_FALLBACK_KEY: z.string(), LOOKUP_HASH_PEPPER: z.string(),
  OM_INIT_SUPERADMIN_EMAIL: z.string(), OM_INIT_SUPERADMIN_PASSWORD: z.string(),
})
type Values = z.infer<typeof record>
type Target = { projectId: string; orgId: string }

type Environment = 'Preview' | 'Production'

export function requireFreshInputs(env: NodeJS.ProcessEnv, environment: Environment = 'Preview') {
  for (const key of keys) {
    const value = env[key]
    if (!value || value.trim().length < 32 || /[\r\n]/.test(value)) {
      const name = environment === 'Production' ? `OM_VERCEL_PRODUCTION_${key}` : key
      throw new Error(`Set ${name} to a stable, secret value of at least 32 characters in the operator environment before provisioning.`)
    }
  }
  if (!env.OM_INIT_SUPERADMIN_PASSWORD?.trim() || !z.string().email().safeParse(env.OM_INIT_SUPERADMIN_EMAIL).success) {
    const prefix = environment === 'Production' ? 'OM_VERCEL_PRODUCTION' : 'OM_INIT'
    throw new Error(`Set ${prefix}_SUPERADMIN_EMAIL and ${prefix}_SUPERADMIN_PASSWORD before provisioning a fresh ${environment} database.`)
  }
  resolveInitSuperadminCredentials([], { ...env, NODE_ENV: 'production' })
}

export function vercelCredentialStore(cwd: string, target: Target, environment: Environment, home = process.platform === 'win32' ? homedir() : process.env.HOME || homedir()) {
  if (!/^team_[\w-]+$/.test(target.orgId) || !/^prj_[\w-]+$/.test(target.projectId)) throw new Error(`Invalid ${environment} credential target.`)
  const base = join(home, '.open-mercato')
  const root = join(base, `vercel-${environment.toLowerCase()}`)
  const directory = join(root, target.orgId)
  const path = join(directory, target.projectId + '.json')

  async function checkDirectories(create: boolean) {
    const app = await realpath(cwd)
    const resolvedDirectory = join(await realpath(home), '.open-mercato', `vercel-${environment.toLowerCase()}`, target.orgId)
    const suffix = relative(app, resolvedDirectory)
    if (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)) {
      throw new Error(`Keep ${environment} credentials outside the standalone source tree. Use an operator environment or a different checkout.`)
    }
    if (create) {
      for (let folder = resolvedDirectory; ; folder = dirname(folder)) {
        const git = await lstat(join(folder, '.git')).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
        if (git) throw new Error(`Keep ${environment} credentials outside Git repositories. Supply all four inputs from your secret manager.`)
        if (dirname(folder) === folder) break
      }
    }
    for (const folder of [base, root, directory]) {
      if (create) await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      const stat = await lstat(folder)
      if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & (folder === base ? 0o022 : 0o077)) !== 0))) {
        throw new Error(`Expected a private operator-owned ${environment} credentials directory at ${folder}.`)
      }
    }
  }

  async function read(): Promise<Values | undefined> {
    try {
      const stat = await lstat(path)
      await checkDirectories(false)
      if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
        throw new Error(`Expected a private operator-owned ${environment} credentials file at ${path}.`)
      }
      const result = record.safeParse(JSON.parse(await readFile(path, 'utf8')))
      if (!result.success) throw new Error()
      requireFreshInputs(result.data, environment)
      return result.data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new Error(`Could not safely read the ${environment} credentials at ${path}. Verify the file, ownership and permissions.`)
    }
  }

  async function provision(env: NodeJS.ProcessEnv, requestAdminEmail?: () => Promise<string>): Promise<Values> {
    if (!requestAdminEmail || names.every(name => env[name] !== undefined)) {
      requireFreshInputs(env, environment)
      return record.parse(env)
    }
    const candidate: Values = {
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY ?? randomBytes(32).toString('hex'),
      LOOKUP_HASH_PEPPER: env.LOOKUP_HASH_PEPPER ?? randomBytes(32).toString('hex'),
      OM_INIT_SUPERADMIN_EMAIL: env.OM_INIT_SUPERADMIN_EMAIL ?? (await requestAdminEmail()).trim(),
      OM_INIT_SUPERADMIN_PASSWORD: env.OM_INIT_SUPERADMIN_PASSWORD ?? 'Aa1!' + randomBytes(32).toString('base64url'),
    }
    requireFreshInputs(candidate, environment)
    await checkDirectories(true)
    const temporary = join(directory, randomBytes(16).toString('hex') + '.tmp')
    try {
      await writeFile(temporary, JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      await link(temporary, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const winner = await read()
      if (!winner || names.some(name => env[name] !== undefined && winner[name] !== env[name])) {
        throw new Error(`Concurrent ${environment} provisioning supplied different credentials. Check the existing credential file before retrying.`)
      }
      return winner
    } finally {
      await rm(temporary, { force: true })
    }
    console.log(`${environment} admin login and release keys saved to ${path}. Keep a private backup.`)
    return candidate
  }

  return { read, provision }
}

export function previewCredentialStore(cwd: string, target: Target, home?: string) {
  return vercelCredentialStore(cwd, target, 'Preview', home)
}
