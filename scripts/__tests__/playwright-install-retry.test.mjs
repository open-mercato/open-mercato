import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const RETRY_SCRIPT = path.resolve('scripts/ci/playwright-install-with-retry.sh')
const WORKFLOWS_DIR = path.resolve('.github/workflows')

const APT_FETCH_FAILURE_OUTPUT = [
  'Installing dependencies...',
  'Err:3 https://security.ubuntu.com/ubuntu resolute/main amd64v3 fonts-freefont-ttf all 20211204+svn4273-4build1',
  '  Could not wait for server fd - select (11: Resource temporarily unavailable) [IP: 91.189.91.82 443]',
  'E: Failed to fetch https://security.ubuntu.com/ubuntu/pool/main/f/fonts-freefont/fonts-freefont-ttf_20211204%2bsvn4273-4build1_all.deb',
  'E: Unable to fetch some archives, maybe run apt update or try with --fix-missing?',
  'Failed to install browsers',
  'Error: Installation process exited with code: 100',
]

function withStub(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-install-retry-'))
  try {
    return body(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function writeStub(dir, { lines, exitCode, succeedFromAttempt }) {
  const stubPath = path.join(dir, 'stub.sh')
  const counterPath = path.join(dir, 'attempts')
  const outputPath = path.join(dir, 'output.txt')
  const gate =
    succeedFromAttempt === undefined
      ? ''
      : `if [ "$attempts" -ge ${succeedFromAttempt} ]; then echo "Chromium downloaded"; exit 0; fi\n`

  fs.writeFileSync(outputPath, `${lines.join('\n')}\n`)
  fs.writeFileSync(
    stubPath,
    [
      '#!/usr/bin/env bash',
      `attempts=$(cat ${JSON.stringify(counterPath)} 2>/dev/null || echo 0)`,
      'attempts=$((attempts + 1))',
      `echo "$attempts" > ${JSON.stringify(counterPath)}`,
      `${gate}cat ${JSON.stringify(outputPath)}`,
      `exit ${exitCode}`,
    ].join('\n'),
    { mode: 0o755 }
  )

  return { stubPath, readAttempts: () => Number(fs.readFileSync(counterPath, 'utf8').trim()) }
}

function runRetryScript(stubPath, env = {}) {
  return spawnSync('bash', [RETRY_SCRIPT, stubPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PLAYWRIGHT_INSTALL_RETRY_SLEEP: '0',
      PLAYWRIGHT_INSTALL_SKIP_APT_REFRESH: '1',
      ...env,
    },
  })
}

test('an apt mirror fetch failure is retried and the rerun succeeds', () => {
  withStub((dir) => {
    const { stubPath, readAttempts } = writeStub(dir, {
      lines: APT_FETCH_FAILURE_OUTPUT,
      exitCode: 1,
      succeedFromAttempt: 2,
    })

    const result = runRetryScript(stubPath)

    assert.equal(result.status, 0, 'a transient mirror outage must not fail the job when a rerun succeeds')
    assert.equal(readAttempts(), 2, 'the wrapper must rerun the install exactly once after the fetch failure')
  })
})

test('a fetch failure that never clears gives up after the configured attempts', () => {
  withStub((dir) => {
    const { stubPath, readAttempts } = writeStub(dir, { lines: APT_FETCH_FAILURE_OUTPUT, exitCode: 1 })

    const result = runRetryScript(stubPath, { PLAYWRIGHT_INSTALL_MAX_ATTEMPTS: '3' })

    assert.equal(result.status, 1, 'a persistent mirror outage must still fail the job')
    assert.equal(readAttempts(), 3, 'the wrapper must stop at PLAYWRIGHT_INSTALL_MAX_ATTEMPTS')
  })
})

test('a failure without an apt fetch signature fails fast with its own exit code', () => {
  withStub((dir) => {
    const { stubPath, readAttempts } = writeStub(dir, {
      lines: ['Error: Unknown browser: chromiumx', 'Failed to install browsers'],
      exitCode: 7,
    })

    const result = runRetryScript(stubPath)

    assert.equal(result.status, 7, 'a real install error must keep the command exit code')
    assert.equal(readAttempts(), 1, 'a non-network failure is deterministic and must not be retried')
  })
})

test('an invalid attempt limit falls back to the default instead of retrying forever', () => {
  withStub((dir) => {
    const { stubPath, readAttempts } = writeStub(dir, { lines: APT_FETCH_FAILURE_OUTPUT, exitCode: 1 })

    const result = runRetryScript(stubPath, { PLAYWRIGHT_INSTALL_MAX_ATTEMPTS: 'abc' })

    assert.equal(result.status, 1, 'a persistent mirror outage must still fail the job')
    assert.equal(readAttempts(), 3, 'a non-numeric PLAYWRIGHT_INSTALL_MAX_ATTEMPTS must fall back to the default of 3')
  })
})

test('the wrapper refuses to run without a command', () => {
  const result = spawnSync('bash', [RETRY_SCRIPT], { encoding: 'utf8' })

  assert.equal(result.status, 2, 'an empty invocation is a wiring mistake, not a passing install')
})

test('every workflow Playwright browser install routes through the retry wrapper', () => {
  const installs = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => {
      const workflow = parse(fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8'))
      return Object.entries(workflow?.jobs ?? {}).flatMap(([jobName, job]) =>
        (job?.steps ?? [])
          .flatMap((step) => step.uses?.endsWith('/.github/actions/setup-playwright')
            ? parse(fs.readFileSync('.github/actions/setup-playwright/action.yml', 'utf8')).runs.steps
            : [step])
          .filter((step) => typeof step?.run === 'string' && /playwright install(?:\s|$|-deps\b)/.test(step.run))
          .map((step) => ({ location: `${file} › ${jobName}`, run: step.run }))
      )
    })

  assert.ok(installs.length >= 4, 'expected the CI, preset-boot and snapshot workflows to install Playwright browsers')

  for (const { location, run } of installs) {
    assert.match(
      run,
      /scripts\/ci\/playwright-install-with-retry\.sh/,
      `${location} installs Playwright browsers without the retry wrapper, so an apt mirror timeout would fail it outright`
    )
  }
})

test('npm snapshot previews load the Playwright action from the workflow commit', () => {
  const workflow = parse(fs.readFileSync(path.join(WORKFLOWS_DIR, 'npm-snapshot-preview.yml'), 'utf8'))
  const steps = workflow.jobs['standalone-integration'].steps
  const setup = steps.find((step) => step.name === 'Setup Playwright Chromium')
  const checkout = steps.find((step) => step.with?.ref === '${{ github.workflow_sha }}')
  assert.ok(steps.indexOf(checkout) >= 0 && steps.indexOf(checkout) < steps.indexOf(setup))
  assert.equal(checkout.with['persist-credentials'], false)
  assert.equal(setup.uses, `./${checkout.with.path}/.github/actions/setup-playwright`)
  assert.match(checkout.with['sparse-checkout'], /\/\.github\/actions\/setup-playwright\//)
  assert.match(checkout.with['sparse-checkout'], /\/scripts\/ci\/playwright-install-with-retry\.sh/)
})

test('cold Chromium installation also goes through the shared-library gate', () => {
  const action = parse(fs.readFileSync('.github/actions/setup-playwright/action.yml', 'utf8'))
  const steps = action.runs.steps
  const install = steps.find((step) => step.name === 'Install Playwright Chromium')
  const libraries = steps.find((step) => step.name === 'Check Chromium shared libraries')
  assert.ok(install && libraries && steps.indexOf(install) < steps.indexOf(libraries))
  assert.match(install.run, /yarn playwright install chromium/)
  assert.equal(libraries.if, "inputs.install-deps == 'true'")
  assert.doesNotMatch(install.run + libraries.run, /--with-deps/)
  assert.match(libraries.run, /ldd "\$chromium"/)
  assert.match(libraries.run, /yarn playwright install-deps chromium/)
})
