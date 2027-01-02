import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { cp, copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
import { z } from 'zod'
import { previewCredentialStore, requireFreshInputs } from './preview-credentials'
import { checkVercelDatabaseIsolation, checkVercelPreviewQueueIsolation, verifyNeonPreviewBindings } from './production-config'
import { requiredVercelWorkerBindings, validateVercelWorkerBindings } from './queue-worker'
import { REDIS_CACHE_PROVIDER_ID } from './redis-cache'
import { fingerprintVercelSource } from './production-stage'
import { verifyDeploymentHealth } from './health'
import { neonProvisioning, pullProvisionedPreview } from './neon-provisioning'
import { ensureFirstProduction } from './first-production'
import { prepareVercelBuildProfile, readNeonProvisioningRegion } from './build-profile'
import { resolveNeonDatabasePair, runVercelPreviewRelease } from './release'

export type ProjectLink = { orgId: string; projectId: string; projectName?: string }
type Options = {
  cwd: string
  scope: string
  project: string
  link?: ProjectLink
  requestAdminEmail?: () => Promise<string>
  expectedNeonEndpointId?: string
  approveFirstProduction?: (link: ProjectLink) => Promise<boolean>
  withWorker?: boolean
  checkProductionIsolation?: boolean
  allowProtectionBypass?: boolean
  approveProtectionBypass?: (url: URL) => Promise<boolean>
}

type Run = (command: string, args: string[], cwd: string, input?: string, signal?: AbortSignal) => Promise<string>

export const run: Run = (command, args, cwd, input, signal) => new Promise((resolve, reject) => {
  const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CONFIG_HOME',
    'COREPACK_HOME', ...(command === 'vercel' ? ['VERCEL_TOKEN'] : [])]
    .flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []))
  const child = spawn(command, args, { cwd, signal, killSignal: 'SIGKILL', env: { ...env, CI: '1', ...(command === 'corepack' ? { NODE_ENV: 'production' } : {}) }, stdio: 'pipe' })
  const chunks: Buffer[] = []
  let size = 0
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size <= 32 * 1024 * 1024) chunks.push(chunk)
    else child.kill()
  })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  child.once('error', () => reject(new Error(signal?.aborted
    ? `${command} ${args[0]} timed out.`
    : `Could not start ${command}. Install it and check PATH.`)))
  child.once('close', (code) => {
    if (code === 0 && size <= 32 * 1024 * 1024) resolve(Buffer.concat(chunks).toString())
    else if (command === 'corepack' && args[1] === 'install' && Buffer.concat(chunks).includes('YN0028')) {
      reject(new Error('The standalone yarn.lock does not match package.json. Run yarn install in your app and retry the deployment.'))
    } else reject(new Error(`${command} ${args[0]} failed. Check the command, credentials and provider dashboard.`))
  })
})

const privatePart = /^(?:\.git|\.vercel|node_modules|\.next|\.mercato|\.turbo|\.npmrc(?:\..*)?|\.aws|\.ssh|\.env(?:\..*)?|.*\.env|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519))$/
const runtimeRoots = new Set(['storage', 'data', 'coverage', 'dist', 'build', 'test-results', 'playwright-report'])

export async function copyPreviewSource(cwd: string, scratch: string, app: string) {
  const sourceRoot = await realpath(cwd)
  const gitDir = join(scratch, 'index.git')
  await run('git', ['init', '--bare', '--quiet', gitDir], cwd)
  const untracked = [`--git-dir=${gitDir}`, `--work-tree=${cwd}`, 'ls-files', '--others', '-z', '--exclude=node_modules/', '--exclude=.git/']
  let args
  try {
    await run('git', ['rev-parse', '--show-toplevel'], cwd)
    args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.']
  } catch {
    args = [...untracked, '--exclude-standard']
  }
  const names = new Set((await run('git', args, cwd)).split('\0').filter(Boolean))
  const ignorePath = join(cwd, '.vercelignore')
  const ignoreStat = await lstat(ignorePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (ignoreStat && !ignoreStat.isFile()) throw new Error('Expected a regular .vercelignore file.')
  const upload = ignoreStat ? new Set((await run('git', [...untracked, `--exclude-from=${ignorePath}`], cwd)).split('\0')) : undefined
  for (const name of names) {
    const parts = name.split('/')
    if (runtimeRoots.has(parts[0]) || parts.some(part => privatePart.test(part)) || (upload && !upload.has(name))) continue
    const source = join(cwd, name)
    const stat = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!stat) continue
    if (!stat.isFile() || await realpath(source) !== join(sourceRoot, name)) {
      throw new Error(`Vercel preview source must contain regular files within the app: ${name}.`)
    }
    const dest = join(app, name)
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(source, dest)
  }
}

export async function stageSource(cwd: string, scratch: string, app: string, expectedDigest?: string, withWorker = false) {
  const upload = join(scratch, 'upload')
  await mkdir(upload)
  await copyPreviewSource(cwd, scratch, upload)
  await prepareVercelBuildProfile(upload, withWorker)
  const digest = await fingerprintVercelSource(upload)
  if (expectedDigest !== undefined && digest !== expectedDigest) throw new Error('Local standalone source differs from the verified Preview. Restore the matching revision before promotion.')
  await cp(upload, app, { recursive: true })
  await run('corepack', ['yarn', 'install', '--immutable'], app)
  await run('corepack', ['yarn', 'generate'], app)
  await run('corepack', ['yarn', 'next', 'typegen'], app)
  await run('corepack', ['yarn', 'typecheck'], app)
  return digest
}

export async function saveLink(cwd: string, project: ProjectLink) {
  const dir = join(cwd, '.vercel')
  await mkdir(dir, { recursive: true })
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected .vercel to be a directory in the app.')
  const path = join(dir, 'project.json')
  const tmp = join(dir, `.project-${randomBytes(8).toString('hex')}.tmp`)
  await writeFile(tmp, JSON.stringify(project) + '\n', { mode: 0o600, flag: 'wx' })
  try {
    await link(tmp, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const saved = JSON.parse(await readFile(path, 'utf8'))
    if (saved.orgId !== project.orgId || saved.projectId !== project.projectId) throw new Error('The local Vercel project link changed. Check the selected project.')
  } finally {
    await rm(tmp, { force: true })
  }
}

const endpointRecordName = 'mercato-preview.json'
const endpointRecord = z.object({
  orgId: z.string(), projectId: z.string(), endpointId: z.string().regex(/^ep-[a-z0-9]+(?:-[a-z0-9]+)+$/),
})

async function readVerifiedEndpoint(cwd: string, selected: ProjectLink): Promise<string | undefined> {
  const contents = await readFile(join(cwd, '.vercel', endpointRecordName), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!contents) return undefined
  try {
    const saved = endpointRecord.parse(JSON.parse(contents))
    if (saved.orgId === selected.orgId && saved.projectId === selected.projectId) return saved.endpointId
  } catch {
    return undefined
  }
  return undefined
}

async function saveVerifiedEndpoint(cwd: string, selected: ProjectLink, endpointId: string) {
  const path = join(cwd, '.vercel', endpointRecordName)
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmp, JSON.stringify({ orgId: selected.orgId, projectId: selected.projectId, endpointId }) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

const teamSchema = z.object({ id: z.string().regex(/^team_[\w-]+$/), slug: z.string() })
const projectSchema = z.object({ id: z.string().regex(/^prj_[\w-]+$/), name: z.string(), accountId: z.string() })
const deploymentSchema = z.object({
  url: z.string(), readyState: z.literal('READY'), target: z.literal('preview').nullable(), environment: z.literal('preview').optional(),
}).refine(value => value.target === 'preview' || value.environment === 'preview')
const resourceSchema = z.object({ id: z.string().min(1), name: z.string(), projects: z.array(z.string()).optional() })
const variablesSchema = z.object({ envs: z.array(z.object({ key: z.string(), type: z.string().optional(), gitBranch: z.string().nullish(), target: z.array(z.string()).optional(), customEnvironmentIds: z.array(z.string()).nullish() })) })
const databaseKeys = ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_PRISMA_URL', 'PGHOST', 'PGHOST_UNPOOLED']
const stableKeys = ['JWT_SECRET', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER'] as const

const keyFingerprintVariable = 'OM_VERCEL_PREVIEW_KEYS_SHA256'

function keyFingerprint(values: Readonly<Record<string, string | undefined>>) {
  return createHash('sha256').update(JSON.stringify([values.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, values.LOOKUP_HASH_PEPPER])).digest('hex')
}

function verifyKeyFingerprint(recorded: string | undefined, values: Readonly<Record<string, string | undefined>>) {
  if (recorded !== keyFingerprint(values)) {
    throw new Error('The Preview encryption key or lookup pepper differs from the original provisioning values. Restore them from your secret manager before retrying.')
  }
}

function json<S extends z.ZodType>(schema: S, text: string, label: string): z.output<S> {
  try {
    return schema.parse(JSON.parse(text))
  } catch {
    throw new Error(`Unexpected ${label} response from Vercel.`)
  }
}

function endpoint(dsn: string | undefined) {
  try {
    const url = new URL(dsn ?? '')
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) return undefined
    return /^(ep-[a-z0-9-]+?)(?:-pooler)?\.[a-z0-9.-]+\.neon\.tech$/i.exec(url.hostname)?.[1]
  } catch {
    return undefined
  }
}

export function previewUrl(input: string): URL {
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app\/?$/.test(input)) {
    throw new Error('Expected the immutable HTTPS Vercel Preview URL without a path, query or fragment.')
  }
  return new URL(input)
}

const previewLookupSchema = z.object({
  meta: z.object({ omSourceDigest: z.string().optional(), omPreviewEndpoint: z.string().optional() }).nullish(),
  id: z.string().regex(/^dpl_[\w-]+$/), url: z.string(), ownerId: z.string(), projectId: z.string(),
  readyState: z.literal('READY'), target: z.literal('preview').nullable(),
  environment: z.literal('preview').optional(), customEnvironmentId: z.null().optional(), customEnvironment: z.null().optional(),
})

export async function inspectHealthyPreview(
  cwd: string, link: ProjectLink, input: string, allowProtectionBypass: boolean,
  dependencies = { run, fetch: globalThis.fetch },
  approveProtectionBypass?: (url: URL) => Promise<boolean>,
) {
  const url = previewUrl(input)
  if (!/^team_[\w-]+$/.test(link.orgId) || !/^prj_[\w-]+$/.test(link.projectId)) {
    throw new Error('Expected a Vercel team and project ID in .vercel/project.json.')
  }
  const path = `/v13/deployments/${url.hostname}?teamId=${link.orgId}`
  const deployment = json(previewLookupSchema, await dependencies.run('vercel', ['api', path, '--scope', link.orgId], cwd), 'ready Preview deployment')
  if (deployment.ownerId !== link.orgId || deployment.projectId !== link.projectId || deployment.url !== url.hostname) {
    throw new Error('Supply the immutable Preview deployment URL belonging to the linked team and project.')
  }
  await verifyDeploymentHealth({ url, scope: link.orgId, cwd, allowProtectionBypass, approveProtectionBypass }, dependencies)
  return { ...deployment, url: url.origin }
}

export async function verifyLinkedVercelPreview(
  cwd: string, link: ProjectLink, input: string, allowProtectionBypass: boolean, dependencies = { run, fetch: globalThis.fetch },
) {
  return (await inspectHealthyPreview(cwd, link, input, allowProtectionBypass, dependencies)).url
}

export async function runVercelPreview(options: Options, dependencies = {
  run, stageSource, release: runVercelPreviewRelease, fetch: globalThis.fetch,
}) {
  const { cwd, scope, project: requested } = options
  if (![scope, requested].every((value) => /^[\w][\w-]*$/.test(value))) throw new Error('Select an explicit Vercel scope and project.')
  const scratch = await mkdtemp(join(tmpdir(), 'mercato-vercel-'))
  const app = join(scratch, 'app')
  const control = join(scratch, 'provider')
  const vc = (args: string[], input?: string, signal?: AbortSignal) => dependencies.run('vercel', [...args, '--scope', scope], control, input, signal)
  const projectPath = (orgId: string) => `/v9/projects?teamId=${encodeURIComponent(orgId)}&search=${encodeURIComponent(requested)}&limit=100`
  try {
    console.log('Preparing and type-checking the standalone Preview source…')
    await mkdir(app)
    await mkdir(control)
    const digest = await dependencies.stageSource(cwd, scratch, app, undefined, options.withWorker)
    console.log('Resolving the Vercel team, project and Neon Preview bindings…')
    const team = json(teamSchema, await vc(['api', `/v2/teams/${scope}`]), 'team')
    if (![team.id, team.slug].includes(scope) || (options.link && options.link.orgId !== team.id)) throw new Error('The selected team differs from the Vercel project link.')
    let project
    if (options.link || requested.startsWith('prj_')) {
      project = json(projectSchema, await vc(['api', `/v9/projects/${options.link?.projectId ?? requested}?teamId=${team.id}`]), 'project')
    } else {
      const listing = json(z.object({ projects: z.array(projectSchema), pagination: z.object({ next: z.number().nullable() }).optional() }),
        await vc(['api', projectPath(team.id)]), 'project listing')
      project = listing.projects.find((item) => item.name === requested)
      if (!project) {
        if (listing.pagination?.next) throw new Error('Project search is ambiguous. Supply the existing Vercel project ID.')
        if (options.expectedNeonEndpointId) throw new Error('The requested project does not exist. Verify the project linked to the existing Neon endpoint.')
        if (!options.requestAdminEmail) requireFreshInputs(process.env)
        project = json(projectSchema, await vc(['api', `/v11/projects?teamId=${team.id}`, '-X', 'POST', '--input', '-'],
          JSON.stringify({ name: requested, framework: 'nextjs' })), 'created project')
      }
    }
    if (project.accountId !== team.id || ![project.id, project.name].includes(requested) || (options.link && options.link.projectId !== project.id)) {
      throw new Error('Vercel project ownership or identity does not match the requested target.')
    }
    const selected = { orgId: team.id, projectId: project.id, projectName: project.name }
    const confirmedEndpoint = options.expectedNeonEndpointId ?? (options.link ? await readVerifiedEndpoint(cwd, selected) : undefined)
    await saveLink(cwd, selected)
    const upload = join(scratch, 'upload')
    await saveLink(upload, selected)
    await saveLink(app, selected)
    await saveLink(control, selected)

    await ensureFirstProduction(scratch, cwd, selected, team.slug, dependencies.run, options.approveFirstProduction)

    const inventory = async (target: string) => json(variablesSchema,
      await vc(['env', 'ls', '--environment', target, '--json']), 'environment inventory').envs
    const pull = async (target: string, signal?: AbortSignal) => {
      const path = join(scratch, `${target}.env`)
      try {
        await vc(['env', 'pull', path, '--environment', target, '--yes'], undefined, signal)
        return parseEnv(await readFile(path, 'utf8'))
      } finally {
        await rm(path, { force: true })
      }
    }
    const records = await inventory('preview')
    const keys = new Set(records.map(({ key }) => key))
    if (records.some(({ gitBranch }) => gitBranch)) throw new Error('Branch-specific Preview bindings exist. Use a dedicated preview project with unambiguous environment bindings.')
    const production = await inventory('production')
    if (production.some(({ key }) => databaseKeys.includes(key))) {
      if (!options.checkProductionIsolation || !confirmedEndpoint || !keys.has('DATABASE_URL')) {
        throw new Error('Production database bindings exist. Use a dedicated Preview project or confirm the existing Preview endpoint and pass --check-production-isolation to authorize checking the database bindings.')
      }
      const bindings = await checkVercelDatabaseIsolation({ cwd: control, ...selected }, dependencies.run)
      if (bindings.previewEndpoint !== confirmedEndpoint) throw new Error('The confirmed Preview endpoint differs from the isolated database binding.')
    }
    const store = previewCredentialStore(cwd, selected)
    const saved = await store.read()
    const operator: NodeJS.ProcessEnv = { ...saved, ...process.env }
    const neon = neonProvisioning(cwd, selected)
    let provisioning = await neon.pending()
    const listNeon = async () => json(z.object({ resources: z.array(resourceSchema) }),
      await vc(['integration', 'list', '--all', '--integration', 'neon', '--json']), 'Neon resource listing').resources
    const needsDatabase = !databaseKeys.some((key) => keys.has(key))
    if (needsDatabase) {
      const resources = await listNeon()
      const matches = resources.filter((resource) => resource.name === neon.name)
      if (matches.length > 1 || resources.some((resource) => resource.projects?.includes(project.name))) {
        throw new Error('A Neon resource already exists for this project without usable Preview bindings. Check its Preview connection before retrying.')
      }
      if (matches.length) {
        throw new Error('A matching Neon resource already exists. Verify its ownership and connect it to Preview before retrying.')
      }
      if (confirmedEndpoint) throw new Error('Connect the existing Neon database to Preview before deploying.')
      const region = await readNeonProvisioningRegion(upload)
      if (saved && Object.entries(saved).some(([name, value]) => operator[name] !== value)) {
        throw new Error('The operator inputs differ from the saved Preview credentials. Restore the original values before retrying provisioning.')
      }
      if (keys.has(keyFingerprintVariable) || keys.has('TENANT_DATA_ENCRYPTION_FALLBACK_KEY') || keys.has('LOOKUP_HASH_PEPPER')) {
        requireFreshInputs(operator)
      } else {
        Object.assign(operator, await store.provision(operator, options.requestAdminEmail))
      }
      if (keys.has(keyFingerprintVariable)) {
        verifyKeyFingerprint((await pull('preview'))[keyFingerprintVariable], operator)
      } else {
        if (keys.has('TENANT_DATA_ENCRYPTION_FALLBACK_KEY') || keys.has('LOOKUP_HASH_PEPPER')) {
          throw new Error('This unbound project already contains encryption settings without a provisioning fingerprint. Reconcile its keys and connect the intended database manually before retrying.')
        }
        await vc(['env', 'add', keyFingerprintVariable, '--environment', 'preview', '--no-sensitive', '--yes'], keyFingerprint(operator))
        keys.add(keyFingerprintVariable)
      }
      for (const key of stableKeys) {
        if (keys.has(key)) continue
        const secret = key === 'JWT_SECRET' ? randomBytes(32).toString('hex') : operator[key]
        await vc(['env', 'add', key, '--environment', 'preview', '--sensitive', '--yes'], secret)
        keys.add(key)
      }
      if (!provisioning) await neon.begin()
      provisioning = true
      try {
        await vc(['integration', 'add', 'neon', '--name', neon.name, '--billing-plan', 'free_v3', '--meta', `region=${region}`, '--meta', 'auth=false', '--environment', 'preview', '--no-env-pull', '--json'])
      } catch {
        throw new Error('Neon free Preview provisioning did not complete. Check the team’s Neon Marketplace installation, accept any pending terms at https://vercel.com/marketplace/neon, verify the resource and its Preview connection, then retry.')
      }
    }
    const runtimeEnv = needsDatabase ? await pullProvisionedPreview(signal => pull('preview', signal)) : await pull('preview')
    if (keys.has('CACHE_PROVIDER') && !runtimeEnv.CACHE_PROVIDER?.trim()) {
      throw new Error('The Preview release needs a readable CACHE_PROVIDER selection.')
    }
    if (runtimeEnv.CACHE_PROVIDER?.trim() === REDIS_CACHE_PROVIDER_ID) {
      for (const key of ['CACHE_PROVIDER', 'CACHE_PROVIDER_NAMESPACE', 'REDIS_URL']) {
        const matches = records.filter(record => record.key === key)
        if (matches.length !== 1 || matches[0].target?.length !== 1 || matches[0].target[0] !== 'preview' || matches[0].customEnvironmentIds?.length) {
          throw new Error(`Configure one dedicated Preview binding for ${key} before deploying the Redis cache provider.`)
        }
        if (key === 'REDIS_URL' && matches[0].type !== 'encrypted') {
          throw new Error('Configure REDIS_URL as a readable, encrypted Preview secret for the Redis cache preflight.')
        }
      }
    }
    if (options.withWorker) {
      validateVercelWorkerBindings(runtimeEnv)
      if (production.some(record => record.key === 'QUEUE_REDIS_URL')) {
        if (!options.checkProductionIsolation) throw new Error('Pass --check-production-isolation to verify the dedicated Production queue binding.')
        await checkVercelPreviewQueueIsolation({ cwd: control, ...selected }, dependencies.run, runtimeEnv.QUEUE_REDIS_URL!)
      }
      for (const key of requiredVercelWorkerBindings) {
        const matches = records.filter(record => record.key === key)
        if (matches.length !== 1 || matches[0].target?.length !== 1 || matches[0].target[0] !== 'preview' || matches[0].customEnvironmentIds?.length) {
          throw new Error(`Configure one dedicated Preview binding for ${key} before deploying the Vercel worker.`)
        }
        if (key === 'QUEUE_REDIS_URL' && matches[0].type !== 'encrypted') {
          throw new Error('Configure QUEUE_REDIS_URL as a readable, encrypted Preview secret for the Vercel worker.')
        }
      }
      for (const key of ['NEXT_PUBLIC_QUEUE_STRATEGY', 'QUEUE_ROUTES']) {
        if (keys.has(key) && !runtimeEnv[key]) throw new Error(`Configure a readable ${key} for the Vercel worker or remove the binding.`)
      }
    }
    const databaseUrl = runtimeEnv.DATABASE_URL
    const directDatabaseUrl = runtimeEnv.DATABASE_URL_UNPOOLED || runtimeEnv.POSTGRES_URL_NON_POOLING
    const dbEndpoint = endpoint(directDatabaseUrl)
    if (dbEndpoint) console.log(`Preview Neon endpoint: ${dbEndpoint}`)
    const expected = confirmedEndpoint ?? (provisioning ? dbEndpoint : undefined)
    if (!expected || expected !== dbEndpoint || endpoint(databaseUrl) !== expected || !databaseUrl || !directDatabaseUrl) {
      throw new Error('Verify the dedicated Neon Preview endpoint and both connection bindings. Supply its ep- ID with --existing-neon-endpoint for existing databases.')
    }
    for (const key of stableKeys) {
      if (!keys.has(key)) {
        throw new Error(`Existing preview lacks ${key}. Restore its stable value in Vercel before retrying.`)
      } else if (!runtimeEnv[key] || /^(?:\[sensitive\]|\[redacted\]|\*+)$/i.test(runtimeEnv[key].trim())) {
        if (key === 'JWT_SECRET') {
          delete runtimeEnv[key]
          continue
        }
        const value = operator[key]
        if (!value) throw new Error(`Set the exact existing masked Preview value for ${key} in the operator environment before release.`)
        runtimeEnv[key] = value
      }
    }
    if (keys.has(keyFingerprintVariable)) verifyKeyFingerprint(runtimeEnv[keyFingerprintVariable], runtimeEnv)
    if (provisioning) {
      const linked = (await listNeon()).filter(resource => resource.name === neon.name)
      if (linked.length !== 1 || linked[0].projects?.length !== 1 || linked[0].projects[0] !== project.name) {
        throw new Error('Neon provisioning did not confirm the requested project connection.')
      }
      const directKey = runtimeEnv.DATABASE_URL_UNPOOLED ? 'DATABASE_URL_UNPOOLED' : 'POSTGRES_URL_NON_POOLING'
      await verifyNeonPreviewBindings({ cwd: control, ...selected }, dependencies.run, linked[0].id, {
        DATABASE_URL: databaseUrl, [directKey]: directDatabaseUrl,
      })
      resolveNeonDatabasePair(databaseUrl, directDatabaseUrl)
      await saveVerifiedEndpoint(cwd, selected, expected)
      await neon.clear()
    }
    for (const key of ['OM_INIT_SUPERADMIN_PASSWORD', 'OM_INIT_SUPERADMIN_EMAIL']) {
      if (operator[key]) runtimeEnv[key] = operator[key]
    }
    console.log('Initializing or migrating the confirmed Preview database under its release lock…')
    await dependencies.release({ cwd: app, databaseUrl, directDatabaseUrl, runtimeEnv, expectedNeonEndpointId: expected, withWorker: options.withWorker })
    console.log('Building and deploying the verified source to Vercel Preview…')
    const response = await dependencies.run('vercel', ['deploy', '--scope', scope, '--environment', 'preview', '--project', project.id, '--yes', '--json', '--build-env', 'OM_TYPES_VERIFIED=1', '--meta', `omSourceDigest=${digest}`, '--meta', `omPreviewEndpoint=${expected}`], upload)
    const deployed = json(z.union([z.object({ deployment: deploymentSchema }).transform(value => value.deployment), deploymentSchema]), response, 'deployment')
    const url = previewUrl(deployed.url)
    console.log(`Checking the deployed Preview health endpoint at ${url.origin}…`)
    try {
      await verifyDeploymentHealth({ url, scope, cwd: app, allowProtectionBypass: options.allowProtectionBypass === true, approveProtectionBypass: options.approveProtectionBypass }, dependencies)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Preview health verification failed.'
      const bypass = options.allowProtectionBypass ? ' --allow-protection-bypass' : ''
      throw new Error(`${message}\nVerify this deployment again: mercato deploy vercel --verify ${url.origin}${bypass}`)
    }
    await saveVerifiedEndpoint(cwd, selected, expected)
    return { url: url.origin, ...selected }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
