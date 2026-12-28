import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflowsDirectory = new URL('../../.github/workflows/', import.meta.url)
const actionsDirectory = new URL('../../.github/actions/', import.meta.url)
const sensitiveName = /passw(?:or)?d|secret|token|credential|pepper|api_?key|(?:^|_)key$|share_?url|preview_?url|admin_?email/i
const publicFile = />>?\s*"?\$\{?GITHUB_(?:OUTPUT|STEP_SUMMARY)\}?"?/
const environmentFile = />>?\s*"?\$\{?GITHUB_ENV\}?"?/
const privateFile = />>?\s*"?(?!&|\$\{?GITHUB_|\/dev\/std)[\w./$]/

function sensitiveVariables(text) {
  return [...text.matchAll(/(?<!\\)\$\{?([A-Za-z_]\w*)/g)]
    .map(([, name]) => name)
    .filter((name) => sensitiveName.test(name))
}

function findExposures(script) {
  const lines = script.replace(/\\\n\s*/g, ' ').split('\n')
  const masked = new Set()
  const exposures = []
  let groupStart = -1

  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === '{') groupStart = index
    if (trimmed.startsWith('}')) groupStart = -1

    const mask = trimmed.match(/^echo "::add-mask::\$\{?(\w+)\}?"$/)
    if (mask) {
      masked.add(mask[1])
      return
    }

    if (!/^(?:echo|printf)\b/.test(trimmed)) return
    const variables = sensitiveVariables(trimmed)
    const secretExpression = /\$\{\{\s*secrets\./.test(trimmed)
    if (variables.length === 0 && !secretExpression) return

    const closing = groupStart >= 0 ? lines.slice(index).find((candidate) => candidate.trim().startsWith('}')) ?? '' : ''
    const destination = `${trimmed} ${closing}`
    if (publicFile.test(destination) || /\btee\b/.test(destination)) {
      exposures.push(trimmed)
    } else if (environmentFile.test(destination)) {
      if (secretExpression || variables.some((name) => !masked.has(name))) exposures.push(trimmed)
    } else if (!privateFile.test(destination)) {
      exposures.push(trimmed)
    }
  })

  return exposures
}

function readDefinitions() {
  const workflows = readdirSync(workflowsDirectory)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => ({ name, source: readFileSync(new URL(name, workflowsDirectory), 'utf8') }))
  const actions = readdirSync(actionsDirectory)
    .map((name) => ({ name: `actions/${name}`, file: new URL(`${name}/action.yml`, actionsDirectory) }))
    .filter(({ file }) => existsSync(file))
    .map(({ name, file }) => ({ name, source: readFileSync(file, 'utf8') }))
  return [...workflows, ...actions].map(({ name, source }) => ({ name, definition: parse(source) }))
}

const definitions = readDefinitions()

function jobsOf(definition) {
  return definition.jobs ? Object.values(definition.jobs) : [definition.runs]
}

test('the exposure check recognizes the ways a credential reaches a public run', () => {
  const exposed = [
    'echo "admin_password=$PREVIEW_ADMIN_PASSWORD" >> "$GITHUB_OUTPUT"',
    'echo "KEY=$encryption_key" >> "$GITHUB_ENV"',
    'echo "$JWT_SECRET"',
    'echo "$API_TOKEN" >&2',
    'printf "%s" "${ADMIN_PASSWORD}" | tee log.txt',
    'echo "${{ secrets.DEPLOY }}"',
    '{\n  echo "PREVIEW_ADMIN_PASSWORD=$admin_password"\n} >> "$GITHUB_ENV"',
    '{\n  printf -- "- Password: %s" "$PREVIEW_ADMIN_PASSWORD"\n} | tee -a "$GITHUB_STEP_SUMMARY"',
    '{\n  printf -- "- Shared preview: %s" \\\n    "$PREVIEW_URL"\n} | tee -a "$GITHUB_STEP_SUMMARY"',
  ]
  for (const script of exposed) assert.equal(findExposures(script).length, 1, script)

  const safe = [
    'echo "::add-mask::$encryption_key"\necho "KEY=$encryption_key" >> "$GITHUB_ENV"',
    'printf "KEY=%s" "$ENCRYPTION_KEY" >> .env',
    'echo "Missing GHCR_TOKEN secret"',
  ]
  for (const script of safe) assert.deepEqual(findExposures(script), [], script)
})

for (const { name, definition } of definitions) {
  test(`${name} keeps credentials out of logs, outputs and summaries`, () => {
    for (const job of jobsOf(definition)) {
      for (const output of Object.keys(job.outputs ?? {})) assert.doesNotMatch(output, sensitiveName)
      for (const step of job.steps ?? []) {
        assert.deepEqual(findExposures(step.run ?? ''), [], step.name)
        assert.doesNotMatch(step.with?.script ?? '', /\$\{\{\s*secrets\./, step.name)
      }
    }
  })
}

test('deploy workflows never log a Dokploy response body', () => {
  for (const { name, definition } of definitions) {
    for (const step of jobsOf(definition).flatMap((job) => job.steps ?? [])) {
      for (const line of (step.run ?? '').split('\n')) {
        if (!/\bcurl\b/.test(line) || !/DOKPLOY/.test(step.run)) continue
        assert.match(line, /-o \/dev\/null|="\$\(curl/, `${name}: ${step.name}`)
      }
      assert.doesNotMatch(step.run ?? '', /\bcat response\.json\b/, `${name}: ${step.name}`)
    }
  }
})

test('a preview run publishes neither the share link nor the superadmin login', () => {
  const { definition } = definitions.find(({ name }) => name === 'preview-deploy.yml')
  const { steps, outputs } = definition.jobs.deploy
  assert.equal(outputs, undefined)

  const directory = mkdtempSync(join(tmpdir(), 'preview-credentials-'))
  const shareToken = 'share-token-fixture'
  const sandboxId = 'sandbox-id-fixture'
  const shareUrl = `https://3000-${sandboxId}.example.com/?_sandbox_share_token=${shareToken}`
  const argumentsFile = join(directory, 'arguments')
  const publicFiles = ['env', 'output', 'summary'].map((name) => join(directory, name))
  const stubs = `
    mercato() {
      case "$2" in
        create) printf '{"id":"%s"}' "$SANDBOX_ID" ;;
        share) printf '{"shareUrl":"%s"}' "$SHARE_URL_FIXTURE" ;;
      esac
    }
    sandbox_exec() { printf '%s\\n' "\${@: -4}" > "$ARGUMENTS_FILE"; }
  `
  const run = (stepName) => {
    const step = steps.find((candidate) => candidate.name === stepName)
    assert.ok(step, `Missing step: ${stepName}`)
    const result = spawnSync('bash', ['-c', `${stubs}\n${step.run}`], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        SHARE_URL_FIXTURE: shareUrl,
        ARGUMENTS_FILE: argumentsFile,
        SANDBOX_ID: sandboxId,
        SANDBOX_NAME: 'preview-name-fixture',
        BRANCH: 'main',
        AUTO_DELETE_AFTER_HOURS: '24',
        AUTO_DELETE_MINUTES: '1440',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'open-mercato/open-mercato',
        GITHUB_ENV: publicFiles[0],
        GITHUB_OUTPUT: publicFiles[1],
        GITHUB_STEP_SUMMARY: publicFiles[2],
      },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout + result.stderr
  }

  try {
    const log = run('Create Sandbox') + run('Prepare environment file') + run('Summarize preview')
    const [, email, password, deliveredUrl] = readFileSync(argumentsFile, 'utf8').trim().split('\n')
    assert.match(password, /^Preview-[0-9a-f]{32}!$/)
    assert.equal(deliveredUrl, shareUrl)

    const masks = log.split('\n').filter((line) => line.startsWith('::add-mask::')).map((line) => line.slice(12))
    for (const value of [password, shareUrl, shareToken, sandboxId]) assert.ok(masks.includes(value), 'every credential is masked')

    const visible = [
      log.split('\n').filter((line) => !line.startsWith('::add-mask::')).join('\n'),
      ...publicFiles.filter((file) => existsSync(file)).map((file) => readFileSync(file, 'utf8')),
    ].join('\n')
    assert.match(visible, /preview-name-fixture/)
    for (const value of [email, password, shareToken]) assert.ok(!visible.includes(value))
    const summary = readFileSync(publicFiles[2], 'utf8')
    assert.ok(!log.replaceAll(/^::add-mask::.*$/gm, '').includes(sandboxId))
    assert.ok(!summary.includes(sandboxId))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('preview credentials stay in an owner-only sandbox file and the preview is short-lived', () => {
  const { definition } = definitions.find(({ name }) => name === 'preview-deploy.yml')
  const { steps } = definition.jobs.deploy
  const prepare = steps.find((step) => step.name === 'Prepare environment file').run
  assert.match(prepare, /umask 077/)
  assert.match(prepare, /chmod 600 \/workspace\/\.preview-access/)
  assert.match(steps.find((step) => step.name === 'Prepare CLI').run, /AUTO_DELETE_AFTER_HOURS > 168/)

  const guide = readFileSync(new URL('../../.github/QA-DEPLOYMENT.md', import.meta.url), 'utf8')
  assert.match(guide, /cat \/workspace\/\.preview-access/)
  assert.ok(guide.includes(`mercato-sandbox@${definition.env.MERCATO_CLI_VERSION} sandbox exec`))
})
