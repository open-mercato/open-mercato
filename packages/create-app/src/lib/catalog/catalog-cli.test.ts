import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { main, maybeRunCatalogStep, parseArgs, shouldOfferModulePicker, type CatalogStepRunner } from '../../index.ts'
import { CATALOG_SELECTION_FILE } from './selection.js'
import type { CatalogStepOptions } from './catalog-step.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const packageVersion: string = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')).version
const KSEF = 'yarn mercato module add @fastwhitecat/integration-ksef-direct@0.1.8 --allow-third-party'
const scratchDirs: string[] = []
const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'om-catalog-cli-'))
  scratchDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
})

/** picker.json with the KSeF module verified on the catalog line of this create-mercato-app version. */
function catalogForThisVersion(): unknown {
  const [major, minor] = packageVersion.split('.')
  const line = `${Number(major)}.${Number(minor)}`
  return {
    schemaVersion: 1,
    generatedAt: '2026-10-28T00:00:00.000Z',
    lines: [line],
    modules: [
      {
        id: 'integration_ksef_direct',
        from: '@fastwhitecat/integration-ksef-direct',
        title: 'KSeF Integration',
        description: 'Sends and receives Polish structured e-invoices through the KSeF API v2.',
        requires: ['integrations'],
        source: 'third-party',
        locator: 'npm:@fastwhitecat/integration-ksef-direct',
        license: { spdx: 'MIT', kind: 'osi' },
        tier: 'verified',
        verifiedOn: [line],
        install: KSEF,
        installByLine: { [line]: KSEF },
      },
    ],
  }
}

/** Runs `main` in a fresh directory with a stubbed fetch, capturing its output and every catalog request. */
async function runMain(argv: string[], catalog: () => unknown = catalogForThisVersion) {
  const cwd = scratchDir()
  const requests: string[] = []
  const output: string[] = []
  const originalCwd = process.cwd()
  const originalFetch = globalThis.fetch
  const originalLog = console.log
  const originalUrl = process.env.OM_MODULES_PICKER_URL
  delete process.env.OM_MODULES_PICKER_URL
  globalThis.fetch = (async (url: string | URL | Request) => {
    requests.push(String(url))
    return new Response(JSON.stringify(catalog()), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  console.log = (...args: unknown[]) => {
    output.push(args.map((arg) => String(arg)).join(' ').replace(/\u001b\[[0-9;]*m/g, ''))
  }
  process.chdir(cwd)
  try {
    await main(argv)
  } finally {
    process.chdir(originalCwd)
    globalThis.fetch = originalFetch
    console.log = originalLog
    if (originalUrl === undefined) delete process.env.OM_MODULES_PICKER_URL
    else process.env.OM_MODULES_PICKER_URL = originalUrl
  }
  return { cwd, requests, output }
}

test('parseArgs reads --modules, --module-picker and --no-module-picker', () => {
  assert.equal(parseArgs(['my-app', '--modules', 'a,b']).options.modules, 'a,b')
  assert.equal(parseArgs(['my-app', '--module-picker']).options.modulePicker, true)
  assert.equal(parseArgs(['my-app', '--no-module-picker']).options.modulePicker, false)
  assert.equal(parseArgs(['my-app', '--module-picker', '--no-module-picker']).options.modulePicker, false, 'the last flag wins')
  const plain = parseArgs(['my-app'])
  assert.equal(plain.appName, 'my-app')
  assert.equal(plain.options.modules, undefined)
  assert.equal(plain.options.modulePicker, undefined, 'no flag leaves the choice to shouldOfferModulePicker')
})

test('shouldOfferModulePicker offers the picker in a terminal when no --preset or --modules is given', () => {
  const readyApp = { kind: 'github', owner: 'some-agency', repo: 'ready-app-marketplace' } as unknown as Parameters<typeof shouldOfferModulePicker>[1]
  const offer = (argv: string[], interactive: boolean, source: Parameters<typeof shouldOfferModulePicker>[1] = null) =>
    shouldOfferModulePicker(parseArgs(['my-app', ...argv]).options, source, interactive)
  assert.equal(offer([], true), true)
  assert.equal(offer([], false), false, 'never without a terminal')
  assert.equal(offer(['--preset', 'classic'], true), false, 'a preset on the command line keeps the old flow')
  assert.equal(offer(['--preset', 'crm'], true), false)
  assert.equal(offer(['--modules', 'x'], true), false, '--modules already says what to add')
  assert.equal(offer([], true, readyApp), false, 'ready apps keep their own module set')
  assert.equal(offer(['--no-module-picker'], true), false)
  assert.equal(offer(['--module-picker', '--preset', 'crm'], true), true, '--module-picker still works with a preset')
  assert.equal(offer(['--module-picker'], false), true, 'an explicit --module-picker without a terminal warns in the catalog step')
})

test('parseArgs refuses --modules without a value', () => {
  assert.throws(() => parseArgs(['my-app', '--modules']), /Option --modules requires a value/)
  assert.throws(() => parseArgs(['my-app', '--modules', '--module-picker']), /Option --modules requires a value/)
})

test('main refuses the catalog flags with --app and --app-url before scaffolding', async () => {
  for (const argv of [
    ['my-prm', '--app', 'prm', '--modules', 'x'],
    ['my-marketplace', '--app-url', 'https://github.com/some-agency/ready-app-marketplace', '--module-picker'],
  ]) {
    const cwd = scratchDir()
    const originalCwd = process.cwd()
    process.chdir(cwd)
    try {
      await assert.rejects(main(argv), /--modules and --module-picker are not supported with --app\/--app-url/)
    } finally {
      process.chdir(originalCwd)
    }
    assert.equal(existsSync(join(cwd, argv[0] as string)), false)
  }
})

test('main never fetches the module catalog without a terminal, --modules or --module-picker', async () => {
  // node --test runs without a terminal, so the picker is not offered by default here.
  assert.ok(!(process.stdin.isTTY && process.stdout.isTTY), 'this test needs a run without a terminal')
  const { cwd, requests, output } = await runMain(['plain-app', '--agents', 'none', '--no-init-git'])
  assert.deepEqual(requests, [])
  assert.ok(existsSync(join(cwd, 'plain-app', 'package.json')))
  assert.equal(existsSync(join(cwd, 'plain-app', CATALOG_SELECTION_FILE)), false)
  assert.ok(!output.some((line) => line.includes('Modules you planned from the catalog')))
})

test('main plans --modules from the catalog and prints their commands in the next steps', async () => {
  const { cwd, requests, output } = await runMain(['catalog-app', '--agents', 'none', '--no-init-git', '--modules', ' integration_ksef_direct , integration_ksef_direct'])
  assert.deepEqual(requests, ['https://modules.openmercato.com/picker.json'])
  const saved = JSON.parse(readFileSync(join(cwd, 'catalog-app', CATALOG_SELECTION_FILE), 'utf8'))
  assert.deepEqual(saved.commands, [KSEF])
  const heading = output.indexOf('Modules you planned from the catalog:')
  assert.ok(heading > 0)
  assert.ok(output.slice(heading).includes(`  ${KSEF}`))
})

test('maybeRunCatalogStep skips the step without flags and passes a preset other than classic', async () => {
  const calls: CatalogStepOptions[] = []
  const run: CatalogStepRunner = async (options) => {
    calls.push(options)
    return { commands: ['cmd'], selectionFile: null, commandWarnings: { cmd: 'careful' } }
  }
  assert.deepEqual(await maybeRunCatalogStep('/tmp/unused', 'crm', null, false, run), { commands: [], commandWarnings: {} })
  assert.equal(calls.length, 0)

  assert.deepEqual(await maybeRunCatalogStep('/tmp/app', 'crm', ['x'], false, run), {
    commands: ['cmd'],
    commandWarnings: { cmd: 'careful' },
  })
  const crm = calls[0] as CatalogStepOptions
  assert.equal(crm.targetDir, '/tmp/app')
  assert.deepEqual(crm.requested, ['x'])
  assert.equal(crm.version, packageVersion)
  assert.ok(crm.presetModuleIds?.includes('customers'))
  assert.ok(crm.presetModuleIds?.includes('ai_assistant'))
  assert.ok(crm.presetModules?.some((entry) => entry.id === 'search' && entry.from === '@open-mercato/search'))
  assert.equal(crm.ask, null)

  await maybeRunCatalogStep('/tmp/app', 'classic', null, true, run)
  const classic = calls[1] as CatalogStepOptions
  assert.equal(classic.presetModuleIds, null)
  assert.equal(classic.presetModules, null)
  assert.equal(classic.picker, true)
  assert.equal(classic.ask, null, 'a run without a terminal gets no prompt')
  assert.equal(classic.searchablePrompt, null)
})

const PACKAGE_ROOT = join(__dirname, '..', '..', '..')
const CLI_ENTRY = join(PACKAGE_ROOT, 'src', 'index.ts')
const TSX_LOADER = import.meta.resolve('tsx')

const PTY_DRIVER_PY = `
import codecs, fcntl, json, os, pty, re, select, struct, subprocess, sys, termios, time

ANSI_RE = re.compile(r'\\x1b\\[[0-9;?]*[A-Za-z]|\\x1b\\][^\\x07]*\\x07')

def strip_ansi(text):
    return ANSI_RE.sub('', text)

cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', cfg.get('rows', 30), cfg.get('cols', 120), 0, 0))
env = os.environ.copy()
env.update(cfg.get('env', {}))
proc = subprocess.Popen(
    cfg['cmd'],
    cwd=cfg['cwd'],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=env,
    close_fds=True,
)
os.close(slave)

chunks = []
decoder = codecs.getincrementaldecoder('utf-8')('replace')
step_cursor = 0
steps = cfg.get('steps', [])
step_index = 0
deadline = time.monotonic() + cfg.get('timeoutSec', 30)

def read_available(timeout):
    r, _, _ = select.select([master], [], [], timeout)
    if not r:
        return False
    try:
        data = os.read(master, 4096)
    except OSError:
        return False
    if not data:
        return False
    chunks.append(decoder.decode(data))
    return True

try:
    while time.monotonic() < deadline:
        read_available(0.05)
        plain = strip_ansi(''.join(chunks))
        if step_index < len(steps):
            step = steps[step_index]
            wait_for = step.get('waitFor')
            if wait_for is None or wait_for in plain[step_cursor:]:
                delay_ms = step.get('delayMs', 0)
                if delay_ms > 0:
                    time.sleep(delay_ms / 1000.0)
                send = step.get('send')
                if send is not None:
                    os.write(master, send.encode('utf-8'))
                step_cursor = len(plain)
                step_index += 1
                continue
        if proc.poll() is not None:
            while read_available(0.05):
                pass
            break
    else:
        proc.kill()
        proc.wait()
        raise SystemExit(json.dumps({
            'timedOut': True,
            'stepIndex': step_index,
            'output': strip_ansi(''.join(chunks)),
            'exitCode': proc.returncode,
        }))
finally:
    try:
        os.close(master)
    except OSError:
        pass

raw = ''.join(chunks)
print(json.dumps({
    'timedOut': False,
    'stepIndex': step_index,
    'output': strip_ansi(raw).replace('\\r\\n', '\\n').replace('\\r', ''),
    'raw': raw,
    'exitCode': proc.returncode,
}))
`

type PtyStep = { waitFor?: string; send?: string; delayMs?: number }
type PtyResult = { timedOut: boolean; stepIndex: number; output: string; raw: string; exitCode: number | null }

function hasPythonPty(): boolean {
  const probe = spawnSync('python3', ['-c', 'import pty, termios'], { encoding: 'utf8' })
  return probe.status === 0
}

async function runCliInPty(options: {
  cwd: string
  args: string[]
  env: Record<string, string>
  steps: PtyStep[]
  timeoutSec?: number
  cols?: number
  rows?: number
}): Promise<PtyResult> {
  const payload = JSON.stringify({
    cmd: [process.execPath, '--import', TSX_LOADER, CLI_ENTRY, ...options.args],
    cwd: options.cwd,
    env: options.env,
    steps: options.steps,
    timeoutSec: options.timeoutSec ?? 30,
    cols: options.cols,
    rows: options.rows,
  })
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('python3', ['-c', PTY_DRIVER_PY], { stdio: ['pipe', 'pipe', 'pipe'] })
    const outChunks: string[] = []
    const errChunks: string[] = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('PTY driver timed out'))
    }, ((options.timeoutSec ?? 30) + 5) * 1000)
    child.stdout.on('data', (chunk) => outChunks.push(chunk.toString('utf8')))
    child.stderr.on('data', (chunk) => errChunks.push(chunk.toString('utf8')))
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve({ stdout: outChunks.join(''), stderr: errChunks.join('') })
    })
    child.stdin.end(payload)
  })
  const text = (stdout || stderr).trim()
  const parsed = JSON.parse(text) as PtyResult
  if (parsed.timedOut) {
    assert.fail(`PTY run timed out at step ${parsed.stepIndex}.\nOutput:\n${parsed.output}`)
  }
  return parsed
}

function ptyCatalogFixture(): { line: string; body: Record<string, unknown> } {
  const [major, minor] = packageVersion.split('.')
  const line = `${Number(major)}.${Number(minor)}`
  const collision = 'A module in this preset owns the same backend route.'
  const cmd = (pkg: string, version: string, thirdParty = true) =>
    `yarn mercato module add ${pkg}@${version}${thirdParty ? ' --allow-third-party' : ''}`
  const s3Cmd = `yarn add @open-mercato/storage-s3@${line}.0 && echo OM_ENABLE_STORAGE_S3=true >> .env && yarn generate`
  return {
    line,
    body: {
      schemaVersion: 1,
      generatedAt: '2026-11-05T00:00:00.000Z',
      lines: [line],
      modules: [
        {
          id: 'tax_gateway',
          from: '@ledger-labs-demo/tax-gateway',
          title: 'Tax Gateway',
          description: 'Tax calculation gateway.',
          requires: ['sales'],
          source: 'third-party',
          locator: 'npm:@ledger-labs-demo/tax-gateway',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'verified',
          verifiedOn: [line],
          install: cmd('@ledger-labs-demo/tax-gateway', '1.2.0'),
          installByLine: { [line]: cmd('@ledger-labs-demo/tax-gateway', '1.2.0') },
        },
        {
          id: 'data_sync',
          from: '@northstar-demo/data-sync',
          title: 'Durable Data Sync',
          description: 'Durable sync jobs.',
          requires: ['@northstar-demo/durable-work'],
          source: 'third-party',
          locator: 'npm:@northstar-demo/data-sync',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'listed',
          verifiedOn: [line],
          install: cmd('@northstar-demo/data-sync', '1.2.0'),
          installByLine: { [line]: cmd('@northstar-demo/data-sync', '1.2.0') },
          conflictsWith: ['customers'],
          warning: collision,
        },
        {
          id: 'durable_work',
          from: '@northstar-demo/durable-work',
          title: 'Durable Work',
          description: 'Durable leased workers.',
          requires: [],
          source: 'third-party',
          locator: 'npm:@northstar-demo/durable-work',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'verified',
          verifiedOn: [line],
          install: cmd('@northstar-demo/durable-work', '1.2.0'),
          installByLine: { [line]: cmd('@northstar-demo/durable-work', '1.2.0') },
        },
        {
          id: 'gateway_stripe',
          from: '@open-mercato/gateway-stripe',
          title: 'Stripe Payment Gateway',
          description: 'Stripe payments.',
          requires: [],
          source: 'official',
          locator: 'npm:@open-mercato/gateway-stripe',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'verified',
          verifiedOn: [line],
          install: cmd('@open-mercato/gateway-stripe', `${line}.0`, false),
          installByLine: { [line]: cmd('@open-mercato/gateway-stripe', `${line}.0`, false) },
        },
        {
          id: 'records_export',
          from: '@ledger-labs-demo/records-export',
          title: 'Records Export',
          description: 'Export records.',
          requires: ['customers'],
          source: 'community',
          locator: 'npm:@ledger-labs-demo/records-export',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'listed',
          verifiedOn: [line],
          install: cmd('@ledger-labs-demo/records-export', '1.4.0'),
          installByLine: { [line]: cmd('@ledger-labs-demo/records-export', '1.4.0') },
        },
        {
          id: 'records_export',
          from: '@northstar-demo/records-export',
          title: 'Records Export',
          description: 'Export records (Northstar).',
          requires: [],
          source: 'community',
          locator: 'npm:@northstar-demo/records-export',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'listed',
          verifiedOn: [line],
          install: cmd('@northstar-demo/records-export', '2.1.0'),
          installByLine: { [line]: cmd('@northstar-demo/records-export', '2.1.0') },
        },
        {
          id: 'storage_s3',
          from: '@open-mercato/storage-s3',
          title: 'S3-Compatible Storage',
          description: 'S3 attachments.',
          requires: [],
          source: 'official',
          locator: 'npm:@open-mercato/storage-s3',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'verified',
          verifiedOn: [line],
          install: s3Cmd,
          installByLine: { [line]: s3Cmd },
        },
        {
          id: 'search',
          from: '@open-mercato/search',
          title: 'Search',
          description: 'Already enabled in CRM preset.',
          requires: [],
          source: 'official',
          locator: 'npm:@open-mercato/search',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'verified',
          verifiedOn: [line],
          install: `yarn add @open-mercato/search@${line}.0`,
          installByLine: { [line]: `yarn add @open-mercato/search@${line}.0` },
        },
        {
          id: 'report_export',
          from: '@northstar-demo/report-export',
          title: 'Report Export',
          description: 'Verified without line command.',
          requires: [],
          source: 'third-party',
          locator: 'npm:@northstar-demo/report-export',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: 'verified',
          verifiedOn: [line],
          install: 'not a valid command',
          installByLine: { [line]: 'not a valid command' },
        },
        {
          id: 'sales',
          from: '@open-mercato/core',
          title: 'Sales',
          description: 'Core sales module.',
          requires: [],
          source: 'core',
          locator: 'npm:@open-mercato/core',
          license: { spdx: 'MIT', kind: 'osi' },
          tier: null,
          verifiedOn: [],
          install: 'yarn mercato module enable @open-mercato/core --module sales',
          installByLine: {},
        },
      ],
    },
  }
}

async function startCatalogServer(body: Record<string, unknown>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/picker.json`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

test('PTY searchable picker matches numbered fallback output, indentation and saved plan for identical selections', { skip: !hasPythonPty() }, async () => {
  const { line, body } = ptyCatalogFixture()
  const server = await startCatalogServer(body)
  try {
    const cwdSearch = scratchDir()
    const searchRun = await runCliInPty({
      cwd: cwdSearch,
      args: ['my-app', '--preset', 'crm', '--module-picker', '--agents', 'none', '--no-init-git'],
      env: { OM_MODULES_PICKER_URL: server.url, TERM: 'xterm-256color', NO_COLOR: '1' },
      steps: [
        { waitFor: 'Search modules:', send: 'zzz' },
        { waitFor: 'No matching modules.', send: '\x15' },
        { waitFor: '7 of 7 modules · 0 selected', send: 'durable data' },
        { waitFor: '1 of 7 modules · 0 selected', send: '\x1b[B' },
        { delayMs: 40, send: ' ' },
        { waitFor: '1 of 7 modules · 1 selected', send: '\x1b' },
        { waitFor: '7 of 7 modules · 1 selected', send: 'northstar-demo/records' },
        { waitFor: '@northstar-demo/records-export', send: '\x1b[B' },
        { delayMs: 40, send: ' ' },
        { waitFor: '1 of 7 modules · 2 selected', send: '\x15' },
        { waitFor: '7 of 7 modules · 2 selected', send: 'tax' },
        { waitFor: '1 of 7 modules · 2 selected', send: '\x1b[B' },
        { delayMs: 40, send: ' ' },
        { waitFor: '1 of 7 modules · 3 selected', send: '\r' },
      ],
    })
    assert.equal(searchRun.exitCode, 0, searchRun.output)

    const cwdNumbered = scratchDir()
    const numberedRun = await runCliInPty({
      cwd: cwdNumbered,
      args: ['my-app', '--preset', 'crm', '--module-picker', '--agents', 'none', '--no-init-git'],
      env: { OM_MODULES_PICKER_URL: server.url, TERM: 'dumb', NO_COLOR: '1' },
      steps: [
        { waitFor: 'Numbers to add, comma-separated [none]:', send: '2, 6, 1\r' },
      ],
    })
    assert.equal(numberedRun.exitCode, 0, numberedRun.output)

    // Saved selection plans must be byte-for-byte identical.
    const searchPlanRaw = readFileSync(join(cwdSearch, 'my-app', CATALOG_SELECTION_FILE), 'utf8')
    const numberedPlanRaw = readFileSync(join(cwdNumbered, 'my-app', CATALOG_SELECTION_FILE), 'utf8')
    assert.equal(searchPlanRaw, numberedPlanRaw)

    const saved = JSON.parse(searchPlanRaw) as {
      schemaVersion: number
      line: string
      modules: { id: string; from: string; reason: string }[]
      commands: string[]
    }
    assert.equal(saved.schemaVersion, 1)
    assert.equal(saved.line, line)
    assert.deepEqual(
      saved.modules.map((entry) => `${entry.from}#${entry.id}:${entry.reason}`),
      [
        '@northstar-demo/durable-work#durable_work:required',
        '@northstar-demo/data-sync#data_sync:requested',
        '@northstar-demo/records-export#records_export:requested',
        '@ledger-labs-demo/tax-gateway#tax_gateway:requested',
      ],
    )
    // Nothing is installed during scaffolding.
    assert.equal(existsSync(join(cwdSearch, 'my-app', 'node_modules')), false)
    const pkgJson = readFileSync(join(cwdSearch, 'my-app', 'package.json'), 'utf8')
    assert.ok(!pkgJson.includes('@northstar-demo/data-sync'))

    // Post-confirmation output (plan report, warnings, success, next steps, commands) must match exactly,
    // preserving 2-, 3- and 4-space indentation.
    const marker = 'tax_gateway requires sales,'
    const searchTail = searchRun.output.slice(searchRun.output.indexOf(marker)).trim()
    const numberedTail = numberedRun.output.slice(numberedRun.output.indexOf(marker)).trim()
    assert.ok(searchRun.output.includes(marker), 'expected unmet core requirement warning in searchable output')
    assert.equal(searchTail, numberedTail)
    assert.ok(searchRun.output.includes('   Not listed: 1 catalog module the app already registers in src/modules.ts.'))
    assert.ok(searchTail.includes('  durable_work from @northstar-demo/durable-work'))
    assert.ok(searchTail.includes('    Warning: A module in this preset owns the same backend route.'))
    assert.ok(searchTail.includes('  # Warning: A module in this preset owns the same backend route.'))
    assert.ok(searchTail.includes('  yarn mercato module add @northstar-demo/durable-work@1.2.0 --allow-third-party'))
    assert.ok(searchTail.includes('Success! Created my-app'))
    // Optional CRM capabilities stay in the preset output before the picker, never inside the catalog plan.
    if (searchRun.output.includes('Inactive optional capabilities')) {
      assert.ok(searchRun.output.indexOf('Inactive optional capabilities') < searchRun.output.indexOf('Modules from the Open Mercato Modules catalog'))
      assert.ok(!searchPlanRaw.includes('customer_accounts'))
      assert.ok(!searchPlanRaw.includes('resources'))
    }
  } finally {
    await server.close()
  }
})

test('PTY redraw fits wrapped rows and warnings on 80-column terminals', { skip: !hasPythonPty() }, async () => {
  const { body } = ptyCatalogFixture()
  const warning = 'A module in this preset owns the same backend route. Choose only one of the conflicting modules.'
  const modules = body.modules as Record<string, unknown>[]
  for (const entry of modules.slice(0, 7)) {
    entry.title = `${entry.title} with a title long enough to wrap on eighty-column terminals`
    entry.warning = warning
    entry.conflictsWith = []
  }
  const server = await startCatalogServer(body)
  try {
    for (const rows of [24, 15]) {
      const cols = 80
      const result = await runCliInPty({
        cwd: scratchDir(),
        args: ['narrow-picker-app', '--preset', 'empty', '--module-picker', '--agents', 'none', '--no-init-git'],
        env: { OM_MODULES_PICKER_URL: server.url, TERM: 'xterm-256color', NO_COLOR: '1' },
        cols,
        rows,
        steps: [
          { waitFor: 'Search modules:', send: '\x1b[B\x1b[B\x1b[B ' },
          { waitFor: '1 selected', send: '\r' },
        ],
      })
      assert.equal(result.exitCode, 0, result.output)
      assert.match(result.output, /\[x\] 3\. durable_work/)
      const start = result.raw.search(/^ +> Search modules: /m)
      assert.ok(start >= 0, 'initial search frame is present')
      const frames = result.raw.slice(start).split(/\x1b\[(\d+)A\r\x1b\[J/)
      assert.equal(frames.length, 9, result.raw)
      for (let frameIndex = 0; frameIndex < frames.length - 1; frameIndex += 2) {
        const [frame, cursorUp] = frames.slice(frameIndex, frameIndex + 2) as [string, string]
        const lines = frame.split('\r\n').slice(0, -1)
        const wrappedRows = lines.reduce((total, line) => total + Math.max(1, Math.ceil(line.length / cols)), 0)
        assert.ok(wrappedRows < rows, `frame has ${wrappedRows} physical rows in a ${rows}-row terminal`)
        assert.equal(Number(cursorUp), wrappedRows)
        assert.ok(frame.includes('Warning:'))
      }
    }
  } finally {
    await server.close()
  }
})

test('PTY searchable picker supports empty confirmation and both pickers explain Ctrl+C cancellation', { skip: !hasPythonPty() }, async () => {
  const { body } = ptyCatalogFixture()
  const server = await startCatalogServer(body)
  try {
    const cwdEmpty = scratchDir()
    const emptyRun = await runCliInPty({
      cwd: cwdEmpty,
      args: ['empty-pick-app', '--preset', 'crm', '--module-picker', '--agents', 'none', '--no-init-git'],
      env: { OM_MODULES_PICKER_URL: server.url, TERM: 'xterm-256color', NO_COLOR: '1' },
      steps: [{ waitFor: 'Search modules:', send: '\r' }],
    })
    assert.equal(emptyRun.exitCode, 0, emptyRun.output)
    assert.ok(emptyRun.output.includes('Success! Created empty-pick-app'))
    assert.equal(existsSync(join(cwdEmpty, 'empty-pick-app', CATALOG_SELECTION_FILE)), false)
    assert.ok(!emptyRun.output.includes('Modules you planned from the catalog:'))

    for (const [term, prompt] of [['xterm-256color', 'Search modules:'], ['dumb', 'Numbers to add']]) {
      const cwdCancel = scratchDir()
      const target = join(realpathSync(cwdCancel), 'cancel-pick-app')
      const cancelRun = await runCliInPty({
        cwd: cwdCancel,
        args: ['cancel-pick-app', '--preset', 'crm', '--module-picker', '--agents', 'none', '--no-init-git'],
        env: { OM_MODULES_PICKER_URL: server.url, TERM: term, NO_COLOR: '1' },
        steps: [{ waitFor: prompt, send: '\x03' }],
      })
      assert.equal(cancelRun.exitCode, 130, cancelRun.output)
      assert.ok(cancelRun.output.includes(`Module picker cancelled. The scaffold was kept at ${target}.`))
      assert.ok(!cancelRun.output.includes('Success! Created cancel-pick-app'))
      assert.equal(existsSync(join(target, 'package.json')), true)
      assert.equal(existsSync(join(target, CATALOG_SELECTION_FILE)), false)
    }
  } finally {
    await server.close()
  }
})
