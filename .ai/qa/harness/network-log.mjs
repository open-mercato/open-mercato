import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const LOG_FILE = 'network.jsonl'
export const PLAN_FILE = 'plan.json'
export const SETUP_STEP = 'setup'

const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const MAX_MESSAGE_LENGTH = 200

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

function readPlan(artifactsDir) {
  const planPath = path.join(artifactsDir, PLAN_FILE)
  if (!fs.existsSync(planPath)) {
    throw new Error(`[internal] ${planPath} is missing: freeze the QA plan before the first run`)
  }
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new Error(`[internal] ${planPath} must list at least one step`)
  }
  return Object.fromEntries(plan.steps.map((step) => {
    if (step.id === undefined) throw new Error(`[internal] every step in ${planPath} needs an id`)
    return [String(step.id), step.expectedErrors ?? []]
  }))
}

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
  const expectedErrors = readPlan(artifactsDir)
  const origin = new URL(baseUrl).origin
  const logPath = path.join(artifactsDir, LOG_FILE)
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

  const recordFailure = ({ via, method, url, status, step, openedAddress, readBody }) => {
    const id = randomUUID()
    write({ kind: 'http', id, via, step, method, route: normalizeRoute(url.pathname), status, openedAddress })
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

  write({ kind: 'run', origin, expectedErrors })

  for (const page of context.pages()) trackOpenedAddresses(page)
  context.on('page', trackOpenedAddresses)
  context.on('request', (request) => {
    requestSteps.set(request, currentStep)
    requestAddresses.set(request, readOpenedAddress(request))
  })
  context.on('response', (response) => {
    const status = response.status()
    if (status < 400) return
    const url = new URL(response.url())
    if (url.origin !== origin) return
    const request = response.request()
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
      if (response.status() >= 400 && url.origin === origin) {
        recordFailure({ via: 'script', method, url, status: response.status(), step, readBody: () => response.text() })
      }
      return response
    },
    async flush() {
      await Promise.all([...pending])
    },
  }
}
