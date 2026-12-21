import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LOG_FILE, REFUSAL_STATUSES, SETUP_STEP, needsRefusalNote, normalizeRoute, readBrokenTest, readRefusalProblem } from './network-log.mjs'

const ALLOWLIST_PATH = fileURLToPath(new URL('./network-allowlist.json', import.meta.url))
const OUTCOMES = ['FAIL', 'PRE_EXISTING', 'SCRIPT_ERROR', 'ENVIRONMENT', 'EXPECTED', 'noise']
const PRE_EXISTING_PROOF = ['baseSha', 'baseReproduction', 'issue']
const WRONG_ADDRESS_STATUSES = [400, 404]
const MALFORMED_STATUSES = [400, 404, 405, 415, 422]
const ENVIRONMENT_STATUSES = [502, 503]

const isFilled = (value) => typeof value === 'string' && value.trim().length > 0
const hasBothSides = (record) => isFilled(record.wrong) && isFilled(record.corrected) && record.wrong.trim() !== record.corrected.trim()

export function parseLog(text) {
  return text.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
}

function parseExpectedError(value) {
  const match = /^([A-Z]+)\s+(\S+)\s+(\d{3})$/.exec(String(value).trim())
  return match ? `${match[1]} ${normalizeRoute(match[2])} ${match[3]}` : null
}

function readRejection(value, refusal) {
  if (!needsRefusalNote(value)) return null
  const problem = readRefusalProblem(value, refusal)
  if (problem) return problem
  const brokenTest = readBrokenTest(refusal)
  return brokenTest
    ? `${brokenTest} expects this request to succeed, so the refusal breaks existing behavior and is not an expected error`
    : null
}

function readExpectations(entries) {
  const expectations = new Map()
  const rejected = new Map()
  const invalid = new Set()
  for (const run of entries.filter((entry) => entry.kind === 'run')) {
    for (const [step, values] of Object.entries(run.expectedErrors ?? {})) {
      if (expectations.has(step)) continue
      const accepted = new Set()
      for (const value of values) {
        const expected = parseExpectedError(value)
        if (!expected) {
          invalid.add(String(value))
          continue
        }
        const rejection = readRejection(value, run.refusals?.[step]?.[value])
        if (rejection) rejected.set(`${step} ${expected}`, rejection)
        else accepted.add(expected)
      }
      expectations.set(step, accepted)
    }
  }
  return { expectations, rejected, invalid: [...invalid] }
}

function groupErrors(entries) {
  const details = new Map(entries.filter((entry) => entry.kind === 'detail').map((entry) => [entry.id, entry.message]))
  const groups = new Map()
  for (const [index, entry] of entries.entries()) {
    if (entry.kind !== 'http' && entry.kind !== 'pageerror') continue
    const message = entry.kind === 'http' ? details.get(entry.id) : entry.message
    const key = entry.kind === 'http'
      ? `${entry.method} ${entry.route} → ${entry.status}${message ? ` "${message}"` : ''}`
      : `page error: ${message}`
    const id = JSON.stringify([key, entry.step, entry.via])
    const group = groups.get(id) ?? { key, ...entry, message, count: 0, openedAddresses: new Set() }
    group.count += 1
    group.lastIndex = index
    group.openedAddresses.add(entry.openedAddress ?? null)
    groups.set(id, group)
  }
  return [...groups.values()]
}

function checkScriptError(group, record, entries) {
  if (!hasBothSides(record)) {
    return 'SCRIPT_ERROR needs "wrong" (the malformed part of your own call) and "corrected" (what you sent instead); a well-formed request the app refused is a FAIL'
  }
  if (group.via === 'script') {
    return MALFORMED_STATUSES.includes(group.status)
      ? null
      : `only a malformed call (${MALFORMED_STATUSES.join(', ')}) can be a SCRIPT_ERROR; a ${group.status} is the app's answer to a well-formed request, even when your own earlier step set up that state`
  }
  if (group.kind !== 'http' || !WRONG_ADDRESS_STATUSES.includes(group.status)) {
    return `the app itself caused this error, so it cannot be a SCRIPT_ERROR (only a ${WRONG_ADDRESS_STATUSES.join(' or ')} on a wrong address your script opened can be)`
  }
  const [address, ...others] = group.openedAddresses
  if (others.length > 0 || address !== record.wrong.trim()) {
    return 'the app itself sent this request: "wrong" must be the one address your script opened with page.goto() for every occurrence'
  }
  const reopened = entries.some((entry, index) => index > group.lastIndex
    && entry.kind === 'goto' && entry.step === group.step && entry.address === record.corrected.trim())
  return reopened ? null : `run step ${group.step} again at the "corrected" address; the log shows no later page.goto() to it`
}

function checkEnvironment(group, record, entries) {
  if (!hasBothSides(record)) {
    return 'ENVIRONMENT needs "wrong" (the missing or broken setting) and "corrected" (what you set instead)'
  }
  if (group.kind !== 'http' || !ENVIRONMENT_STATUSES.includes(group.status)) {
    return `only a ${ENVIRONMENT_STATUSES.join(' or ')} can be an ENVIRONMENT error; any other status is the app's own answer`
  }
  const retried = entries.some((entry, index) => index > group.lastIndex && entry.kind === 'ok'
    && entry.step === group.step && entry.method === group.method && entry.route === group.route)
  return retried ? null : `fix the environment and run step ${group.step} again; the log shows no later success of ${group.method} ${group.route} in that step`
}

function isAllowlisted(group, allowlist) {
  return allowlist.some((item) => item.method === group.method && item.route === group.route
    && item.statuses.includes(group.status) && (!item.message || (group.message ?? '').includes(item.message)))
}

function checkOutcome(group, record, entries) {
  if (!OUTCOMES.includes(record.outcome)) return `outcome must be one of ${OUTCOMES.join(', ')}`
  if (!isFilled(record.why)) return 'explain the outcome in "why"'
  if (record.outcome === 'PRE_EXISTING') {
    const missing = PRE_EXISTING_PROOF.filter((field) => !isFilled(record[field]))
    if (missing.length > 0) return `PRE_EXISTING needs ${missing.join(', ')}; without proof the outcome is FAIL`
  }
  if (record.outcome === 'SCRIPT_ERROR') return checkScriptError(group, record, entries)
  if (record.outcome === 'ENVIRONMENT') return checkEnvironment(group, record, entries)
  if (record.outcome === 'EXPECTED' && !(group.kind === 'http' && REFUSAL_STATUSES.includes(group.status))) {
    return 'only a 401 or 403 can be accepted as EXPECTED after the plan was frozen'
  }
  if (record.outcome === 'noise' && !isFilled(record.productionEvidence)) {
    return 'noise outside the allowlist needs productionEvidence: the same step passing on a production build'
  }
  return null
}

export function checkNetworkLog({ entries, report, allowlist }) {
  const problems = []
  const unresolved = []
  const review = new Map()
  if (report?.verdict === 'NOT_EXECUTED') return { problems, unresolved, review: [] }
  if (!entries.some((entry) => entry.kind === 'run')) {
    return { problems: ['no run was recorded: attach network-log.mjs to every browser context'], unresolved, review: [] }
  }
  if (!report) problems.push('report.json is missing')
  for (const field of ['unexpectedErrors', 'deviations']) {
    if (report && !Array.isArray(report[field])) problems.push(`report.json needs "${field}" (an empty array when there is nothing to list)`)
  }
  const { expectations, rejected, invalid } = readExpectations(entries)
  for (const value of invalid) problems.push(`plan.json expects "${value}", which is not in the form "METHOD /route STATUS"`)

  const records = Array.isArray(report?.unexpectedErrors) ? report.unexpectedErrors : []
  const scenario = report?.scenario ?? []
  const steps = new Map(scenario.map((step) => [String(step.step), step.result]))
  const preExistingSteps = new Set()
  for (const group of groupErrors(entries)) {
    const rejection = group.kind === 'http' ? rejected.get(`${group.step} ${group.method} ${group.route} ${group.status}`) : null
    if (group.kind === 'http') {
      if (expectations.get(group.step)?.has(`${group.method} ${group.route} ${group.status}`)) continue
      if (isAllowlisted(group, allowlist)) continue
    }
    const label = `step ${group.step}: ${group.key} (${group.count}×)`
    const record = records.find((candidate) => candidate.error === group.key && String(candidate.step) === group.step)
    if (!record) {
      unresolved.push({ step: group.step, error: group.key, count: group.count, sentBy: group.via ?? 'page' })
      problems.push(`${label} is not in unexpectedErrors${rejection ? ` (plan.json expects it, but ${rejection})` : ''}`)
      continue
    }
    const problem = checkOutcome(group, record, entries)
    if (problem) {
      problems.push(`${label}: ${problem}`)
      continue
    }
    if (record.outcome === 'FAIL' && report.verdict !== 'FAIL') {
      problems.push(`${label} is a FAIL, so the verdict cannot be ${report.verdict}`)
    }
    if (['FAIL', 'PRE_EXISTING'].includes(record.outcome) && steps.get(group.step) === 'PASS') {
      problems.push(`${label} is ${record.outcome}, so step ${group.step} cannot be PASS; report a workaround as its own step`)
    }
    if (record.outcome === 'PRE_EXISTING') preExistingSteps.add(group.step)
  }
  if (report?.verdict === 'PASS') {
    for (const step of [...preExistingSteps].filter((candidate) => candidate !== SETUP_STEP)) {
      if (scenario.some((candidate) => String(candidate.repeats) === step && candidate.result === 'PASS')) continue
      problems.push(`step ${step} hit a PRE_EXISTING error, so what it checked left the verdict: repeat that check as its own step with "repeats": "${step}" that avoids the error, or the verdict cannot be PASS`)
    }
  }
  for (const entry of entries) {
    if (entry.kind === 'console') review.set(entry.message, (review.get(entry.message) ?? 0) + 1)
  }
  return { problems, unresolved, review: [...review].map(([message, count]) => ({ message, count })) }
}

function main(artifactsDir) {
  if (!artifactsDir) {
    console.error('Usage: node .ai/qa/harness/check-network-log.mjs <artifacts dir>')
    return 2
  }
  const read = (name) => {
    const filePath = path.join(artifactsDir, name)
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null
  }
  const reportText = read('report.json')
  const { problems, unresolved, review } = checkNetworkLog({
    entries: parseLog(read(LOG_FILE) ?? ''),
    report: reportText ? JSON.parse(reportText) : null,
    allowlist: JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8')),
  })
  if (review.length > 0) {
    console.log('Console errors to review (they do not block the verdict):')
    for (const { message, count } of review) console.log(`  ${count}× ${message}`)
  }
  if (problems.length === 0) {
    console.log('Every recorded error is accounted for. This covers HTTP and page errors only; it is not a PASS by itself.')
    return 0
  }
  console.error(`The verdict cannot be PASS yet (${problems.length}):`)
  for (const problem of problems) console.error(`  - ${problem}`)
  if (unresolved.length > 0) {
    console.error(`Add these to unexpectedErrors, each with an outcome and a "why":\n${JSON.stringify(unresolved, null, 2)}`)
  }
  return 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv[2])
}
