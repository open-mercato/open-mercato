import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { parse } from 'yaml'

function readWorkflow(name) {
  return parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'))
}

const workflow = readWorkflow('qa-deploy')
const steps = workflow.jobs.deploy.steps
const getStep = (name) => {
  const step = steps.find((candidate) => candidate.name === name)
  assert.ok(step, `Missing deploy step: ${name}`)
  return step
}
const validate = getStep('Validate PR number (optional)')
const label = getStep('Add QA label to PR')
const comment = getStep('Comment on PR with QA marker')
const rawPr = '${{ inputs.pr_number }}'
const normalizedPr = '${{ steps.validate_pr.outputs.pr_number }}'
const slotOutput = '${{ steps.meta.outputs.slot }}'
const imageOutput = '${{ steps.meta.outputs.image_full }}'
const branchInput = '${{ inputs.branch }}'

test('QA dispatch passes inputs as data and keeps PR association optional', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'])
  assert.equal(workflow.on.workflow_dispatch.inputs.pr_number.required, false)
  for (const step of [validate, label, comment]) {
    assert.equal(step.if, "${{ github.event.inputs.pr_number != '' }}")
  }
  assert.equal(validate.id, 'validate_pr')
  assert.equal(validate.shell, 'bash')
  assert.deepEqual(validate.env, { PR_NUMBER: rawPr })
  assert.deepEqual(getStep('Compute image metadata').env, { SLOT: '${{ inputs.slot }}' })
  assert.deepEqual(getStep('Resolve Dokploy applicationId').env, {
    SLOT: slotOutput,
    QA1_APP_ID: '${{ vars.DOKPLOY_APP_ID_QA1 }}',
    QA2_APP_ID: '${{ vars.DOKPLOY_APP_ID_QA2 }}',
    QA3_APP_ID: '${{ vars.DOKPLOY_APP_ID_QA3 }}',
    QA4_APP_ID: '${{ vars.DOKPLOY_APP_ID_QA4 }}',
  })
  assert.equal(getStep('Checkout selected branch').with.ref, '${{ github.event.inputs.branch }}')
  assert.deepEqual(label.env, { PR_NUMBER: normalizedPr, QA_SLOT: slotOutput })
  assert.deepEqual(comment.env, { PR_NUMBER: normalizedPr, QA_SLOT: slotOutput, QA_IMAGE: imageOutput, QA_BRANCH: branchInput })
  for (const step of [label, comment]) {
    assert.match(step.with.script, /Number\(process\.env\.PR_NUMBER\)/)
    assert.doesNotMatch(step.with.script, /\$\{\{/)
  }
  for (const step of steps) {
    assert.doesNotMatch(step.run ?? '', /\$\{\{\s*(?:(?:github\.event\.)?inputs\.|vars\.|steps\.(?:meta|validate_pr)\.outputs\.)/)
  }
  for (const name of ['Login to GHCR', 'Build and push Docker image', 'Update image in Dokploy', 'Trigger Dokploy deploy']) {
    assert.ok(steps.indexOf(validate) < steps.indexOf(getStep(name)))
    assert.equal(getStep(name).if, undefined)
  }
  assert.equal(workflow.concurrency.group, 'dokploy-${{ github.event.inputs.slot }}')
  assert.equal(workflow.concurrency['cancel-in-progress'], false)
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.equal(workflow.jobs.deploy.environment, 'dokploy-qa')
  assert.deepEqual(workflow.jobs.deploy.permissions, {
    contents: 'read', packages: 'write', 'pull-requests': 'write', issues: 'write', actions: 'read',
  })
  const dokployEnv = {
    DOKPLOY_URL: '${{ steps.credentials.outputs.DOKPLOY_URL }}',
    DOKPLOY_API_KEY: '${{ steps.credentials.outputs.DOKPLOY_API_KEY }}',
    APP_ID: '${{ steps.app.outputs.application_id }}',
  }
  assert.deepEqual(getStep('Trigger Dokploy deploy').env, dokployEnv)
  assert.deepEqual(getStep('Update image in Dokploy').env, {
    ...dokployEnv,
    DOCKER_IMAGE: imageOutput,
    GHCR_USERNAME: '${{ steps.credentials.outputs.GHCR_USERNAME }}',
    GHCR_TOKEN: '${{ steps.credentials.outputs.GHCR_TOKEN }}',
  })
  const credentials = steps.indexOf(getStep('Load the deployment credentials'))
  assert.ok(steps.indexOf(getStep('Build and push Docker image')) < credentials, 'the image build runs before any credential is loaded')
  assert.ok(credentials < steps.indexOf(getStep('Update image in Dokploy')))
})

test('QA validates and normalizes positive safe-integer PR numbers', (t) => {
  assert.doesNotMatch(validate.run, /\$\{\{/)
  const directory = mkdtempSync(join(tmpdir(), 'qa-dispatch-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const output = join(directory, 'output')
  const cases = [
    ['123', '123'],
    ['000123', '123'],
    ['0009007199254740991', '9007199254740991'],
    ['0', null],
    ['000', null],
    ['-1', null],
    ['1.5', null],
    ['12x', null],
    ['12\n34', null],
    ['9007199254740992', null],
    ['10000000000000000', null],
  ]
  for (const [input, expected] of cases) {
    writeFileSync(output, '')
    const result = spawnSync('bash', ['-c', validate.run], {
      env: { PATH: process.env.PATH, PR_NUMBER: input, GITHUB_OUTPUT: output },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.ifError(result.error)
    const description = `PR input ${JSON.stringify(input)}`
    assert.equal(result.status, expected === null ? 1 : 0, description)
    assert.equal(readFileSync(output, 'utf8'), expected === null ? '' : `pr_number=${expected}\n`, description)
  }
})

test('QA labels and comments use literal values and the cleanup workflow reads the marker', async () => {
  const context = { repo: { owner: 'example', repo: 'mercato' }, payload: { pull_request: { number: 123 } } }
  const env = { PR_NUMBER: '123', QA_SLOT: 'qa2', QA_IMAGE: 'ghcr.io/example/mercato:qa2-abcdef0', QA_BRANCH: 'qa/quotes-"and-\x27$&' }
  const labels = []
  const comments = []
  const issues = {
    addLabels: async (payload) => labels.push(payload),
    createComment: async (payload) => comments.push(payload),
    listComments: async () => comments,
  }
  const github = { rest: { issues }, paginate: async (listComments) => listComments() }
  for (const step of [label, comment]) {
    await vm.runInNewContext(`(async () => { ${step.with.script} })()`, { context, github, process: { env } })
  }
  const expectedTarget = { ...context.repo, issue_number: 123 }
  assert.deepEqual(JSON.parse(JSON.stringify(labels)), [{ ...expectedTarget, labels: ['qa:qa2'] }])
  assert.deepEqual({ ...comments[0] }, {
    ...expectedTarget,
    body: [
      `<!-- dokploy-qa slot=qa2 image=${env.QA_IMAGE} -->`,
      '🚀 Deployed to **qa2**',
      '',
      `- Image: \`${env.QA_IMAGE}\``,
      `- Branch: \`${env.QA_BRANCH}\``,
    ].join('\n'),
  })
  assert.equal(comments.length, 1)

  const posted = { ...comments[0], user: { login: 'github-actions[bot]', type: 'Bot' } }
  assert.deepEqual(await readExpectedImage([posted], env.QA_SLOT), { image: env.QA_IMAGE, failures: [] })
})

const stopWorkflow = readWorkflow('qa-stop-on-merge')

async function readExpectedImage(comments, slot) {
  const step = stopWorkflow.jobs['stop-qa'].steps.find((candidate) => candidate.id === 'expected')
  assert.deepEqual(step.env, { SLOT: '${{ needs.detect-slot.outputs.slot }}' })
  const failures = []
  let image
  await vm.runInNewContext(`(async () => { ${step.with.script} })()`, {
    context: { repo: { owner: 'example', repo: 'mercato' }, payload: { pull_request: { number: 123 } } },
    github: { rest: { issues: {} }, paginate: async () => comments },
    core: {
      info() {},
      setOutput: (key, value) => { if (key === 'image') image = value },
      setFailed: (message) => failures.push(message),
    },
    process: { env: { SLOT: slot } },
  })
  return { image, failures }
}

test('QA cleanup ignores deployment markers that the deploy workflow did not post', async () => {
  const marker = (image, user) => ({ user, body: `<!-- dokploy-qa slot=qa2 image=${image} -->` })
  const deployed = marker('ghcr.io/example/mercato:qa2-real', { login: 'github-actions[bot]', type: 'Bot' })
  const spoofed = [
    marker('ghcr.io/example/mercato:qa2-forged', { login: 'someone', type: 'User' }),
    marker('ghcr.io/example/mercato:qa2-forged', { login: 'github-actions[bot]', type: 'User' }),
    marker('ghcr.io/example/mercato:qa2-forged', { login: 'other-app[bot]', type: 'Bot' }),
    marker('ghcr.io/example/mercato:qa2-forged', null),
  ]

  assert.deepEqual(await readExpectedImage([deployed, ...spoofed], 'qa2'), {
    image: 'ghcr.io/example/mercato:qa2-real',
    failures: [],
  })
  const withoutDeployment = await readExpectedImage(spoofed, 'qa2')
  assert.equal(withoutDeployment.image, undefined)
  assert.equal(withoutDeployment.failures.length, 1)
})

test('QA cleanup keeps the Dokploy key behind the environment and never checks out code', () => {
  assert.deepEqual(stopWorkflow.on, { pull_request_target: { types: ['closed'] } })
  assert.deepEqual(stopWorkflow.permissions, { contents: 'read', 'pull-requests': 'read', issues: 'read' })
  assert.deepEqual(Object.keys(stopWorkflow.jobs), ['detect-slot', 'stop-qa'])

  const { 'detect-slot': detect, 'stop-qa': stop } = stopWorkflow.jobs
  assert.equal(detect.if, '${{ !github.event.repository.fork }}')
  assert.equal(detect.environment, undefined)
  assert.doesNotMatch(JSON.stringify(detect), /\bsecrets\b/)
  assert.equal(stop.needs, 'detect-slot')
  assert.equal(stop.if, "${{ needs.detect-slot.outputs.slot != '' }}")
  assert.equal(stop.environment, 'dokploy-qa')

  for (const job of [detect, stop]) {
    assert.equal(job.permissions, undefined)
    for (const step of job.steps) {
      assert.doesNotMatch(step.uses ?? '', /^actions\/checkout@/)
      assert.doesNotMatch(step.run ?? '', /\$\{\{|\bgit (?:clone|fetch|checkout)\b|\bgh pr checkout\b/)
      assert.doesNotMatch(step.with?.script ?? '', /\$\{\{/)
    }
  }
})
