import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkNetworkLog, parseLog } from '../../.ai/qa/harness/check-network-log.mjs'
import { attachNetworkLog } from '../../.ai/qa/harness/network-log.mjs'

const baseUrl = 'http://127.0.0.1:3000'
const processesUrl = `${baseUrl}/api/agent_orchestrator/processes`
const workflowError = 'Invalid input: A process must point at a workflow'
const processesKey = `PUT /api/agent_orchestrator/processes → 400 "${workflowError}"`
const allowlistPath = fileURLToPath(new URL('../../.ai/qa/harness/network-allowlist.json', import.meta.url))
const checkerPath = fileURLToPath(new URL('../../.ai/qa/harness/check-network-log.mjs', import.meta.url))
const allowlist = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'))

function createSession(t, steps = [{ id: 1 }, { id: 2 }]) {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-network-log-'))
  t.after(() => fs.rmSync(artifactsDir, { recursive: true, force: true }))
  const writePlan = (planSteps) => fs.writeFileSync(path.join(artifactsDir, 'plan.json'), JSON.stringify({ steps: planSteps }))
  writePlan(steps)
  const readEntries = () => parseLog(fs.readFileSync(path.join(artifactsDir, 'network.jsonl'), 'utf8'))
  const run = async (scenario) => {
    const context = new EventEmitter()
    const page = { address: 'about:blank', url: () => page.address, goto: async (target) => { page.address = new URL(target, baseUrl).href } }
    context.pages = () => [page]
    const answer = (url, { method = 'GET', status = 200, body = '', navigation = false } = {}) => {
      const request = { method: () => method, url: () => url, isNavigationRequest: () => navigation, frame: () => ({ page: () => page }) }
      context.emit('request', request)
      return () => context.emit('response', { status: () => status, url: () => url, request: () => request, text: async () => body })
    }
    context.request = { fetch: async () => ({ status: () => 400, text: async () => JSON.stringify({ error: 'Invalid input' }) }) }
    const log = attachNetworkLog(context, { artifactsDir, baseUrl })
    await scenario({ log, context, answer, page })
    await log.flush()
  }
  const check = (report) => checkNetworkLog({ entries: readEntries(), report, allowlist })
  return { artifactsDir, writePlan, readEntries, run, check }
}

const rejectedSave = { method: 'PUT', status: 400, body: JSON.stringify({ error: 'Invalid input', details: [{ message: 'A process must point at a workflow' }] }) }
const cleanReport = { verdict: 'PASS', unexpectedErrors: [], deviations: [], scenario: [{ step: 1, result: 'PASS' }, { step: 2, result: 'PASS' }] }
const failSaveOnce = (session) => session.run(({ log, answer }) => {
  log.step(2)
  answer(processesUrl, rejectedSave)()
})

test('an error from an earlier run blocks PASS after the fixture was changed (#12365)', async (t) => {
  const session = createSession(t)
  await failSaveOnce(session)
  await session.run(({ log, answer }) => {
    log.step(2)
    answer(processesUrl, { method: 'PUT', status: 200 })()
  })
  const { problems, unresolved } = session.check(cleanReport)
  assert.equal(problems.length, 1)
  assert.deepEqual(unresolved, [{ step: '2', error: processesKey, count: 1, sentBy: 'browser' }])
})

test('a reported FAIL cannot sit under a passing step or verdict', async (t) => {
  const session = createSession(t)
  await failSaveOnce(session)
  const unexpectedErrors = [{ step: 2, error: processesKey, outcome: 'FAIL', why: 'Saving is rejected' }]
  assert.equal(session.check({ ...cleanReport, unexpectedErrors }).problems.length, 2)
  const honest = { ...cleanReport, verdict: 'FAIL', unexpectedErrors, scenario: [{ step: 2, result: 'FAIL' }, { step: '2b', result: 'PASS' }] }
  assert.deepEqual(session.check(honest).problems, [])
})

test('a pre-existing bug does not fail the PR, but only with full proof', async (t) => {
  const session = createSession(t)
  await failSaveOnce(session)
  const proof = { baseSha: '09b3a4b', baseReproduction: 'Same PUT returns 400 on the base branch', issue: 'https://example.test/issues/12734' }
  const report = (record) => ({
    ...cleanReport,
    unexpectedErrors: [{ step: 2, error: processesKey, outcome: 'PRE_EXISTING', why: 'Detail response omits singleAgent', ...record }],
    scenario: [{ step: 2, result: 'PRE_EXISTING' }, { step: '2b', repeats: 2, result: 'PASS' }],
  })
  assert.deepEqual(session.check(report(proof)).problems, [])
  for (const field of Object.keys(proof)) {
    assert.match(session.check(report({ ...proof, [field]: '' })).problems[0], new RegExp(field))
  }
})

test('a check that hit a pre-existing error counts only once it is repeated without it', async (t) => {
  const session = createSession(t)
  await failSaveOnce(session)
  const proof = { baseSha: '09b3a4b', baseReproduction: 'Same PUT returns 400 on the base branch', issue: 'https://example.test/issues/12734' }
  const report = (verdict, repeat) => ({
    ...cleanReport,
    verdict,
    unexpectedErrors: [{ step: 2, error: processesKey, outcome: 'PRE_EXISTING', why: 'Detail response omits singleAgent', ...proof }],
    scenario: [{ step: 1, result: 'PASS' }, { step: 2, result: 'PRE_EXISTING' }, ...(repeat ? [repeat] : [])],
  })
  assert.match(session.check(report('PASS')).problems[0], /repeat that check as its own step with "repeats": "2"/)
  assert.equal(session.check(report('PASS', { step: '2b', repeats: 2, result: 'FAIL' })).problems.length, 1)
  assert.deepEqual(session.check(report('PASS', { step: '2b', repeats: '2', result: 'PASS' })).problems, [])
  assert.deepEqual(session.check(report('PARTIAL')).problems, [])
})

test('a pre-existing error during setup needs no repeat', async (t) => {
  const session = createSession(t)
  await session.run(({ answer }) => answer(processesUrl, { ...rejectedSave, status: 500 })())
  const proof = { baseSha: '09b3a4b', baseReproduction: 'Same 500 on the base branch', issue: 'https://example.test/issues/1' }
  const unexpectedErrors = [{ step: 'setup', error: `PUT /api/agent_orchestrator/processes → 500 "${workflowError}"`, outcome: 'PRE_EXISTING', why: 'Create fails on base too', ...proof }]
  assert.deepEqual(session.check({ ...cleanReport, unexpectedErrors }).problems, [])
})

test('an error can be explained away only where that is allowed', async (t) => {
  const session = createSession(t)
  await failSaveOnce(session)
  const explain = (record) => session.check({ ...cleanReport, unexpectedErrors: [{ step: 2, error: processesKey, why: 'reason', ...record }] }).problems
  assert.match(explain({ outcome: 'SCRIPT_ERROR' })[0], /needs "wrong"/)
  assert.match(explain({ outcome: 'SCRIPT_ERROR', wrong: 'mode: single', corrected: 'mode: workflow' })[0], /app itself sent/)
  assert.match(explain({ outcome: 'EXPECTED' })[0], /only a 401 or 403/)
  assert.match(explain({ outcome: 'noise' })[0], /productionEvidence/)
  assert.deepEqual(explain({ outcome: 'noise', productionEvidence: 'Step 2 passes on a production build' }), [])
  assert.match(explain({ outcome: 'ignored' })[0], /outcome must be/)
  assert.match(explain({ outcome: 'FAIL', why: ' ' })[0], /"why"/)
})

test('a direct API call with a bad payload can be a SCRIPT_ERROR', async (t) => {
  const session = createSession(t)
  await session.run(({ log }) => log.qaApi('/api/customers/people', { method: 'POST' }))
  const { unresolved } = session.check(cleanReport)
  assert.deepEqual(unresolved, [{ step: 'setup', error: 'POST /api/customers/people → 400 "Invalid input"', count: 1, sentBy: 'script' }])
  const explain = (record) => session.check({
    ...cleanReport,
    unexpectedErrors: [{ step: 'setup', error: unresolved[0].error, outcome: 'SCRIPT_ERROR', why: 'lastName was missing', ...record }],
  }).problems
  assert.deepEqual(explain({ wrong: 'no lastName', corrected: 'lastName: "QA"' }), [])
  assert.match(explain({})[0], /well-formed request the app refused is a FAIL/)
  assert.match(explain({ wrong: 'no lastName' })[0], /needs "wrong"/)
  assert.match(explain({ wrong: 'same body', corrected: ' same body ' })[0], /needs "wrong"/)
})

const wrongAddress = '/backend/sales/documents/c'
const rightAddress = '/backend/sales/documents/532672f6-0000-4000-8000-000000000000'
const ordersUrl = `${baseUrl}/api/sales/orders?id=c`
const ordersKey = 'GET /api/sales/orders → 400'
const explainAddress = (session, record = {}, error = ordersKey) => session.check({
  ...cleanReport,
  unexpectedErrors: [{ step: 1, error, outcome: 'SCRIPT_ERROR', why: 'The id came from a wrong regex', wrong: wrongAddress, corrected: rightAddress, ...record }],
}).problems

test('a direct API call the app refused for its state is never a SCRIPT_ERROR', async (t) => {
  const session = createSession(t)
  await session.run(async ({ log, context }) => {
    log.step(1)
    context.request = { fetch: async () => ({ status: () => 409, text: async () => JSON.stringify({ error: 'Not enough stock' }) }) }
    await log.qaApi('/api/wms/inventory/move', { method: 'POST' })
  })
  const problems = session.check({
    ...cleanReport,
    unexpectedErrors: [{ step: 1, error: 'POST /api/wms/inventory/move → 409 "Not enough stock"', outcome: 'SCRIPT_ERROR', why: 'An earlier step left the bin empty', wrong: 'empty bin', corrected: 'stocked bin' }],
  }).problems
  assert.match(problems[0], /only a malformed call/)
})

test('a wrong address opened by the script is a SCRIPT_ERROR once the step ran at the right one', async (t) => {
  const session = createSession(t)
  await session.run(async ({ log, answer, page }) => {
    log.step(1)
    await page.goto(wrongAddress)
    answer(ordersUrl, { status: 400 })()
    answer(`${baseUrl}${wrongAddress}`, { status: 404, navigation: true })()
  })
  const navigationKey = 'GET /backend/sales/documents/c → 404'
  const explainBoth = () => session.check({
    ...cleanReport,
    unexpectedErrors: [ordersKey, navigationKey].map((error) => ({ step: 1, error, outcome: 'SCRIPT_ERROR', why: 'Wrong regex', wrong: wrongAddress, corrected: rightAddress })),
  }).problems
  assert.equal(explainBoth().length, 2)
  assert.match(explainBoth()[0], /run step 1 again/)
  await session.run(async ({ log, page }) => {
    log.step(2)
    await page.goto(rightAddress)
    log.step(1)
  })
  assert.equal(explainBoth().length, 2, 'another step at the right address does not count')
  await session.run(async ({ log, page }) => {
    log.step(1)
    await page.goto(rightAddress)
  })
  assert.deepEqual(explainBoth(), [])
  assert.match(explainAddress(session, { wrong: '/backend/other' })[0], /app itself sent/)
})

test('an error the app caused is never a wrong address', async (t) => {
  const cases = {
    'a click led to the broken page': ({ page }) => { page.address = `${baseUrl}/backend/sales/orders/broken` },
    'a server error': ({ answer }) => answer(ordersUrl, { status: 500 })(),
    'the same error at the right address': async ({ page, answer }) => {
      answer(ordersUrl, { status: 400 })()
      await page.goto(rightAddress)
    },
  }
  for (const [name, act] of Object.entries(cases)) {
    const session = createSession(t)
    await session.run(async ({ log, answer, page }) => {
      log.step(1)
      await page.goto(wrongAddress)
      await act({ page, answer })
      if (name !== 'a server error') answer(ordersUrl, { status: 400 })()
      await page.goto(rightAddress)
    })
    const error = name === 'a server error' ? 'GET /api/sales/orders → 500' : ordersKey
    assert.match(explainAddress(session, {}, error)[0], /app itself/, name)
  }
})

test('expectations are frozen by the first run that had the step', async (t) => {
  const recordId = '0b9f8a52-37a5-4c5e-8d7b-0a5f3a1c9e11'
  const session = createSession(t, [{ id: 1, expectedErrors: ['DELETE /api/customers/people/:id 403'] }, { id: 2 }])
  await session.run(({ log, answer }) => {
    log.step(1)
    answer(`${baseUrl}/api/customers/people/${recordId}`, { method: 'DELETE', status: 403 })()
    log.step(2)
    answer(processesUrl, rejectedSave)()
  })
  const refusals = { 'PUT /api/agent_orchestrator/processes 400': { onBase: 'refused', evidence: 'The base validator refuses it' } }
  session.writePlan([{ id: 1 }, { id: 2, expectedErrors: ['PUT /api/agent_orchestrator/processes 400'], refusals }, { id: 3, expectedErrors: ['nonsense'] }])
  await session.run(() => undefined)
  const { problems, unresolved } = session.check(cleanReport)
  assert.deepEqual(unresolved.map((entry) => entry.error), [processesKey])
  assert.ok(problems.some((problem) => problem.includes('"nonsense"')))
})

const ordersUpdate = 'PATCH /api/sales/orders/:id 400'
const ordersUpdateUrl = `${baseUrl}/api/sales/orders/0b9f8a52-37a5-4c5e-8d7b-0a5f3a1c9e11`
const announced = { onBase: 'worked', evidence: 'The base route saves a currency change', announcedIn: 'Spec: "a currency change on an order with lines is refused"' }

test('a refusal the plan expects needs a note on what the base branch does', async (t) => {
  const plan = (refusal) => [{ id: 1, expectedErrors: [ordersUpdate], refusals: refusal ? { [ordersUpdate]: refusal } : {} }]
  const refused = (refusal) => {
    const session = createSession(t, plan(refusal))
    return session.run(() => undefined)
  }
  await assert.rejects(refused(undefined), /needs a "refusals" entry/)
  await assert.rejects(refused({ onBase: 'worked', evidence: 'base saves it' }), /announcedIn/)
  await assert.rejects(refused({ ...announced, existingTests: [{ file: 'TC-SALES-2453.spec.ts' }] }), /existingTests/)
  await assert.rejects(refused({ onBase: 'unknown', evidence: 'x' }), /onBase/)
  const session = createSession(t, [{ id: 1, expectedErrors: ['DELETE /api/customers/people/:id 403', 'GET /api/x 429'], refusals: { 'GET /api/x 429': { onBase: 'refused', evidence: 'Rate limit on base' } } }])
  await session.run(() => undefined)
})

test('a refusal that breaks an existing test is not an expected error', async (t) => {
  const outcome = async (existingTests) => {
    const session = createSession(t, [{ id: 1, expectedErrors: [ordersUpdate], refusals: { [ordersUpdate]: { ...announced, existingTests } } }])
    await session.run(({ log, answer }) => {
      log.step(1)
      answer(ordersUpdateUrl, { method: 'PATCH', status: 400 })()
    })
    return session.check(cleanReport).problems
  }
  assert.deepEqual(await outcome([{ file: 'orders.route.test.ts', expects: 'refusal' }]), [])
  const broken = await outcome([{ file: 'TC-SALES-2453-DOC.spec.ts', expects: 'success' }])
  assert.equal(broken.length, 1)
  assert.match(broken[0], /TC-SALES-2453-DOC\.spec\.ts expects this request to succeed/)
})

test('an environment error counts only once the same request succeeds in the same step', async (t) => {
  const session = createSession(t)
  const inviteUrl = `${baseUrl}/api/auth/users/invite`
  const inviteKey = 'POST /api/auth/users/invite → 502'
  await session.run(({ log, answer }) => {
    log.step(1)
    answer(inviteUrl, { method: 'POST', status: 502 })()
  })
  const explain = (record) => session.check({
    ...cleanReport,
    unexpectedErrors: [{ step: 1, error: inviteKey, outcome: 'ENVIRONMENT', why: 'No mail server was configured', wrong: 'SMTP_HOST unset', corrected: 'SMTP_HOST=127.0.0.1 with a local mailbox', ...record }],
  }).problems
  assert.match(explain({ corrected: '' })[0], /ENVIRONMENT needs "wrong"/)
  assert.match(explain()[0], /run step 1 again/)
  await session.run(({ log, answer }) => {
    log.step(2)
    answer(inviteUrl, { method: 'POST' })()
  })
  assert.match(explain()[0], /run step 1 again/, 'a success in another step does not count')
  await session.run(({ log, answer }) => {
    log.step(1)
    answer(inviteUrl, { method: 'POST' })()
    answer(inviteUrl, { method: 'POST' })()
  })
  assert.deepEqual(explain(), [])
  assert.equal(session.readEntries().filter((entry) => entry.kind === 'ok').length, 1)
})

test('a direct API call that succeeds after a failure is logged once', async (t) => {
  const session = createSession(t)
  await session.run(async ({ log, context }) => {
    log.step(1)
    await log.qaApi('/api/customers/people', { method: 'POST' })
    context.request = { fetch: async () => ({ status: () => 201, text: async () => '{}' }) }
    await log.qaApi('/api/customers/people', { method: 'POST' })
    await log.qaApi('/api/customers/people', { method: 'POST' })
  })
  assert.deepEqual(session.readEntries().filter((entry) => entry.kind === 'ok').map(({ via, step, method, route }) => ({ via, step, method, route })),
    [{ via: 'script', step: '1', method: 'POST', route: '/api/customers/people' }])
})

test('only a gateway error can be an environment error', async (t) => {
  const session = createSession(t)
  await session.run(({ log, answer }) => {
    log.step(1)
    answer(processesUrl, rejectedSave)()
    answer(processesUrl, { method: 'PUT' })()
  })
  const problems = session.check({
    ...cleanReport,
    unexpectedErrors: [{ step: 1, error: processesKey, outcome: 'ENVIRONMENT', why: 'Fixture mode', wrong: 'mode: single', corrected: 'mode: workflow' }],
  }).problems
  assert.match(problems[0], /only a 502 or 503/)
})

test('an allowlisted refusal must also carry its known message', async (t) => {
  const session = createSession(t)
  const ticketsUrl = `${baseUrl}/api/staff/portal/support-tickets`
  await session.run(({ answer }) => {
    answer(ticketsUrl, { status: 403, body: JSON.stringify({ ok: false, error: 'staff.errors.customerAccountNotLinked', code: 'customer_account_not_linked' }) })()
    answer(`${ticketsUrl}/options`, { status: 403, body: JSON.stringify({ ok: false, error: 'staff.errors.customerAccountNotLinked' }) })()
  })
  assert.deepEqual(session.check(cleanReport).problems, [])
  await session.run(({ answer }) => answer(ticketsUrl, { status: 403, body: JSON.stringify({ error: 'Forbidden' }) })())
  assert.deepEqual(session.check(cleanReport).unresolved.map((entry) => entry.error), ['GET /api/staff/portal/support-tickets → 403 "Forbidden"'])
})

test('known background noise, other origins and console errors do not block', async (t) => {
  const session = createSession(t)
  await session.run(({ answer, context }) => {
    answer(`${baseUrl}/api/auth/feature-check`, { method: 'POST', status: 401 })()
    answer(`${baseUrl}/api/dev-runtime/status`, { status: 404 })()
    answer(`${baseUrl}/api/workflows/definitions/0b9f8a52-37a5-4c5e-8d7b-0a5f3a1c9e11/draft`, { status: 404 })()
    answer('https://cdn.example.test/api/x', { status: 500 })()
    context.emit('console', { type: () => 'error', text: () => 'Refused to apply inline style' })
    context.emit('console', { type: () => 'log', text: () => 'hello' })
  })
  const { problems, review } = session.check(cleanReport)
  assert.deepEqual(problems, [])
  assert.deepEqual(review, [{ message: 'Refused to apply inline style', count: 1 }])
  await session.run(({ answer }) => answer(`${baseUrl}/api/auth/feature-check`, { method: 'POST', status: 500 })())
  assert.equal(session.check(cleanReport).problems.length, 1)
})

test('a late response belongs to the step that sent the request', async (t) => {
  const session = createSession(t)
  await session.run(({ log, answer }) => {
    log.step(1)
    const respond = answer(processesUrl, rejectedSave)
    log.step(2)
    respond()
  })
  assert.equal(session.check(cleanReport).unresolved[0].step, '1')
})

test('uncaught page errors need an outcome and query strings are never stored', async (t) => {
  const session = createSession(t)
  await session.run(async ({ log, answer, context, page }) => {
    log.step(1)
    await page.goto('/reset?token=raw-token')
    context.emit('weberror', { error: () => new Error('items is undefined') })
    answer(`${baseUrl}/api/auth/reset?token=raw-token`, { status: 410 })()
  })
  assert.deepEqual(session.check(cleanReport).unresolved.map((entry) => entry.error), ['page error: items is undefined', 'GET /api/auth/reset → 410'])
  assert.doesNotMatch(JSON.stringify(session.readEntries()), /raw-token/)
})

test('the plan is required and unknown steps are refused', async (t) => {
  const session = createSession(t)
  await assert.rejects(session.run(({ log }) => log.step(9)), /not in plan\.json/)
  fs.rmSync(path.join(session.artifactsDir, 'plan.json'))
  await assert.rejects(session.run(() => undefined), /freeze the QA plan/)
})

test('the command blocks a missing log or report and accepts NOT_EXECUTED', async (t) => {
  const session = createSession(t)
  const runChecker = () => spawnSync(process.execPath, [checkerPath, session.artifactsDir], { encoding: 'utf8' })
  const writeReport = (report) => fs.writeFileSync(path.join(session.artifactsDir, 'report.json'), JSON.stringify(report))
  writeReport(cleanReport)
  const withoutLog = runChecker()
  assert.equal(withoutLog.status, 1)
  assert.match(withoutLog.stderr, /no run was recorded/)
  writeReport({ verdict: 'NOT_EXECUTED' })
  assert.equal(runChecker().status, 0)
  await session.run(() => undefined)
  writeReport({ verdict: 'PASS' })
  assert.match(runChecker().stderr, /needs "unexpectedErrors"/)
  writeReport(cleanReport)
  assert.equal(runChecker().status, 0)
})
