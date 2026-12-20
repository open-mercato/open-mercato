import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const LOG_FILE = 'network.jsonl'
export const PLAN_FILE = 'plan.json'
export const SETUP_STEP = 'setup'

export const REFUSAL_STATUSES = [401, 403]

const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const MAX_MESSAGE_LENGTH = 200
const BASE_ANSWERS = ['refused', 'worked']
const TEST_EXPECTATIONS = ['success', 'refusal']

const isFilled = (value) => typeof value === 'string' && value.trim().length > 0

export function normalizeRoute(pathname) {
  return pathname.split('/').map((segment) => (ID_SEGMENT.test(segment) ? ':id' : segment)).join('/')
}

function extractMessage(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return ''
  }
  if (!parsed || typeof parsed !== 'object') return ''
  const details = Array.isArray(parsed.details) ? parsed.details.map((detail) => detail?.message) : []
  const parts = [parsed.error, parsed.message, ...details].filter((part) => typeof part === 'string' && part.length > 0)
  return [...new Set(parts)].join(': ').replace(/\s+/g, ' ').slice(0, MAX_MESSAGE_LENGTH)
}

export function needsRefusalNote(expectedError) {
  const match = /^[A-Z]+\s+\S+\s+(\d{3})$/.exec(String(expectedError).trim())
  return Boolean(match) && !REFUSAL_STATUSES.includes(Number(match[1]))
}

/**
 * Every expected error other than a 401 or 403 needs a note in the step's `refusals`, keyed by the same text:
 * what the base branch answers, and for a refusal the PR adds, where it is announced and which tests send the request.
 */
export function readRefusalProblem(expectedError, refusal) {
  if (!refusal || typeof refusal !== 'object') {
    return `"${expectedError}" needs a "refusals" entry with onBase and evidence`
  }
  if (!BASE_ANSWERS.includes(refusal.onBase)) return `refusals["${expectedError}"].onBase must be "refused" or "worked"`
  if (!isFilled(refusal.evidence)) return `refusals["${expectedError}"] needs evidence: the base code, test or run that shows it`
  if (refusal.onBase === 'refused') return null
  if (!isFilled(refusal.announcedIn)) {
    return `refusals["${expectedError}"] works on the base branch, so it needs announcedIn: a quote from the PR or its spec that announces exactly this refusal`
  }
  const tests = refusal.existingTests
  if (!Array.isArray(tests) || tests.some((test) => !isFilled(test?.file) || !TEST_EXPECTATIONS.includes(test?.expects))) {
    return `refusals["${expectedError}"] needs existingTests: every test that sends this request in the shape the PR now refuses, as { "file", "expects": "success" | "refusal" } (an empty list when there is none)`
  }
  return null
}

export function readBrokenTest(refusal) {
  if (refusal?.onBase !== 'worked' || !Array.isArray(refusal.existingTests)) return null
  return refusal.existingTests.find((test) => test?.expects === 'success')?.file ?? null
}

function readPlan(artifactsDir) {
  const planPath = path.join(artifactsDir, PLAN_FILE)
  if (!fs.existsSync(planPath)) {
    throw new Error(`[internal] ${planPath} is missing: freeze the QA plan before the first run`)
  }
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new Error(`[internal] ${planPath} must list at least one step`)
  }
  const expectedErrors = {}
  const refusals = {}
  for (const step of plan.steps) {
    if (step.id === undefined) throw new Error(`[internal] every step in ${planPath} needs an id`)
    const stepId = String(step.id)
    expectedErrors[stepId] = step.expectedErrors ?? []
    const notes = step.refusals ?? {}
    for (const expectedError of expectedErrors[stepId].filter(needsRefusalNote)) {
      const problem = readRefusalProblem(expectedError, notes[expectedError])
      if (problem) throw new Error(`[internal] step ${stepId} in ${planPath}: ${problem}`)
    }
    if (Object.keys(notes).length > 0) refusals[stepId] = notes
  }
  return { expectedErrors, refusals }
}

function readFailedRequests(logPath) {
  const failed = new Set()
  if (!fs.existsSync(logPath)) return failed
  for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry?.kind === 'http') failed.add(requestKey(entry))
    if (entry?.kind === 'ok') failed.delete(requestKey(entry))
  }
  return failed
}

const requestKey = ({ step, method, route }) => JSON.stringify([step, method, route])

function readPathname(value) {
  try {
    return new URL(value).pathname
  } catch {
    return null
  }
}

function readPage(request) {
  try {
    return request.frame().page()
  } catch {
    return null
  }
}

/**
 * Records every failed response, page error and console error of a browser context.
 * The log is append-only across runs, so an error from an earlier run cannot be lost.
 */
export function attachNetworkLog(context, { artifactsDir, baseUrl }) {
  const { expectedErrors, refusals } = readPlan(artifactsDir)
  const origin = new URL(baseUrl).origin
  const logPath = path.join(artifactsDir, LOG_FILE)
  const failedRequests = readFailedRequests(logPath)
  const runId = randomUUID()
  const requestSteps = new WeakMap()
  const requestAddresses = new WeakMap()
  const openedAddresses = new WeakMap()
  const pending = new Set()
  let currentStep = SETUP_STEP

  const write = (entry) => fs.appendFileSync(logPath, `${JSON.stringify({ runId, at: new Date().toISOString(), ...entry })}\n`)

  const trackOpenedAddresses = (page) => {
    const goto = page.goto.bind(page)
    page.goto = (target, options) => {
      const url = new URL(target, baseUrl)
      if (url.origin === origin) {
        openedAddresses.set(page, url.pathname)
        write({ kind: 'goto', step: currentStep, address: url.pathname })
      } else {
        openedAddresses.delete(page)
      }
      return goto(target, options)
    }
  }

  // Only an error on the very page the script opened counts; after a click, redirect or client navigation it is the app's.
  const readOpenedAddress = (request) => {
    const page = readPage(request)
    const address = page && openedAddresses.get(page)
    if (!address) return undefined
    const current = request.isNavigationRequest() ? request.url() : page.url()
    return readPathname(current) === address ? address : undefined
  }

  const recordSuccess = ({ via, method, url, step }) => {
    const entry = { step, method, route: normalizeRoute(url.pathname) }
    if (!failedRequests.delete(requestKey(entry))) return
    write({ kind: 'ok', via, ...entry })
  }

  const recordFailure = ({ via, method, url, status, step, openedAddress, readBody }) => {
    const id = randomUUID()
    const route = normalizeRoute(url.pathname)
    failedRequests.add(requestKey({ step, method, route }))
    write({ kind: 'http', id, via, step, method, route, status, openedAddress })
    const detail = Promise.resolve()
      .then(readBody)
      .then((body) => {
        const message = extractMessage(body)
        if (message) write({ kind: 'detail', id, message })
      })
      .catch(() => undefined)
      .finally(() => pending.delete(detail))
    pending.add(detail)
  }

  write({ kind: 'run', origin, expectedErrors, refusals })

  for (const page of context.pages()) trackOpenedAddresses(page)
  context.on('page', trackOpenedAddresses)
  context.on('request', (request) => {
    requestSteps.set(request, currentStep)
    requestAddresses.set(request, readOpenedAddress(request))
  })
  context.on('response', (response) => {
    const status = response.status()
    const url = new URL(response.url())
    if (url.origin !== origin) return
    const request = response.request()
    if (status < 400) {
      recordSuccess({ via: 'browser', method: request.method(), url, step: requestSteps.get(request) ?? currentStep })
      return
    }
    recordFailure({
      via: 'browser',
      method: request.method(),
      url,
      status,
      step: requestSteps.get(request) ?? currentStep,
      openedAddress: requestAddresses.get(request) ?? (request.isNavigationRequest() ? readOpenedAddress(request) : undefined),
      readBody: () => response.text(),
    })
  })
  context.on('weberror', (webError) => {
    const error = webError.error()
    write({ kind: 'pageerror', step: currentStep, message: String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, MAX_MESSAGE_LENGTH) })
  })
  context.on('console', (message) => {
    if (message.type() !== 'error') return
    write({ kind: 'console', step: currentStep, message: message.text().replace(/\s+/g, ' ').slice(0, MAX_MESSAGE_LENGTH) })
  })

  return {
    step(id) {
      const stepId = String(id)
      if (stepId !== SETUP_STEP && !(stepId in expectedErrors)) {
        throw new Error(`[internal] step ${stepId} is not in ${PLAN_FILE}: add it there before running it`)
      }
      currentStep = stepId
    },
    async qaApi(target, options = {}) {
      const url = new URL(target, baseUrl)
      const method = (options.method ?? 'GET').toUpperCase()
      const step = currentStep
      const response = await context.request.fetch(url.href, { ...options, method })
      if (url.origin === origin) {
        if (response.status() >= 400) recordFailure({ via: 'script', method, url, status: response.status(), step, readBody: () => response.text() })
        else recordSuccess({ via: 'script', method, url, step })
      }
      return response
    },
    async flush() {
      await Promise.all([...pending])
    },
  }
}
