// The `integration-gate` job of ci.yml. On the informational lane (an ordinary PR, see
// resolveIntegrationLane in resolve-ci-scope.mts) it passes at once, so integration never holds
// up the PR's required checks. On the required lane (merge-queue label, batch, push, merge_group,
// or an unknown lane) it waits until every other job of this workflow run attempt has finished,
// then fails unless each integration job succeeded or was skipped because its scope flag said so.
// It polls the run's jobs instead of `needs:`-ing them, because a `needs:` would make the gate
// wait for integration on the informational lane too. Fail-closed: an unknown lane is required,
// and a job that never reported counts as not run. Run with plain `node`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type RunJob = {
  name: string
  status: string
  conclusion: string | null
}

export type GateOutputs = {
  lane?: string
  laneReason?: string
  skipIntegration?: string
  runGatewayAutopay?: string
  runAuthRateLimit?: string
  runConfigsOmitted?: string
}

export type GateDecision = {
  required: boolean
  ok: boolean
  lines: string[]
}

export const GATE_JOB_NAME = 'integration-gate'
const FINAL_JOB_NAME = 'merge-coverage'

type IntegrationGroup = {
  name: string
  matches: (jobName: string) => boolean
  mayBeSkipped: (outputs: GateOutputs) => boolean
}

const skipIntegration = (outputs: GateOutputs): boolean => outputs.skipIntegration === 'true'
const exactly = (expected: string) => (jobName: string): boolean => jobName === expected

export const INTEGRATION_GROUPS: readonly IntegrationGroup[] = [
  { name: 'build-app', matches: exactly('build-app'), mayBeSkipped: skipIntegration },
  {
    name: 'ephemeral-integration',
    matches: (jobName) => jobName === 'ephemeral-integration' || jobName.startsWith('ephemeral-integration ('),
    mayBeSkipped: skipIntegration,
  },
  {
    name: 'gateway-autopay-poller-integration',
    matches: exactly('gateway-autopay-poller-integration'),
    mayBeSkipped: (outputs) => skipIntegration(outputs) || outputs.runGatewayAutopay === 'false',
  },
  {
    name: 'integration-auth-rate-limit',
    matches: exactly('integration-auth-rate-limit'),
    mayBeSkipped: (outputs) => skipIntegration(outputs) || outputs.runAuthRateLimit === 'false',
  },
  {
    name: 'integration-configs-omitted',
    matches: exactly('integration-configs-omitted'),
    mayBeSkipped: (outputs) => skipIntegration(outputs) || outputs.runConfigsOmitted === 'false',
  },
  { name: FINAL_JOB_NAME, matches: exactly(FINAL_JOB_NAME), mayBeSkipped: skipIntegration },
]

export function isRequiredLane(outputs: GateOutputs): boolean {
  return outputs.lane !== 'informational'
}

export function runSettled(jobs: readonly RunJob[]): boolean {
  const others = jobs.filter((job) => job.name !== GATE_JOB_NAME)
  return others.some((job) => job.name === FINAL_JOB_NAME) && others.every((job) => job.status === 'completed')
}

export function evaluateIntegrationGate(outputs: GateOutputs, jobs: readonly RunJob[]): GateDecision {
  const required = isRequiredLane(outputs)
  const lines = [`Integration lane: ${required ? 'required' : 'informational'} · ${outputs.laneReason || (outputs.lane ? outputs.lane : 'lane unknown, treated as required')}`]
  if (!required) {
    lines.push('Integration results do not block this run. Add the merge-queue label to make them blocking.')
    return { required, ok: true, lines }
  }
  let ok = true
  for (const group of INTEGRATION_GROUPS) {
    const matched = jobs.filter((job) => group.matches(job.name))
    const conclusions = matched.map((job) => (job.status === 'completed' ? job.conclusion ?? 'unknown' : job.status))
    const allSucceeded = matched.length > 0 && conclusions.every((conclusion) => conclusion === 'success')
    const allSkipped = conclusions.every((conclusion) => conclusion === 'skipped')
    if (allSucceeded) {
      lines.push(`${group.name}: success`)
    } else if (allSkipped && group.mayBeSkipped(outputs)) {
      lines.push(`${group.name}: out of scope`)
    } else {
      ok = false
      lines.push(`${group.name}: ${matched.length === 0 ? 'did not run' : conclusions.join(', ')}`)
    }
  }
  return { required, ok, lines }
}

async function listJobs(token: string, repository: string, runId: string, attempt: string): Promise<RunJob[]> {
  const jobs: RunJob[] = []
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(`https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    })
    if (!response.ok) throw new Error(`[internal] jobs API answered ${response.status}`)
    const body = (await response.json()) as { jobs?: Array<{ name?: unknown; status?: unknown; conclusion?: unknown }> }
    const pageJobs = (body.jobs ?? []).map((job) => ({
      name: String(job.name ?? ''),
      status: String(job.status ?? ''),
      conclusion: typeof job.conclusion === 'string' ? job.conclusion : null,
    }))
    jobs.push(...pageJobs)
    if (pageJobs.length < 100) break
  }
  return jobs
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function main(): Promise<number> {
  const env = process.env
  const outputs: GateOutputs = {
    lane: env.INTEGRATION_LANE,
    laneReason: env.INTEGRATION_LANE_REASON,
    skipIntegration: env.SKIP_INTEGRATION,
    runGatewayAutopay: env.RUN_GATEWAY_AUTOPAY,
    runAuthRateLimit: env.RUN_AUTH_RATE_LIMIT,
    runConfigsOmitted: env.RUN_CONFIGS_OMITTED,
  }
  const report = (decision: GateDecision): number => {
    console.log(decision.lines.join('\n'))
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${decision.lines.join('  \n')}\n`)
    if (!decision.ok) console.log('::error title=Integration gate::integration is required for this run and did not pass')
    return decision.ok ? 0 : 1
  }
  if (!isRequiredLane(outputs)) return report(evaluateIntegrationGate(outputs, []))

  const token = env.GITHUB_TOKEN ?? ''
  const repository = env.GITHUB_REPOSITORY ?? ''
  const runId = env.GITHUB_RUN_ID ?? ''
  const attempt = env.GITHUB_RUN_ATTEMPT ?? '1'
  const pollMilliseconds = Number(env.GATE_POLL_SECONDS ?? '30') * 1000
  const deadline = Date.now() + Number(env.GATE_TIMEOUT_MINUTES ?? '140') * 60_000
  let failures = 0
  while (Date.now() < deadline) {
    try {
      const jobs = await listJobs(token, repository, runId, attempt)
      failures = 0
      if (runSettled(jobs)) return report(evaluateIntegrationGate(outputs, jobs))
    } catch (error) {
      failures += 1
      console.log(`::warning title=Integration gate::${error instanceof Error ? error.message : String(error)}`)
      if (failures >= 10) break
    }
    await sleep(pollMilliseconds)
  }
  console.log('::error title=Integration gate::could not confirm the integration jobs finished; failing closed')
  return 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
