import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { GATE_JOB_NAME, evaluateIntegrationGate, isRequiredLane, runSettled, type RunJob } from '../ci/integration-gate.mts'

const job = (name: string, conclusion: string | null = 'success', status = 'completed'): RunJob => ({ name, status, conclusion })
const greenRun = [
  job('prepare'),
  job('test'),
  job('build-app'),
  job('ephemeral-integration (1/2)'),
  job('ephemeral-integration (2/2)'),
  job('gateway-autopay-poller-integration'),
  job('integration-auth-rate-limit'),
  job('integration-configs-omitted'),
  job('merge-coverage'),
]
const inScope = { lane: 'required', skipIntegration: 'false', runGatewayAutopay: 'true', runAuthRateLimit: 'true', runConfigsOmitted: 'true' }

test('only an explicit informational lane is non-blocking', () => {
  assert.equal(isRequiredLane({ lane: 'informational' }), false)
  for (const lane of ['required', '', undefined, 'Informational', 'other']) assert.equal(isRequiredLane({ lane }), true, String(lane))
})

test('the informational lane passes whatever integration did', () => {
  const decision = evaluateIntegrationGate({ lane: 'informational' }, [job('ephemeral-integration (1/1)', 'failure')])
  assert.equal(decision.ok, true)
  assert.equal(decision.required, false)
})

test('the required lane passes when every integration job succeeded', () => {
  assert.equal(evaluateIntegrationGate(inScope, greenRun).ok, true)
})

test('the required lane fails on any failed, cancelled or missing integration job', () => {
  for (const [index, conclusion] of [[1 + 2, 'failure'], [4, 'cancelled'], [5, 'failure'], [6, 'timed_out'], [8, 'skipped'], [2, 'skipped']] as Array<[number, string]>) {
    const jobs = greenRun.map((candidate, position) => (position === index ? { ...candidate, conclusion } : candidate))
    assert.equal(evaluateIntegrationGate(inScope, jobs).ok, false, `${greenRun[index].name} ${conclusion}`)
  }
  assert.equal(evaluateIntegrationGate(inScope, greenRun.filter((candidate) => !candidate.name.startsWith('ephemeral'))).ok, false, 'shards that never ran')
})

test('a skipped integration job passes only when its scope flag says out of scope', () => {
  const skipped = (name: string) => greenRun.map((candidate) => (candidate.name === name ? { ...candidate, conclusion: 'skipped' } : candidate))
  assert.equal(evaluateIntegrationGate({ ...inScope, runGatewayAutopay: 'false' }, skipped('gateway-autopay-poller-integration')).ok, true)
  assert.equal(evaluateIntegrationGate({ ...inScope, runGatewayAutopay: '' }, skipped('gateway-autopay-poller-integration')).ok, false)
  assert.equal(evaluateIntegrationGate({ ...inScope, runAuthRateLimit: 'false' }, skipped('integration-auth-rate-limit')).ok, true)
  assert.equal(evaluateIntegrationGate({ ...inScope, runConfigsOmitted: 'false' }, skipped('integration-configs-omitted')).ok, true)
  const noIntegration = greenRun.map((candidate) => (/^(build-app|ephemeral|gateway|integration-|merge-coverage)/.test(candidate.name) ? { ...candidate, conclusion: 'skipped' } : candidate))
  assert.equal(evaluateIntegrationGate({ ...inScope, skipIntegration: 'true' }, noIntegration).ok, true)
  assert.equal(evaluateIntegrationGate(inScope, noIntegration).ok, false)
})

test('the run is settled only when merge-coverage exists and every other job finished', () => {
  assert.equal(runSettled(greenRun), true)
  assert.equal(runSettled([...greenRun, job(GATE_JOB_NAME, null, 'in_progress')]), true, 'the gate ignores itself')
  assert.equal(runSettled(greenRun.filter((candidate) => candidate.name !== 'merge-coverage')), false)
  assert.equal(runSettled([...greenRun, job('docker-build', null, 'queued')]), false)
})

test('the CLI passes the informational lane without calling the API', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../ci/integration-gate.mts', import.meta.url))], {
    env: { ...process.env, INTEGRATION_LANE: 'informational', INTEGRATION_LANE_REASON: 'ordinary pull request', GITHUB_STEP_SUMMARY: '', GITHUB_TOKEN: '' },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Integration lane: informational/)
})

test('the CLI fails closed when it cannot read the run', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../ci/integration-gate.mts', import.meta.url))], {
    env: { ...process.env, INTEGRATION_LANE: '', GITHUB_STEP_SUMMARY: '', GITHUB_REPOSITORY: 'invalid/repo', GITHUB_RUN_ID: '0', GITHUB_TOKEN: 'x', GATE_POLL_SECONDS: '0', GATE_TIMEOUT_MINUTES: '0' },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /failing closed/)
})
