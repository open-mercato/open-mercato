import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { detectDocker, parseComposePsOutput, runCaptureSync, runCompose, runStreaming } from './compose.mjs'
import { captureInterceptionCas, findVendorCaBundles, harvestWindowsStoreCas, hostTrustEnv, probeTlsInterception, provisionDockerCerts, provisionRancherDesktopCa, summarizeProbeResults, writeCaBundle } from './certs.mjs'
import { loadCompanyConfig, resolveCompanyCertBundles } from './company.mjs'
import { CAPTURED_CA_BUNDLE, DEFAULT_OPENCODE_BASE_IMAGE, OPENCODE_SERVICE_IMAGE, STARTER_STATE_DIR, resolveStackPorts } from './constants.mjs'
import { checkBuildToolchain, checkContainerRuntime, checkGit, checkNodeVersion, checkWsl2, detectHostGateway } from './doctor.mjs'
import { ensureEnvFiles } from './env-setup.mjs'
import { extractInitSummaryLines } from './init-summary.mjs'
import { addEnvValue, readEnvValue } from './env-file.mjs'
import { describeInfraProblem, startInfra } from './infra.mjs'
import { configureServiceMode } from './service-modes.mjs'
import { assertDatabaseWriteAllowed } from './database-write-guard.mjs'
import { assertEncryptionCompatible } from './encryption-preflight.mjs'
import { fillFreshInstallEncryptionKey } from './fresh-install-encryption-key.mjs'
import { WITHOUT_DOCKER_GUIDE_URL, findUnhealthyServices, requestExistingServicesConsent } from './infra-preflight.mjs'
import { ensureLlmProvider } from './providers.mjs'
import { verifyServiceConnections } from './service-connections.mjs'
import { createSetupLogs } from './setup-logs.mjs'
import { color, createSpinner, formatDuration, guideBox, statusLine, stepHeader } from './ui.mjs'

const INIT_OUTPUT_TAIL = 256 * 1024
const OPENCODE_RECONCILE_PENDING = 'opencode-reconcile.pending'
const LOGIN_DEMO_ENV_KEYS = ['OM_LOGIN_DEMO_ACCOUNTS', 'OM_LOGIN_DEMO_TENANT_ID', 'OM_LOGIN_DEMO_ORGANIZATION_ID']

// The idempotent convergence pipeline behind `up`. Every step follows the same
// contract so re-running is always safe and always cheap when nothing changed:
//   check(ctx)  -> { ok, detail }        did reality already match the goal?
//   apply(ctx)  -> void (throws on fail) converge; must be a no-op on re-run
//   guide(ctx)  -> string[]              printed when the step cannot self-fix
// A step without apply() is detect-and-guide only (per policy: WSL2 and the
// container runtime are proposed, never installed by us).

export class StepBlocked extends Error {
  constructor(stepId, guide) {
    super(`step blocked: ${stepId}`)
    this.stepId = stepId
    this.guide = guide
  }
}

function stateFile(repoRoot, name) {
  return path.join(repoRoot, STARTER_STATE_DIR, name)
}

function readState(repoRoot, name) {
  try {
    return fs.readFileSync(stateFile(repoRoot, name), 'utf8').trim()
  } catch {
    return null
  }
}

function writeState(repoRoot, name, value) {
  fs.mkdirSync(path.join(repoRoot, STARTER_STATE_DIR), { recursive: true })
  fs.writeFileSync(stateFile(repoRoot, name), `${value}\n`)
}

function hashFiles(repoRoot, files) {
  const hash = crypto.createHash('sha256')
  for (const file of files) {
    const filePath = path.join(repoRoot, file)
    hash.update(file)
    hash.update(fs.existsSync(filePath) ? fs.readFileSync(filePath) : Buffer.alloc(0))
  }
  return hash.digest('hex')
}

// Fingerprint of every module's Migration*.ts files (name + size, sorted).
// Snapshot dot-files are excluded on purpose: they change alongside schema
// work without requiring `db:migrate`. A stable fingerprint + the initialized
// marker means the database step can skip entirely instead of paying a full
// `yarn db:migrate` no-op on every start.
function walkMigrationModules(repoRoot) {
  const moduleRoots = []
  for (const base of ['packages', path.join('external', 'official-modules', 'packages')]) {
    const baseDir = path.join(repoRoot, base)
    let entries = []
    try {
      entries = fs.readdirSync(baseDir)
    } catch {
      continue
    }
    for (const entry of entries) moduleRoots.push(path.join(baseDir, entry, 'src', 'modules'))
  }
  moduleRoots.push(path.join(repoRoot, 'apps', 'mercato', 'src', 'modules'))
  const modulesWithMigrations = new Map()
  for (const modulesDir of moduleRoots) {
    let modules = []
    try {
      modules = fs.readdirSync(modulesDir)
    } catch {
      continue
    }
    for (const moduleName of modules) {
      const migrationsDir = path.join(modulesDir, moduleName, 'migrations')
      let migrationFiles = []
      try {
        migrationFiles = fs.readdirSync(migrationsDir)
      } catch {
        continue
      }
      for (const file of migrationFiles) {
        if (!file.startsWith('Migration')) continue
        let size = 0
        try {
          size = fs.statSync(path.join(migrationsDir, file)).size
        } catch {
          size = 0
        }
        const files = modulesWithMigrations.get(moduleName) ?? []
        files.push(`${path.relative(repoRoot, path.join(migrationsDir, file))}:${size}`)
        modulesWithMigrations.set(moduleName, files)
      }
    }
  }
  return modulesWithMigrations
}

function listMigrationFiles(repoRoot) {
  return [...walkMigrationModules(repoRoot).values()].flat().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function listMigrationModules(repoRoot) {
  return new Set(walkMigrationModules(repoRoot).keys())
}

export function migrationsFingerprint(repoRoot) {
  return crypto.createHash('sha256').update(listMigrationFiles(repoRoot).join('\n')).digest('hex')
}

// Host-side markers can lie: `db:migrate` may have run against a stale module
// registry (skipping a module's migrations entirely), or the postgres volume
// may have been recreated since the marker was written. Ask the database which
// modules actually have migration bookkeeping (MikroORM keeps one
// mikro_orm_migrations_<module> table per module) so the database step
// converges on reality instead of on its own notes. Returns null when the
// probe cannot run (postgres not up yet, compose unavailable) — callers fall
// back to marker-only behavior.
export function readAppliedMigrationModules(ctx, { runComposeImpl = runCompose } = {}) {
  if (ctx.flags?.noInfra) return null
  const dbUrl = readEnvValue(path.join(ctx.repoRoot, 'apps', 'mercato', '.env'), 'DATABASE_URL') ?? ''
  const dbName = dbUrl.split('/').pop()?.split('?')[0]?.trim() || 'open-mercato'
  let result
  try {
    result = runComposeImpl(ctx.repoRoot, [
      'exec', '-T', 'postgres',
      'psql', '-U', 'postgres', '-d', dbName, '-t', '-A', '-c',
      "select table_name from information_schema.tables where table_schema='public' and table_name like 'mikro_orm_migrations%'",
    ], { stdio: 'pipe' })
  } catch {
    return null
  }
  if (result.status !== 0) return null
  return new Set(
    String(result.stdout ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((tableName) => tableName.replace(/^mikro_orm_migrations_?/, ''))
      .filter(Boolean),
  )
}

// The compose healthcheck (pg_isready) never authenticates, so an existing
// data volume whose password no longer matches the env files still reports
// healthy — the volume keeps the password it was initialized with, and the
// run would only die later inside `yarn db:migrate` with a raw FATAL.
//
// The postgres image trusts loopback (pg_hba: `host all all 127.0.0.1/32
// trust`) and only demands a password via the catch-all
// `host all all all scram-sha-256` rule — i.e. for NON-loopback source
// addresses. The app hits that rule because it arrives from the docker
// gateway, so the probe must too: connect to the container's OWN routable IP
// (hostname -i), not 127.0.0.1, or the check trusts every password. User and
// password go through `-e` env vars (libpq reads PGUSER/PGPASSWORD) so they
// never enter the shell string — no injection even with `'`/`$` in a value.
// Returns 'ok', 'auth-failed', or null when no verdict is possible (URL
// unparsable, compose unavailable, postgres not managed here).
export function probePostgresCredentials(ctx, { runComposeImpl = runCompose } = {}) {
  if (ctx.flags?.noInfra) return null
  const dbUrl = readEnvValue(path.join(ctx.repoRoot, 'apps', 'mercato', '.env'), 'DATABASE_URL') ?? ''
  let parsed
  try {
    parsed = new URL(dbUrl)
  } catch {
    return null
  }
  const user = decodeURIComponent(parsed.username || 'postgres')
  const password = decodeURIComponent(parsed.password || 'postgres')
  let result
  try {
    result = runComposeImpl(ctx.repoRoot, [
      'exec', '-T', '-e', `PGPASSWORD=${password}`, '-e', `PGUSER=${user}`, 'postgres',
      'sh', '-c', `exec psql -h "$(hostname -i | awk '{print $1}')" -d postgres -t -A -c 'select 1'`,
    ], { stdio: 'pipe' })
  } catch {
    return null
  }
  if (result.status === 0) return 'ok'
  const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
  return /password authentication failed|role ".*" does not exist/i.test(output) ? 'auth-failed' : null
}

// Distinguishes "the data volume already carries a seeded database" from a
// genuinely empty one. `yarn initialize` hard-aborts when it finds existing
// users, so on a re-clone (fresh .mercato markers, old postgres volume) the
// database step must adopt the volume instead of trying to seed it. Queries
// over the trust-auth socket (no password needed) and guards the users table
// existence in one round trip. Returns true (seeded), false (empty/no table),
// or null when the probe cannot run.
export function databaseIsInitialized(ctx, { runComposeImpl = runCompose } = {}) {
  if (ctx.flags?.noInfra) return null
  const dbUrl = readEnvValue(path.join(ctx.repoRoot, 'apps', 'mercato', '.env'), 'DATABASE_URL') ?? ''
  const dbName = dbUrl.split('/').pop()?.split('?')[0]?.trim() || 'open-mercato'
  let result
  try {
    result = runComposeImpl(ctx.repoRoot, [
      'exec', '-T', 'postgres',
      'psql', '-U', 'postgres', '-d', dbName, '-t', '-A', '-c',
      "select case when to_regclass('public.users') is null then -1 else (select count(*) from users) end",
    ], { stdio: 'pipe' })
  } catch {
    return null
  }
  if (result.status !== 0) return null
  const value = Number.parseInt(String(result.stdout ?? '').trim(), 10)
  if (!Number.isFinite(value) || value < 0) return false
  return value > 0
}

// `--clean` support: drop the convergence markers (install/build/migrations)
// so the next `up` re-runs those steps. Keeps the remembered mode AND the
// db-initialized markers — --clean does not touch data, and `yarn initialize`
// hard-aborts when it finds existing users; wiping THAT state is `reset`'s job.
export function clearConvergenceState(repoRoot) {
  const stateDir = path.join(repoRoot, STARTER_STATE_DIR)
  let entries = []
  try {
    entries = fs.readdirSync(stateDir)
  } catch {
    return []
  }
  const cleared = []
  for (const entry of entries) {
    if (entry === 'mode' || entry.startsWith('db-initialized-')) continue
    fs.rmSync(path.join(stateDir, entry), { force: true })
    cleared.push(entry)
  }
  return cleared
}

// On managed Windows machines Node often lives in Program Files where
// `corepack enable` cannot write the yarn shim without admin; corepack itself
// still runs the project-pinned yarn. Callers switch via ctx.yarnViaCorepack.
export function yarnInvocation(ctx, args) {
  return ctx.yarnViaCorepack
    ? { command: 'corepack', args: ['yarn', ...args] }
    : { command: 'yarn', args }
}

async function runYarn(ctx, args) {
  const invocation = yarnInvocation(ctx, args)
  const status = await (ctx.runStreamingImpl ?? runStreaming)(invocation.command, invocation.args, { cwd: ctx.repoRoot, env: ctx.env, logs: ctx.logs, exitOnSignal: ctx.flags?.serviceMode !== 'ephemeral' })
  if (status !== 0) {
    throw new Error(`yarn ${args.join(' ')} failed (exit ${status}) — fix the error above and re-run; completed steps are skipped.`)
  }
}

// ── Steps ────────────────────────────────────────────────────────────────────

export const prerequisitesStep = {
  id: 'prerequisites',
  expectation: 'instant (activates yarn via corepack when missing)',
  title: 'Toolchain (Node 24, yarn, git)',
  async check(ctx) {
    const node = checkNodeVersion()
    const git = checkGit()
    const yarnRun = runCaptureSync('yarn', ['--version'])
    const yarnOk = !yarnRun.error && yarnRun.status === 0
    if (node.level === 'fail' || git.level === 'fail') {
      const blockers = [node, git].filter((entry) => entry.level === 'fail')
      throw new StepBlocked(this.id, blockers.flatMap((entry) => [`${entry.title}: ${entry.detail}`, ...entry.guide]))
    }
    ctx.hasYarn = yarnOk
    return { ok: yarnOk, detail: yarnOk ? `node v${process.versions.node}, yarn ${String(yarnRun.stdout).trim()}` : 'yarn missing — activating via corepack' }
  },
  async apply(ctx) {
    // Node exists (we are running on it), so yarn is ours to install: enable
    // corepack and activate the exact version pinned in package.json.
    const spec = JSON.parse(fs.readFileSync(path.join(ctx.repoRoot, 'package.json'), 'utf8')).packageManager.split('+')[0]
    const enable = await runStreaming('corepack', ['enable'], { cwd: ctx.repoRoot, env: ctx.env, logs: ctx.logs })
    if (enable !== 0) ctx.log('❗ corepack enable failed (PATH not writable?) — falling back to running yarn through corepack.')
    const prepare = await runStreaming('corepack', ['prepare', spec, '--activate'], { cwd: ctx.repoRoot, env: ctx.env, logs: ctx.logs })
    if (prepare !== 0) {
      throw new Error(`corepack prepare ${spec} failed. Behind a corporate proxy? Set HTTPS_PROXY and re-run — the starter provisions the corporate CA automatically in the next step; if this step itself is blocked, set COREPACK_NPM_REGISTRY to your internal mirror (see starters/company/).`)
    }
    const shim = runCaptureSync('yarn', ['--version'], { cwd: ctx.repoRoot, env: ctx.env })
    if (shim.error || shim.status !== 0) {
      // Managed devices: Node in Program Files means `corepack enable` cannot
      // write the yarn shim without admin. Corepack itself still runs the
      // activated yarn, so route every yarn call through it.
      const viaCorepack = runCaptureSync('corepack', ['yarn', '--version'], { cwd: ctx.repoRoot, env: ctx.env })
      if (viaCorepack.error || viaCorepack.status !== 0) {
        throw new Error('yarn is still not runnable after corepack activation. Ask IT to allow `corepack enable`, or install yarn per-user, then re-run.')
      }
      ctx.yarnViaCorepack = true
      ctx.log(`   yarn ${String(viaCorepack.stdout).trim()} activated (no PATH shim — running yarn through corepack)`)
    }
  },
}

export const containerRuntimeStep = {
  id: 'container-runtime',
  expectation: 'instant check; install guidance if missing',
  title: 'Container runtime (Docker Desktop / Rancher Desktop / engine)',
  appliesTo: (ctx) => !ctx.flags.noInfra,
  async check(ctx) {
    const runtime = checkContainerRuntime()
    if (runtime.level === 'pass') return { ok: true, detail: runtime.detail }
    // Policy: we never install WSL2 or a container runtime — propose only.
    const wsl = checkWsl2()
    const guide = []
    if (wsl && wsl.level !== 'pass') guide.push(`WSL2 first: ${wsl.detail}`, ...wsl.guide, '')
    guide.push(...runtime.guide)
    guide.push('', 'Re-run this starter once the runtime is up — every completed step is skipped.')
    if (ctx.mode === 'hybrid') {
      guide.push(
        `No container runtime at all? Run PostgreSQL yourself (Redis and Meilisearch are optional): ${WITHOUT_DOCKER_GUIDE_URL}`,
        'Point apps/mercato/.env at it, then run `node packages/starter/bin/om-start.mjs up --no-infra` (or `yarn om up --no-infra` once dependencies are installed); it makes no Docker call.',
      )
    }
    throw new StepBlocked(this.id, guide)
  },
}

export const corporateCertsStep = {
  id: 'corporate-certs',
  expectation: 'a few seconds (network probes)',
  title: 'Corporate TLS trust (proxy CA capture + provisioning)',
  async check(ctx) {
    const companyBundles = resolveCompanyCertBundles(ctx.repoRoot, ctx.company)
    const vendorBundles = findVendorCaBundles()
    const probes = await probeTlsInterception()
    const { intercepted, unreachable } = summarizeProbeResults(probes)
    ctx.tlsProbes = probes
    if (intercepted.length === 0 && companyBundles.length === 0 && vendorBundles.length === 0) {
      if (unreachable.length > 0) {
        ctx.log(`   ❗ unreachable during TLS probe: ${unreachable.map((entry) => `${entry.host} (${entry.reason})`).join(', ')} — continuing; expect trouble if installs need those hosts.`)
      }
      return { ok: true, detail: 'no TLS interception detected' }
    }
    ctx.certsWork = { companyBundles: [...companyBundles, ...vendorBundles], intercepted }
    return { ok: false, detail: intercepted.length > 0 ? `interception detected on ${intercepted.map((entry) => entry.host).join(', ')}` : 'corporate CA bundle(s) found' }
  },
  async apply(ctx) {
    const { companyBundles, intercepted } = ctx.certsWork
    let captured = []
    if (intercepted.length > 0 && ctx.company.certs.capture) {
      // Two capture channels, merged: what the proxy presents on the wire
      // (intermediates rotate — Zscaler rotates weekly) and what group policy
      // deployed into the Windows store (the root often is NOT on the wire).
      captured = await captureInterceptionCas(intercepted.map((entry) => entry.host))
      const harvested = harvestWindowsStoreCas()
      const known = new Set(captured.map((cert) => cert.fingerprint))
      for (const cert of harvested) {
        if (!known.has(cert.fingerprint)) captured.push(cert)
      }
      for (const cert of captured) ctx.log(`   trusted CA: ${cert.subject}`)
      if (captured.length === 0 && companyBundles.length === 0) {
        throw new Error('TLS interception detected but no CA could be captured. Ask IT for the corporate root CA (PEM) and point starters/company/config.mjs certs.bundles at it.')
      }
    }
    const bundlePath = writeCaBundle(ctx.repoRoot, { companyBundles, capturedPems: captured })
    if (!bundlePath) return
    ctx.env = hostTrustEnv(bundlePath, ctx.env)
    const provisioned = provisionDockerCerts(ctx.repoRoot, bundlePath)
    ctx.log(`   host tooling: NODE_EXTRA_CA_CERTS=${path.relative(ctx.repoRoot, bundlePath)} + --use-system-ca`)
    for (const target of provisioned) ctx.log(`   image builds:  ${path.relative(ctx.repoRoot, target)} (baked into app/opencode images)`)
    const rancherScript = provisionRancherDesktopCa(ctx.repoRoot, bundlePath)
    if (rancherScript) ctx.log(`   rancher engine: ${rancherScript} (applied on the next Rancher Desktop restart)`)
    if (process.platform === 'win32') {
      // Mixed fleets: schannel became the fresh-install default only in Git
      // 2.48.1, upgrades keep the old openssl choice — set it explicitly so
      // git trusts the GPO-deployed root from the Windows store.
      const gitConfig = spawnSync('git', ['config', '--global', 'http.sslBackend', 'schannel'], { stdio: 'ignore', windowsHide: true })
      if (!gitConfig.error && gitConfig.status === 0) ctx.log('   git: http.sslBackend=schannel (uses the Windows certificate store)')
      ctx.log('   ↳ persist for your own shells:  setx NODE_EXTRA_CA_CERTS "' + bundlePath + '"')
      ctx.log('   ↳ Docker Desktop reads the Windows certificate store — restart it after IT installs new CAs.')
    } else {
      ctx.log(`   ↳ persist for your own shells:  export NODE_EXTRA_CA_CERTS="${bundlePath}"`)
    }
  },
}

export const buildToolchainStep = {
  id: 'build-toolchain',
  expectation: 'instant check; install guidance if missing',
  title: 'C++ build toolchain (native Node modules)',
  // Only hybrid builds native addons on the host; --mode docker compiles them
  // in the container. The check itself is Windows-only (returns null elsewhere).
  appliesTo: (ctx) => ctx.mode === 'hybrid' && process.platform === 'win32',
  async check(ctx) {
    const toolchain = (ctx.checkBuildToolchainImpl ?? checkBuildToolchain)()
    if (!toolchain || toolchain.level === 'pass') {
      return { ok: true, detail: toolchain?.detail ?? 'not required on this platform' }
    }
    // The toolchain only matters when `yarn install` is about to (re)build
    // native addons. Prebuilt binaries cover most modules, so a workspace
    // that already converged runs fine without VC++ — blocking it would
    // regress a working environment. Warn and move on; the hard gate stays
    // for runs where an install is actually pending.
    const installConverged = fs.existsSync(path.join(ctx.repoRoot, 'node_modules'))
      && readState(ctx.repoRoot, 'install.hash') === hashFiles(ctx.repoRoot, ['yarn.lock', 'package.json'])
    if (installConverged) {
      ctx.log('   ❗ VC++ build toolchain not found — dependencies are already installed, so this is not blocking now.')
      ctx.log('   ↳ the next dependency change may need it:  winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"')
      return { ok: true, detail: 'toolchain missing, but the workspace install already converged (prebuilt binaries)' }
    }
    // Fail fast with the fix instead of letting `yarn install` faceplant on
    // node-gyp after several minutes. Propose-only: we never install it.
    throw new StepBlocked(this.id, toolchain.guide)
  },
}

export const envFilesStep = {
  id: 'env-files',
  expectation: 'instant; secrets generated once, never rotated',
  title: 'Environment files (.env, secrets)',
  async check() {
    // ensureEnvFiles is fill-missing-only and cheap — always converge.
    return { ok: false, detail: 'converging (never overwrites existing values)' }
  },
  async apply(ctx) {
    const { openCodePasswordChanged } = ensureEnvFiles(ctx.repoRoot, {
      log: (line) => ctx.log(`   ${String(line).trimStart()}`),
      warn: (line) => ctx.log(`   ❗ ${line}`),
      extraDefaults: ctx.company.env,
      env: ctx.env,
    })
    if (openCodePasswordChanged && ctx.mode === 'hybrid') {
      writeState(ctx.repoRoot, OPENCODE_RECONCILE_PENDING, 'pending')
    }
  },
}

export const workspaceInstallStep = {
  id: 'workspace-install',
  expectation: 'a few minutes on the first run, skipped afterwards',
  title: 'Workspace dependencies (yarn install)',
  async check(ctx) {
    const current = hashFiles(ctx.repoRoot, ['yarn.lock', 'package.json'])
    ctx.installHash = current
    const previous = readState(ctx.repoRoot, 'install.hash')
    const nodeModulesExists = fs.existsSync(path.join(ctx.repoRoot, 'node_modules'))
    return { ok: nodeModulesExists && previous === current, detail: nodeModulesExists && previous === current ? 'lockfile unchanged' : 'lockfile changed or first run' }
  },
  async apply(ctx) {
    if (ctx.company.mirrors.npmRegistry) {
      ctx.env = { ...ctx.env, COREPACK_NPM_REGISTRY: ctx.company.mirrors.npmRegistry, YARN_NPM_REGISTRY_SERVER: ctx.company.mirrors.npmRegistry }
    }
    await runYarn(ctx, ['install'])
    writeState(ctx.repoRoot, 'install.hash', ctx.installHash)
    ctx.installChanged = true
  },
}

const WORKSPACE_BUILD_ARTIFACTS = [
  ['packages', 'cli', 'dist', 'bin.js'],
  ['packages', 'core', 'dist', 'generated', 'entities.ids.generated.js'],
]

export const workspaceBuildStep = {
  id: 'workspace-build',
  expectation: '1-3 minutes on the first run, cached by turbo afterwards',
  title: 'Build workspace packages + generate module artifacts',
  async check(ctx) {
    // The database step shells out to the `mercato` CLI, which only exists
    // after packages are built (turbo's db:migrate task declares no build
    // dependency) — so this must converge before any DB work on a fresh clone.
    // core's dist/generated only exists once `generate` ran AND packages were
    // rebuilt afterwards, so it proves the whole sequence converged.
    const built = WORKSPACE_BUILD_ARTIFACTS.every((segments) => fs.existsSync(path.join(ctx.repoRoot, ...segments)))
    return { ok: built && !ctx.installChanged, detail: built && !ctx.installChanged ? 'packages built, dependencies unchanged' : 'building (turbo caches make re-runs fast)' }
  },
  async apply(ctx) {
    // Mirrors the root `yarn build`: core only compiles `generated/**` into
    // dist/generated when it exists, which on a fresh clone is after `generate`.
    const run = ctx.runYarnImpl ?? runYarn
    await run(ctx, ['build:packages'])
    await run(ctx, ['generate'])
    await run(ctx, ['build:packages'])
  },
}

export const llmProviderStep = {
  id: 'llm-provider',
  interactive: true,
  expectation: 'optional; press Enter to configure AI later',
  title: 'AI provider (optional)',
  async apply(ctx) {
    await ensureLlmProvider({
      rootEnv: path.join(ctx.repoRoot, '.env'),
      appEnv: path.join(ctx.repoRoot, 'apps', 'mercato', '.env'),
    }, {
      skipPrompt: ctx.flags.skipLlmPrompt,
      nonInteractive: ctx.flags.nonInteractive,
      log: (line) => ctx.log(`   ${String(line).trimStart()}`),
      warn: (line) => ctx.log(`   ❗ ${line}`),
    })
  },
  async check() {
    return { ok: false, detail: 'checking configured provider' }
  },
}

export function resolveOpencodeBaseImage(repoRoot, env = process.env) {
  return env.OPENCODE_BASE_IMAGE
    ?? readEnvValue(path.join(repoRoot, '.env'), 'OPENCODE_BASE_IMAGE')?.trim()
    ?? DEFAULT_OPENCODE_BASE_IMAGE
}

// The published image is a BASE (OpenCode binary + user, no entrypoint or
// agents — docker/opencode/BASE_IMAGE.md); the runnable service image is the
// thin local build FROM it. The only network step is the base pull, which
// goes through the engine's trust (OS certificate store on Docker/Rancher
// Desktop) and therefore survives corporate TLS interception that breaks
// build-stage egress; the thin build itself only COPYs project files.
// --rebuild forces the thin rebuild (e.g. after yarn generate in prod mode).
export async function ensureOpencodeImage(ctx) {
  const baseImage = resolveOpencodeBaseImage(ctx.repoRoot, ctx.env)
  const baseExists = spawnSync('docker', ['image', 'inspect', baseImage], { stdio: 'ignore' }).status === 0
  if (baseExists) {
    ctx.log(`   opencode base image: ${baseImage} (already present)`)
  } else {
    ctx.log(`   pulling OpenCode base image ${baseImage} ...`)
    const pull = await (ctx.runStreamingImpl ?? runStreaming)('docker', ['pull', baseImage], { cwd: ctx.repoRoot, env: ctx.env, logs: ctx.logs })
    if (pull !== 0) {
      throw new Error(`Could not pull the OpenCode base image ${baseImage}. Behind a proxy that blocks registry-1.docker.io? Set OPENCODE_BASE_IMAGE in .env to your internal mirror (build/push runbook: docker/opencode/BASE_IMAGE.md), then re-run.`)
    }
  }
  const serviceExists = spawnSync('docker', ['image', 'inspect', OPENCODE_SERVICE_IMAGE], { stdio: 'ignore' }).status === 0
  if (serviceExists && !ctx.flags.rebuild) {
    ctx.log(`   opencode image: ${OPENCODE_SERVICE_IMAGE} (already built)`)
    return
  }
  ctx.log(`   building ${OPENCODE_SERVICE_IMAGE} from ${baseImage} (project files only — no network) ...`)
  const build = await (ctx.runStreamingImpl ?? runStreaming)('docker', [
    'build',
    '-t', OPENCODE_SERVICE_IMAGE,
    '--build-arg', `OPENCODE_BASE_IMAGE=${baseImage}`,
    path.join(ctx.repoRoot, 'docker', 'opencode'),
  ], { cwd: ctx.repoRoot, env: ctx.env, logs: ctx.logs })
  if (build !== 0) {
    throw new Error('Local build of the OpenCode service image failed — see the output above, then re-run.')
  }
}

export const serviceConfigurationStep = {
  id: 'service-configuration',
  title: 'Service connections (reuse, ephemeral, or isolated Compose ports)',
  appliesTo: (ctx) => ctx.mode === 'hybrid',
  async apply(ctx) {
    if (ctx.cancelled) throw new Error('Setup interrupted before starting services')
    const services = [
      { service: 'postgres', envKey: 'POSTGRES_PORT', defaultPort: 5432 },
      { service: 'redis', envKey: 'REDIS_PORT', defaultPort: 6379 },
      { service: 'meilisearch', envKey: 'MEILISEARCH_PORT', defaultPort: 7700 },
      ...(ctx.flags.serviceMode === 'random' ? [{ service: 'opencode', envKey: 'OPENCODE_PORT', defaultPort: 4096 }] : []),
    ]
    const outcome = await (ctx.configureServiceModeImpl ?? configureServiceMode)({
      mode: ctx.flags.serviceMode ?? 'reuse',
      projectDir: path.join(ctx.repoRoot, 'apps', 'mercato'),
      envFiles: [path.join(ctx.repoRoot, '.env')],
      env: ctx.env,
      services,
      log: ctx.log,
    })
    if (!outcome.ok) throw new Error(outcome.error ?? 'Could not configure local services')
    ctx.env = { ...ctx.env, ...outcome.env }
    ctx.cleanupServices = outcome.cleanup
    ctx.servicePortsChanged = ctx.flags.serviceMode === 'random'
    if (ctx.flags.serviceMode === 'random') {
      for (const envKey of [...services.map((service) => service.envKey), 'MERCATO_STACK', 'COMPOSE_PROJECT_NAME', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB', 'REDIS_PASSWORD', 'MEILISEARCH_MASTER_KEY', 'INFRA_BIND_HOST']) {
        if (ctx.env[envKey]) process.env[envKey] = ctx.env[envKey]
      }
    }
  },
}

export const infraUpStep = {
  id: 'infra-up',
  expectation: 'first run pulls the OpenCode base image (a few minutes); seconds afterwards',
  title: 'Infra containers (postgres, redis, meilisearch, opencode)',
  appliesTo: (ctx) => ctx.mode === 'hybrid' && !ctx.flags.noInfra,
  async check(ctx) {
    const ps = (ctx.runComposeImpl ?? runCompose)(ctx.repoRoot, ['ps', '--format', 'json'], { stdio: 'pipe' })
    const services = parseComposePsOutput(ps.stdout ?? '')
    const required = ['postgres', 'redis', 'meilisearch', 'opencode']
    // "running" is not enough: a container whose healthcheck is still
    // `starting` (or `unhealthy`) must go through apply, whose `up --wait`
    // blocks until it is healthy, before the database step touches postgres.
    const notReady = findUnhealthyServices(services, required)
    const missing = notReady.map((entry) => entry.service)
    ctx.infraMissing = missing
    const detail = missing.length === 0
      ? 'all infra containers running and healthy'
      : `starting: ${notReady.map(({ service, state, health }) => (state === 'running' && health ? `${service} (${health})` : service)).join(', ')}`
    const needsOpenCodeReconcile = readState(ctx.repoRoot, OPENCODE_RECONCILE_PENDING) === 'pending'
    return { ok: missing.length === 0 && !ctx.flags.rebuild && !ctx.servicePortsChanged && !needsOpenCodeReconcile, detail }
  },
  async apply(ctx) {
    const prepareOpencodeImage = ctx.ensureOpencodeImageImpl ?? ensureOpencodeImage
    const outcome = await (ctx.startInfraImpl ?? startInfra)(ctx.repoRoot, {
      profiles: ctx.flags.profiles,
      env: ctx.env,
      logs: ctx.logs,
      log: ctx.log,
      beforeUp: () => prepareOpencodeImage(ctx),
      protectExistingServices: true,
    })
    if (!outcome.ok) {
      if (outcome.problem.code === 'port-conflict' || (outcome.problem.code === 'unhealthy' && outcome.problem.existingServices)) {
        let accepted
        ctx.logs?.suspend()
        try {
          accepted = await (ctx.confirmExistingServicesImpl ?? requestExistingServicesConsent)(outcome.problem, { nonInteractive: ctx.flags.nonInteractive, log: ctx.promptLog ?? ctx.log })
        } finally {
          ctx.logs?.resume()
          ctx.logs?.resumeActivity?.()
        }
        if (accepted) {
          ctx.flags.noInfra = true
          ctx.existingInfraAccepted = true
          return
        }
      }
      const lines = describeInfraProblem(outcome.problem)
      if (ctx.tlsProbes?.some((entry) => entry.status === 'intercepted')) {
        lines.push('  TLS/certificate errors from the engine usually mean it does not trust the corporate CA yet: restart Docker Desktop (it re-imports the Windows certificate store) or Rancher Desktop (the starter wrote a provisioning script for it), then re-run.')
      }
      lines.push('  Re-running resumes from this step; database setup is not attempted until the infra is healthy.')
      throw new Error(lines.join('\n'))
    }
    fs.rmSync(stateFile(ctx.repoRoot, OPENCODE_RECONCILE_PENDING), { force: true })
  },
}

export const serviceConnectionsStep = {
  id: 'service-connections',
  title: 'Verify configured service credentials and connections',
  appliesTo: (ctx) => ctx.mode === 'hybrid',
  async apply(ctx) {
    await (ctx.verifyServiceConnectionsImpl ?? verifyServiceConnections)({
      projectDir: path.join(ctx.repoRoot, 'apps', 'mercato'),
      envFiles: [path.join(ctx.repoRoot, '.env')],
      env: ctx.env,
      log: ctx.log,
    })
  },
}

export const databaseStep = {
  id: 'database',
  expectation: 'migrations + seed take a minute or two on first run',
  title: 'Database (migrations + first-run initialization)',
  appliesTo: (ctx) => !ctx.flags.skipDb,
  async check(ctx) {
    const dbUrl = readEnvValue(path.join(ctx.repoRoot, 'apps', 'mercato', '.env'), 'DATABASE_URL') ?? ''
    const dbKey = crypto.createHash('sha256').update(dbUrl).digest('hex').slice(0, 12)
    ctx.dbMarker = `db-initialized-${dbKey}`
    ctx.dbMigrationsMarker = `db-migrations-${dbKey}`
    ctx.migrationsFingerprint = migrationsFingerprint(ctx.repoRoot)
    const initialized = readState(ctx.repoRoot, ctx.dbMarker) !== null
    const migrated = readState(ctx.repoRoot, ctx.dbMigrationsMarker) === ctx.migrationsFingerprint

    const applied = readAppliedMigrationModules(ctx)
    if (applied) {
      if (applied.size === 0 && initialized) {
        // Markers say converged but the database has no migration bookkeeping
        // at all: the postgres volume was recreated underneath us.
        ctx.dbReinitialize = true
        return { ok: false, detail: 'database is empty (volume recreated?) — migrate + initialize' }
      }
      // Modules that stayed without bookkeeping after the last successful
      // apply are disabled modules — expected to be missing, not pending.
      const knownAbsent = new Set((readState(ctx.repoRoot, `${ctx.dbMigrationsMarker}-absent`) ?? '').split(',').filter(Boolean))
      const missing = [...listMigrationModules(ctx.repoRoot)].filter(
        (moduleName) => !applied.has(moduleName) && !knownAbsent.has(moduleName),
      )
      if (missing.length > 0) {
        return { ok: false, detail: `no migration bookkeeping for: ${missing.join(', ')} — applying pending migrations` }
      }
    }

    if (initialized && migrated) {
      return { ok: true, detail: 'database initialized, no new migration files' }
    }
    // Re-clone / wiped-markers with an old data volume still attached: the
    // schema + seed are already there, so `initialize` would hard-abort on the
    // existing users. Detect it here so apply adopts the volume (skips the
    // seed) instead of failing. dbReinitialize (empty volume) is the opposite
    // case and must still seed, so it is excluded above.
    if (!initialized && databaseIsInitialized(ctx) === true) {
      ctx.dbAlreadyInitialized = true
      return { ok: false, detail: migrated
        ? 'existing data volume already initialized — recording state, skipping seed'
        : 'existing data volume already initialized — applying pending migrations, skipping seed' }
    }
    return { ok: false, detail: initialized ? 'new migration files — applying pending migrations' : 'first run — migrate + initialize' }
  },
  async apply(ctx) {
    const authorizeWrites = async () => {
      ctx.logs?.suspend()
      try {
        const result = await (ctx.assertDatabaseWriteAllowedImpl ?? assertDatabaseWriteAllowed)({
          projectDir: path.join(ctx.repoRoot, 'apps', 'mercato'),
          envFiles: [path.join(ctx.repoRoot, '.env')],
          env: ctx.env,
          argv: ctx.remoteDatabaseArgument ? [ctx.remoteDatabaseArgument] : (ctx.flags.remoteDatabaseArgs ?? []),
        })
        if (result?.connectionEnv) ctx.env = { ...ctx.env, ...result.connectionEnv }
        if (result?.argument) ctx.remoteDatabaseArgument = result.argument
        const compatibility = await (ctx.assertEncryptionCompatibleImpl ?? assertEncryptionCompatible)({
          projectDir: path.join(ctx.repoRoot, 'apps', 'mercato'),
          envFiles: [path.join(ctx.repoRoot, '.env')],
          env: ctx.env,
        })
        ctx.env = { ...ctx.env, ...compatibility.settings }
        ctx.log(`🔒 encryption preflight: ${compatibility.status}`)
        const appDir = path.join(ctx.repoRoot, 'apps', 'mercato')
        const env = { ...ctx.env }
        await (ctx.fillFreshInstallEncryptionKeyImpl ?? fillFreshInstallEncryptionKey)({
          envPath: path.join(appDir, '.env'),
          env,
          projectDir: appDir,
          log: (line) => ctx.log(line),
        })
        ctx.env = env
      } finally {
        ctx.logs?.resume()
        ctx.logs?.resumeActivity?.()
      }
    }
    await authorizeWrites()
    if (probePostgresCredentials(ctx) === 'auth-failed') {
      throw new Error([
        'Postgres rejected the credentials from apps/mercato/.env (DATABASE_URL).',
        'The data volume keeps the password it was initialized with — a regenerated or freshly cloned .env no longer matches it.',
        'Either restore the original POSTGRES_PASSWORD in .env and in apps/mercato/.env (DATABASE_URL), then re-run,',
        'or start over with a fresh database (DELETES all local data):  yarn om reset',
      ].join('\n'))
    }
    await runYarn(ctx, ['db:migrate'])
    writeState(ctx.repoRoot, ctx.dbMigrationsMarker, ctx.migrationsFingerprint)
    const applied = readAppliedMigrationModules(ctx)
    if (applied && applied.size > 0) {
      const stillAbsent = [...listMigrationModules(ctx.repoRoot)].filter((moduleName) => !applied.has(moduleName))
      writeState(ctx.repoRoot, `${ctx.dbMigrationsMarker}-absent`, stillAbsent.join(','))
    }
    if (readState(ctx.repoRoot, ctx.dbMarker) === null || ctx.dbReinitialize) {
      // Adopt an already-seeded volume instead of aborting on its users.
      const alreadyInitialized = ctx.dbAlreadyInitialized ?? (!ctx.dbReinitialize && databaseIsInitialized(ctx) === true)
      if (alreadyInitialized) {
        ctx.log('   database already initialized (existing data volume) — recording state, skipping first-run seed')
      } else {
        // --skip-if-initialized keeps re-runs non-destructive when no probe
        // could tell (e.g. --no-infra against an external, already seeded
        // database): init then keeps the data instead of aborting with a hint
        // to run the destructive --reinstall. An emptied volume (dbReinitialize)
        // has no users, so it seeds either way; the flag is left off there.
        const initArgs = ctx.dbReinitialize ? ['initialize'] : ['initialize', '--', '--skip-if-initialized']
        await authorizeWrites()
        const appEnvPath = path.join(ctx.repoRoot, 'apps', 'mercato', '.env')
        const previousDemoEnv = LOGIN_DEMO_ENV_KEYS.map((key) => readEnvValue(appEnvPath, key))
        let initOutput = ''
        const initLogs = ctx.logs && Object.create(ctx.logs, {
          raw: {
            value: (chunk, displayChunk) => {
              initOutput = `${initOutput}${chunk}`.slice(-INIT_OUTPUT_TAIL)
              ctx.logs.raw(chunk, displayChunk)
            },
          },
        })
        await runYarn({
          ...ctx,
          logs: initLogs,
          env: {
            ...ctx.env,
            OM_INIT_DEV_AUTOSTART: '1',
            OM_INIT_SUMMARY_COLUMNS: String(Math.max(8, (process.stdout.columns || 80) - (ctx.logs ? 3 : 0))),
            OM_INIT_SUMMARY_COLOR: process.stdout.isTTY && ctx.env.NO_COLOR === undefined ? '1' : '0',
          },
        }, initArgs)
        const initializedDemoEnv = LOGIN_DEMO_ENV_KEYS.map((key) => readEnvValue(appEnvPath, key))
        if (initializedDemoEnv.every(Boolean) && initializedDemoEnv.some((value, index) => value !== previousDemoEnv[index])) {
          LOGIN_DEMO_ENV_KEYS.forEach((key, index) => {
            ctx.env[key] = initializedDemoEnv[index]
          })
        }
        if (ctx.logs?.interactive) {
          const summary = extractInitSummaryLines(initOutput.split(/\r?\n/))
          if (summary.length > 0) {
            for (const line of summary) (ctx.promptLog ?? ctx.log)(`   ${line}`)
            ctx.logs.resumeActivity?.()
          }
        }
      }
      writeState(ctx.repoRoot, ctx.dbMarker, new Date().toISOString())
    }
  },
}

function startHostProbeListener(port) {
  const script = `require('node:http').createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"status":"ok","probe":"open-mercato-starter"}') }).listen(${port}, '0.0.0.0', () => console.log('listening'))`
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    // A busy port (the real MCP server from a running dev session) is fine —
    // the probes then hit whatever already answers there.
    const timer = setTimeout(() => resolve(child), 2000)
    child.stdout?.on('data', (chunk) => {
      if (String(chunk).includes('listening')) {
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
  })
}

// Rancher Desktop/WSL2 can resolve host-gateway to the WSL distro instead of
// the Windows host, silently breaking OpenCode -> host MCP. Probe BEFORE the
// containers come up and pin a working IP into .env (compose feeds it to
// extra_hosts; a changed pin makes compose recreate opencode on the next up).
// A throwaway listener on the MCP port makes the probe exercise the exact
// firewall path the real server will use.
export const hostGatewayStep = {
  id: 'host-gateway',
  expectation: 'a few seconds of container→host probing (Windows only)',
  title: 'Container → host networking (OM_HOST_GATEWAY)',
  appliesTo: (ctx) => process.platform === 'win32' && !ctx.flags.noInfra,
  async check(ctx) {
    if (readEnvValue(path.join(ctx.repoRoot, '.env'), 'OM_HOST_GATEWAY')?.trim()) {
      return { ok: true, detail: 'OM_HOST_GATEWAY already pinned in .env' }
    }
    if (readState(ctx.repoRoot, 'host-gateway') === 'pin-ok') {
      return { ok: true, detail: 'default host-gateway mapping verified earlier' }
    }
    return { ok: false, detail: 'probing whether containers can reach this machine' }
  },
  async apply(ctx) {
    const ports = resolveStackPorts(ctx.repoRoot)
    const listener = await startHostProbeListener(ports.mcp)
    try {
      const outcome = detectHostGateway(ports.mcp)
      if (outcome.status === 'pin-ok') {
        writeState(ctx.repoRoot, 'host-gateway', 'pin-ok')
        ctx.log('   default host-gateway mapping reaches this machine')
      } else if (outcome.status === 'use-ip') {
        addEnvValue(path.join(ctx.repoRoot, '.env'), 'OM_HOST_GATEWAY', outcome.ip)
        ctx.log(`   host-gateway does not reach this machine (Rancher Desktop/WSL2) — pinned OM_HOST_GATEWAY=${outcome.ip} in .env`)
      } else if (outcome.status === 'skip') {
        ctx.log('   probe container could not run — skipping (run `yarn om doctor` for the full audit)')
      } else {
        ctx.log(`   ❗ containers cannot reach this machine on port ${ports.mcp} — Windows Firewall likely blocks the WSL adapter`)
        ctx.log(`   ↳ allow it (elevated PowerShell): New-NetFirewallRule -DisplayName "Open Mercato MCP dev" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${ports.mcp} -Profile Any`)
        ctx.log('   ↳ then re-run — OpenCode waits for the MCP server and recovers once the port answers')
      }
    } finally {
      listener?.kill()
    }
  },
}

export function buildUpSteps(ctx) {
  const base = [
    prerequisitesStep,
    containerRuntimeStep,
    buildToolchainStep,
    corporateCertsStep,
    envFilesStep,
    workspaceInstallStep,
    serviceConfigurationStep,
    workspaceBuildStep,
    llmProviderStep,
    hostGatewayStep,
    infraUpStep,
    serviceConnectionsStep,
    databaseStep,
  ]
  const disabled = new Set(ctx.company.steps.disable)
  return [...base.filter((step) => !disabled.has(step.id)), ...ctx.company.steps.extra]
}

export async function createStepContext(repoRoot, { mode = 'hybrid', flags = {}, log = console.log } = {}) {
  const company = await loadCompanyConfig(repoRoot)
  const existingBundle = path.join(repoRoot, CAPTURED_CA_BUNDLE)
  // --use-system-ca / proxy env fixes apply even before any capture ran; the
  // bundle is added when it already exists from a previous run.
  const env = hostTrustEnv(fs.existsSync(existingBundle) ? existingBundle : null)
  return {
    repoRoot,
    company,
    mode,
    env,
    log,
    flags: {
      nonInteractive: false,
      skipLlmPrompt: false,
      skipDb: false,
      noInfra: false,
      serviceMode: 'reuse',
      rebuild: false,
      clean: false,
      profiles: [],
      ...flags,
    },
  }
}

export async function runSteps(steps, ctx) {
  const originalLog = ctx.log
  const originalPromptLog = ctx.promptLog
  const logs = ctx.logs ?? createSetupLogs({ repoRoot: ctx.repoRoot, ...ctx.flags })
  // Step summaries stay visible; routine details and child output share the
  // foldable buffer. Keep mutations to ctx (env, markers) on the real context.
  let spinner = null
  const log = (...args) => { spinner?.pause(); originalLog(...args); logs.record(...args) }
  ctx.promptLog = log
  const stopSpinner = () => {
    spinner?.stop()
    spinner = null
    logs.setActivity?.(null)
  }
  ctx.logs = logs
  logs.start()
  try {
    const active = steps.filter((step) => !step.appliesTo || step.appliesTo(ctx))
    let index = 0
    for (const step of active) {
      index += 1
      stepHeader(index, active.length, step.title, step.expectation, { log })
      const startedAt = Date.now()
      if (step.interactive) logs.suspend()
      else if (logs.interactive) {
        spinner = (ctx.createSpinnerImpl ?? createSpinner)('🔧 working…', { startPaused: true, frames: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] })
        logs.setActivity?.(spinner)
      }
      ctx.log = step.interactive ? log : (...args) => logs.log(...args)
      try {
        if (ctx.cancelled) throw new Error('Setup interrupted')
        const checked = step.check ? await step.check(ctx) : { ok: false, detail: '' }
        if (ctx.cancelled) throw new Error('Setup interrupted')
        if (checked.ok) {
          statusLine('ok', `${checked.detail || 'already satisfied'} ${color.dim('(skipped — already done)')}`, { log })
          continue
        }
        if (step.id === 'infra-up' && checked.detail?.startsWith('starting:')) log('')
        if (checked.detail) statusLine('info', checked.detail, { log })
        if (!step.apply) continue
        logs.resumeActivity?.()
        await step.apply(ctx)
        if (ctx.cancelled) throw new Error('Setup interrupted')
        statusLine('ok', `done ${color.dim(`in ${formatDuration(Date.now() - startedAt)}`)}`, { log })
      } catch (error) {
        stopSpinner()
        logs.show(`Setup stopped at ${step.title}`)
        if (error instanceof StepBlocked) {
          statusLine('fail', 'blocked — this starter proposes, it does not install system components', { log })
          guideBox('What to do next', error.guide, { log })
          return { ok: false, blockedStep: step.id }
        }
        statusLine('fail', error instanceof Error ? error.message : String(error), { log })
        return { ok: false, failedStep: step.id }
      } finally {
        stopSpinner()
        ctx.log = originalLog
        if (step.interactive) logs.resume()
      }
    }
    return { ok: true }
  } finally {
    stopSpinner()
    ctx.log = originalLog
    if (originalPromptLog === undefined) delete ctx.promptLog
    else ctx.promptLog = originalPromptLog
    logs.stop()
  }
}
