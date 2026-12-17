#!/usr/bin/env node
// Open Mercato starter CLI — the single cross-platform brain behind the three
// platform entry scripts (start.sh, start.ps1, start.cmd). The entries only
// guarantee Node 24 exists, then hand every command off to this file.
//
//   up      (default) idempotent converge + start: prerequisites -> corporate
//           TLS trust -> env/secrets -> install -> infra -> database -> dev
//   stop    stop host processes and/or containers
//   status  processes, containers, health, URLs
//   logs    tail the newest dev log (--follow)
//   doctor  read-only audit with remediation + a "hand this to IT" sheet
//   reset   destructive cleanup (asks first)
//   infra   up/down for just the infra containers
//
// Modes: --mode hybrid (default; app + MCP on the host, services in
// containers) or --mode docker (everything containerized — for machines where
// running Node workloads on the host is not allowed). The chosen mode is
// remembered in .mercato/starter/mode.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { composeArgs, detectDocker, resolveRepoRoot, runCompose, runStreaming, spawnStreaming } from './compose.mjs'
import { readEnvValue } from './env-file.mjs'
import { ensureOpenCodePassword, openCodeProbeOptions } from './env-setup.mjs'
import { chooseServiceMode, printManualSetup } from './service-modes.mjs'
import { FRESH_CLONE_NO_INFRA_COMMAND, acquireSetupSession, selectStarterServiceMode } from './setup-session.mjs'
import { FULLAPP_DEV_COMPOSE_FILE, STARTER_STATE_DIR, resolveStackPorts, stackUrls } from './constants.mjs'
import { loadCompanyConfig } from './company.mjs'
import { printDoctorReport, runDoctor } from './doctor.mjs'
import { describeInfraProblem, devRuntimeArgs, infraDown, ensureMcpSharedDir, removeLeftoverComposeResources, resolveUpMode, startInfra } from './infra.mjs'
import { buildUpSteps, clearConvergenceState, createStepContext, ensureOpencodeImage, runSteps, yarnInvocation } from './steps.mjs'
import { collectStatus, printStatus, readRunState, isPidAlive, startDetached, stopDetached, tailLogs } from './supervise.mjs'
import { ensureWindowsUtf8Console } from './spawn.mjs'
import { createSetupLogs } from './setup-logs.mjs'
import { color, guideBox, printBanner, statusLine } from './ui.mjs'
import { waitForHealthyServices, waitForHttp } from './waits.mjs'

ensureWindowsUtf8Console()

const repoRoot = resolveRepoRoot()
if (!repoRoot) {
  console.error('❌ No Open Mercato checkout found above the current directory.')
  console.error('   Run `npx @open-mercato/starter` (it clones for you) or cd into a clone first.')
  process.exit(2)
}

function parseArgs(argv) {
  const commands = new Set(['up', 'stop', 'status', 'logs', 'doctor', 'reset', 'infra'])
  const args = [...argv]
  const command = commands.has(args[0]) ? args.shift() : 'up'
  const flags = {
    mode: null,
    detach: false,
    follow: false,
    nonInteractive: false,
    verbose: false,
    skipLlmPrompt: false,
    skipDb: false,
    noInfra: false,
    serviceArgs: [],
    remoteDatabaseArgs: [],
    rebuild: false,
    clean: false,
    volumes: false,
    yes: false,
    keepInfra: false,
    profiles: [],
    passthrough: [],
    infraAction: null,
  }
  while (args.length > 0) {
    const arg = args.shift()
    if (arg === '--') {
      flags.passthrough = args.splice(0)
      break
    }
    switch (arg) {
      case '--mode':
        flags.mode = args.shift() ?? null
        break
      case '--detach':
      case '-d':
        flags.detach = true
        break
      case '--follow':
      case '-f':
        flags.follow = true
        break
      case '--verbose':
        flags.verbose = true
        break
      case '--non-interactive':
        flags.nonInteractive = true
        break
      case '--skip-llm-prompt':
        flags.skipLlmPrompt = true
        break
      case '--skip-db':
        flags.skipDb = true
        break
      case '--no-infra':
      case '--reuse-services':
      case '--ephemeral':
      case '--random-ports':
      case '--infra':
        flags.serviceArgs.push(arg)
        break
      case '--allow-remote-database':
        flags.remoteDatabaseArgs.push(arg)
        if (args[0] && !args[0].startsWith('-')) flags.remoteDatabaseArgs.push(args.shift())
        break
      case '--rebuild':
        flags.rebuild = true
        break
      case '--clean':
        flags.clean = true
        break
      case '--volumes':
        flags.volumes = true
        break
      case '--yes':
        flags.yes = true
        break
      case '--keep-infra':
        flags.keepInfra = true
        break
      case '--profile':
        if (args[0]) flags.profiles.push(args.shift())
        break
      case 'up':
      case 'down':
        if (command === 'infra') flags.infraAction = arg
        break
      default:
        if (arg.startsWith('--allow-remote-database=')) { flags.remoteDatabaseArgs.push(arg); break }
        console.error(`Unknown option: ${arg} (see starters/README.md)`)
        process.exit(1)
    }
  }
  if (!process.stdin.isTTY || process.env.CI === 'true') flags.nonInteractive = true
  return { command, flags }
}

function modeStatePath() {
  return path.join(repoRoot, STARTER_STATE_DIR, 'mode')
}

function resolveMode(flagMode) {
  if (flagMode) {
    if (!['hybrid', 'docker'].includes(flagMode)) {
      console.error(`Unknown --mode '${flagMode}' — use hybrid or docker.`)
      process.exit(1)
    }
    fs.mkdirSync(path.dirname(modeStatePath()), { recursive: true })
    fs.writeFileSync(modeStatePath(), `${flagMode}\n`)
    return flagMode
  }
  try {
    const saved = fs.readFileSync(modeStatePath(), 'utf8').trim()
    if (['hybrid', 'docker'].includes(saved)) return saved
  } catch {
    // fall through to default
  }
  return 'hybrid'
}

async function confirm(question, { nonInteractive }) {
  if (nonInteractive) return false
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((resolve) => rl.question(`${question} [y/N] `, resolve))
  rl.close()
  return /^y/i.test(answer.trim())
}

async function commandUp(flags) {
  const selectedMode = resolveMode(flags.mode)
  const containerized = flags.mode === 'docker' && flags.serviceArgs.length === 0
  let session = null
  if (!containerized) {
    try {
      session = await acquireSetupSession(repoRoot, { interactive: flags.nonInteractive ? false : undefined })
    } catch (error) {
      console.error(`❌ ${error instanceof Error ? error.message : String(error)}`)
      console.error('   No service configuration, .env file or container was changed.')
      process.exitCode = 2
      return
    }
  }
  const state = { handedOff: false }
  try {
    return await runUp(flags, { selectedMode, containerized, session, state })
  } finally {
    if (!state.handedOff) session?.release()
  }
}

async function runUp(flags, { selectedMode, containerized, session, state }) {
  if (containerized) {
    flags.serviceMode = 'compose'
  } else {
    try {
      flags.serviceMode = await chooseServiceMode({
        argv: [...flags.serviceArgs, ...(flags.nonInteractive ? ['--non-interactive'] : [])],
        selectDefault: () => selectStarterServiceMode(repoRoot),
      })
    } catch (error) {
      if (!error.problem) throw error
      console.error(`❌ ${error.message}`)
      printInfraProblem(error.problem, { optOutCommand: FRESH_CLONE_NO_INFRA_COMMAND })
      process.exitCode = 2
      return
    }
  }
  flags.noInfra = ['reuse', 'ephemeral'].includes(flags.serviceMode)
  if (flags.serviceMode === 'ephemeral' && flags.detach) {
    console.error('Ephemeral services belong to a foreground setup session. Omit --detach or use --random-ports for persistent local services.')
    process.exitCode = 2
    return
  }
  const mode = flags.serviceMode === 'random' ? 'hybrid' : resolveUpMode(selectedMode, flags)
  if (flags.clean) {
    // Full re-converge: drop the completed-step markers (keeps the mode, all
    // data, and the one-time initialize state — `reset` is the destructive
    // variant) and rebuild the OpenCode service image.
    flags.rebuild = true
    const cleared = clearConvergenceState(repoRoot)
    console.log(color.dim(`  --clean: cleared ${cleared.length} convergence marker(s) — install, build, and migrations will re-run (data untouched).`))
  }
  const ctx = await createStepContext(repoRoot, { mode, flags })
  if (session) Object.assign(ctx.env, session.childEnv)
  let devChild
  let signalExitCode
  let shutdownTimer
  let closing = false
  const finish = async (code) => {
    if (closing) return
    closing = true
    clearTimeout(shutdownTimer)
    try { await ctx.cleanupServices?.() }
    catch (error) { console.error(`Could not clean up ephemeral services: ${error.message}`); code = 1 }
    session?.release()
    process.exit(code)
  }
  if (flags.serviceMode === 'ephemeral') {
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
      process.once(signal, () => {
        signalExitCode = code
        ctx.cancelled = true
        if (devChild) {
          devChild.kill(signal)
          shutdownTimer = setTimeout(() => devChild.kill('SIGKILL'), 5000)
          shutdownTimer.unref()
        }
      })
    }
  }
  printBanner(`dev environment starter — mode: ${mode}${ctx.company.name ? ` — company profile: ${ctx.company.name}` : ''}`)
  console.log(color.dim(`  Repo: ${repoRoot}`))
  console.log(color.dim('  Every step is idempotent — re-running always resumes where it stopped.'))
  if (selectedMode !== mode) {
    console.log(color.dim('  Using the host runtime for the selected service mode.'))
  }

  if (mode === 'docker') return commandUpDocker(ctx, flags)

  const outcome = await runSteps(buildUpSteps(ctx), ctx)
  if (!outcome.ok) {
    guideBox('Setup stopped', [
      'Fix the item above and re-run the same command — completed steps are skipped.',
      'Full environment audit with an IT handout:  yarn om doctor   (or: npx @open-mercato/starter doctor)',
    ])
    await ctx.cleanupServices?.()
    printManualSetup({ monorepo: true })
    process.exitCode = signalExitCode ?? 2
    return
  }

  const ports = resolveStackPorts(repoRoot)
  const urls = stackUrls(ports)
  console.log('')
  console.log(color.bold(color.green('Environment ready — starting the dev runtime')) + color.dim(' (app + queue workers + scheduler + MCP server)'))
  console.log(`  App:      ${color.cyan(urls.app)}   ${color.dim('(login page appears once the app finishes booting)')}`)
  console.log(`  MCP:      ${color.cyan(urls.mcp)}`)
  console.log(`  OpenCode: ${color.cyan(`http://127.0.0.1:${ports.opencode}`)}`)
  const rootEnv = path.join(repoRoot, '.env')
  const superEmail = readEnvValue(rootEnv, 'OM_INIT_SUPERADMIN_EMAIL')?.trim() || readEnvValue(rootEnv, 'OM_INIT_DEV_FALLBACK_EMAIL')?.trim() || 'superadmin@acme.com'
  const superPassword = readEnvValue(rootEnv, 'OM_INIT_SUPERADMIN_PASSWORD')?.trim() || readEnvValue(rootEnv, 'OM_INIT_DEV_FALLBACK_PASSWORD')?.trim() || 'secret'
  console.log(color.dim(`  Superadmin sign-in: ${superEmail} / ${superPassword}`))
  console.log(color.dim(flags.serviceMode === 'ephemeral'
    ? '  Stop: Ctrl+C (ephemeral services are removed and their previous configuration is restored)'
    : flags.serviceMode === 'reuse' ? '  Stop: Ctrl+C (your existing services are left running)' : '  Stop: Ctrl+C (Compose containers keep running; `stop` shuts them down)'))
  console.log('')

  const devArgs = devRuntimeArgs([...flags.passthrough, ...(ctx.remoteDatabaseArgument ? [ctx.remoteDatabaseArgument] : flags.remoteDatabaseArgs)], { noInfra: flags.noInfra })
  if (flags.detach) {
    const pid = startDetached(repoRoot, devArgs, { env: ctx.env })
    session?.registerChild({ pid }, 'dev-runner')
    console.log('Manage it with the status / logs / stop subcommands.')
    return
  }
  const dev = yarnInvocation(ctx, ['dev', ...devArgs])
  devChild = spawnStreaming(dev.command, dev.args, { cwd: repoRoot, env: ctx.env })
  state.handedOff = true
  session?.registerChild(devChild, 'dev-runner')
  devChild.on('close', (code) => { void finish(signalExitCode ?? code ?? 0) })
  devChild.on('error', (error) => {
    console.error(`❌ Could not start yarn dev: ${error.message}`)
    void finish(1)
  })
}

async function commandUpDocker(ctx, flags) {
  // Containerized mode: converge trust/env, then let compose own the stack.
  const steps = buildUpSteps(ctx).filter((step) => ['prerequisites', 'container-runtime', 'corporate-certs', 'env-files', 'llm-provider'].includes(step.id))
  const outcome = await runSteps(steps, ctx)
  if (!outcome.ok) { printManualSetup({ monorepo: true }); process.exit(2) }

  ensureMcpSharedDir(repoRoot)
  const composeFile = FULLAPP_DEV_COMPOSE_FILE
  const upArgs = ['up', '-d']
  if (flags.rebuild) upArgs.push('--build')
  console.log('')
  console.log('── Starting the containerized stack (this builds the app image on the first run) ──')
  const logs = ctx.logs
  const log = (...args) => { console.log(...args); logs.record(...args) }
  let up
  logs.start()
  ctx.log = (...args) => logs.log(...args)
  try {
    await ensureOpencodeImage(ctx)
    up = await runStreaming('docker', composeArgs(repoRoot, upArgs, composeFile), { cwd: repoRoot, env: ctx.env, logs })
    if (up !== 0) logs.show('Containerized stack failed')
  } catch (error) {
    logs.show('Containerized stack failed')
    logs.record(error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    ctx.log = console.log
    logs.stop()
  }
  if (up !== 0) {
    log('❌ docker compose up failed — see above. TLS errors inside builds usually mean the corporate CA changed: re-run with --rebuild.')
    process.exit(up)
  }

  const ports = resolveStackPorts(repoRoot)
  const urls = stackUrls(ports)
  log(color.dim('  Startup order: infra healthy -> app serving -> MCP -> OpenCode -> end-to-end wiring check.'))
  const infraOk = await waitForHealthyServices(repoRoot, composeFile, ['postgres', 'redis', 'meilisearch'], { log })
  logs.record(`Infrastructure health: ${infraOk.ok ? 'ready' : infraOk.failed}`)
  if (!infraOk.ok) process.exit(1)
  log(color.dim('  First boot runs migrations + seed inside the app container — expect several minutes.'))
  if (!(await waitForHttp(urls.app, { label: `app ${urls.app}`, timeoutMs: 30 * 60 * 1000, log }))) process.exit(1)
  const mcpOk = await waitForHttp(urls.mcpHealth, { label: 'MCP /health', log })
  const request = openCodeProbeOptions(repoRoot, ctx.env)
  const opencodeOk = await waitForHttp(urls.opencodeHealth, { label: 'OpenCode /global/health', log, request })
  if (mcpOk && opencodeOk) {
    await waitForHttp(urls.opencodeMcpStatus, {
      label: 'OpenCode <-> MCP wiring',
      log,
      request,
      timeoutMs: 2 * 60 * 1000,
      validate: (body) => body.includes('connected'),
    })
  }
  console.log('')
  log(color.bold(color.green('Stack is up.')))
  const rootEnv = path.join(repoRoot, '.env')
  const superEmail = readEnvValue(rootEnv, 'OM_INIT_SUPERADMIN_EMAIL')?.trim() || readEnvValue(rootEnv, 'OM_INIT_DEV_FALLBACK_EMAIL')?.trim() || 'superadmin@acme.com'
  const superPassword = readEnvValue(rootEnv, 'OM_INIT_SUPERADMIN_PASSWORD')?.trim() || readEnvValue(rootEnv, 'OM_INIT_DEV_FALLBACK_PASSWORD')?.trim() || 'password'
  console.log(`  App:      ${color.cyan(urls.app)}  ${color.dim(`(sign in: ${superEmail} / ${superPassword})`)}`)
  console.log(`  OpenCode: ${color.cyan(`http://127.0.0.1:${ports.opencode}`)}`)
  console.log(color.dim('  Manage it with the stop / status / logs subcommands.'))
}

async function commandStop(flags) {
  const mode = resolveMode(flags.mode)
  if (flags.volumes && !flags.yes) {
    console.error('❌ --volumes DELETES all database/search data. Re-run with --yes to confirm.')
    process.exit(1)
  }
  if (mode === 'docker') {
    const down = runCompose(repoRoot, ['down', ...(flags.volumes ? ['--volumes'] : [])], { composeFile: FULLAPP_DEV_COMPOSE_FILE })
    process.exit(down.status ?? 1)
  }
  await stopDetached(repoRoot)
  if (!flags.keepInfra) {
    const docker = detectDocker()
    if (docker.ok) {
      const status = infraDown(repoRoot, { volumes: flags.volumes })
      if (status === 0) console.log(flags.volumes ? '✅ Infra containers stopped and volumes deleted.' : '✅ Infra containers stopped (data preserved).')
      process.exit(status)
    }
  }
  console.log('💡 Infra containers left running (--keep-infra or no docker). Foreground `yarn dev` sessions stop with Ctrl+C.')
}

async function commandStatus(flags) {
  const mode = resolveMode(flags.mode)
  const status = await collectStatus(repoRoot, {
    runCompose: (root, args, opts) => runCompose(root, args, { ...opts, composeFile: mode === 'docker' ? FULLAPP_DEV_COMPOSE_FILE : undefined }),
  })
  printStatus(status)
}

async function commandDoctor(flags) {
  const company = await loadCompanyConfig(repoRoot)
  const runState = readRunState(repoRoot)
  const stackRunning = Boolean(runState && isPidAlive(runState.pid))
  const mode = resolveMode(flags?.mode)
  const checks = await runDoctor(repoRoot, { company, stackRunning, includeContainerProbe: true, mode })
  const ok = printDoctorReport(checks, { company })
  process.exit(ok ? 0 : 2)
}

async function commandReset(flags) {
  const mode = resolveMode(flags.mode)
  console.log('Reset stops the stack, removes containers + volumes (ALL LOCAL DATA), and clears starter state.')
  const confirmed = flags.yes || (await confirm('Continue?', flags))
  if (!confirmed) {
    console.log('Aborted.')
    return
  }
  // Kept env files can disagree with the recreated database (a stale
  // POSTGRES_PASSWORD / DATABASE_URL from a previous volume), but they also
  // hold the pasted LLM provider API key — so removal stays an explicit
  // opt-in and --yes alone never deletes them.
  const removeEnvFiles = flags.yes
    ? false
    : await confirm('Also remove the generated env files (.env, apps/mercato/.env)? They are regenerated with dev defaults on the next run, but the saved LLM API key goes with them.', flags)
  await stopDetached(repoRoot)
  const docker = detectDocker()
  if (docker.ok) {
    const composeFile = mode === 'docker' ? FULLAPP_DEV_COMPOSE_FILE : undefined
    runCompose(repoRoot, ['down', '--volumes'], { composeFile })
    // down only sees THIS project's resources; fixed-name containers/volumes
    // created by another checkout of the repo survive it — sweep by name.
    if (!removeLeftoverComposeResources(repoRoot, { composeFile })) {
      console.warn('❗ Some volumes could not be removed — the next run would reuse the old data. Fix the items above and re-run reset.')
    }
  }
  fs.rmSync(path.join(repoRoot, STARTER_STATE_DIR), { recursive: true, force: true })
  if (removeEnvFiles) {
    fs.rmSync(path.join(repoRoot, '.env'), { force: true })
    fs.rmSync(path.join(repoRoot, 'apps', 'mercato', '.env'), { force: true })
    console.log('   removed .env and apps/mercato/.env')
  }
  console.log('✅ Reset complete. Run the starter again for a fresh environment.')
}

async function commandInfra(flags) {
  const logs = createSetupLogs({ repoRoot, name: 'infra', ...flags })
  const log = (...args) => { console.log(...args); logs.record(...args) }
  logs.start()
  try {
    const docker = detectDocker()
    if (!docker.ok) {
      printInfraProblem({ code: docker.code, detail: docker.reason }, log)
      log('   Full environment audit: yarn om doctor')
      process.exitCode = 2
      return
    }
    if (flags.infraAction === 'down') {
      if (flags.volumes && !flags.yes) {
        log('❌ --volumes DELETES all database/search data. Re-run with --yes to confirm.')
        process.exitCode = 1
        return
      }
      statusLine('info', 'Stopping infrastructure containers', { log })
      const status = await runStreaming('docker', composeArgs(repoRoot, ['down', ...(flags.volumes ? ['--volumes'] : [])]), { cwd: repoRoot, logs })
      if (status !== 0) {
        logs.show('Infrastructure shutdown failed')
        statusLine('fail', `Infrastructure shutdown failed (exit ${status})`, { log })
      } else statusLine('ok', flags.volumes ? 'Infra containers stopped and volumes deleted.' : 'Infra containers stopped (data preserved).', { log })
      process.exitCode = status
      return
    }
    statusLine('info', 'Starting infrastructure containers (first run may pull and build images)', { log })
    ensureOpenCodePassword(repoRoot)
    const outcome = await startInfra(repoRoot, {
      profiles: flags.profiles,
      logs,
      log: (...args) => logs.log(...args),
      beforeUp: () => ensureOpencodeImage({ repoRoot, env: process.env, flags, logs, log: (...args) => logs.log(...args) }),
    })
    if (!outcome.ok) {
      logs.show('Infrastructure startup failed')
      printInfraProblem(outcome.problem, log)
      process.exitCode = 2
      return
    }
    const ports = resolveStackPorts(repoRoot)
    log('')
    log(`✅ Infra containers are up (opencode :${ports.opencode}, postgres :${ports.postgres}, redis :${ports.redis}, meilisearch :${ports.meilisearch}).`)
    log('   Next: yarn dev (starts the app and the MCP server on this machine)')
  } catch (error) {
    logs.show('Infrastructure failed')
    statusLine('fail', error instanceof Error ? error.message : String(error), { log })
    process.exitCode = 1
  } finally {
    logs.stop()
  }
}

function printInfraProblem(problem, options = {}) {
  const log = typeof options === 'function' ? options : console.error
  if (typeof options === 'function') options = {}
  const [title, ...rest] = describeInfraProblem(problem, options)
  log(`❌ ${title}`)
  for (const line of rest) log(` ${line}`)
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2))
  switch (command) {
    case 'up':
      return commandUp(flags)
    case 'stop':
      return commandStop(flags)
    case 'status':
      return commandStatus(flags)
    case 'logs':
      return tailLogs(repoRoot, { follow: flags.follow })
    case 'doctor':
      return commandDoctor(flags)
    case 'reset':
      return commandReset(flags)
    case 'infra':
      return commandInfra(flags)
    default:
      console.error(`Unknown command: ${command}`)
      process.exit(1)
  }
}

try {
  await main()
} catch (error) {
  console.error(`\n❌ Setup failed: ${error instanceof Error ? error.message : String(error)}`)
  printManualSetup({ monorepo: true })
  process.exitCode = 2
}
