/** @jest-environment node */
import { getEventCausation } from '@open-mercato/shared/lib/events/causation'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { interceptors } from '../../api/interceptors'
import {
  __resetRuleTriggerGuardsForTests,
  buildRuleTriggerHeaders,
  checkAndRecordOpenMercatoCallRateLimit,
  validateRuleTriggerGuard,
  verifyRuleTriggerChainHeaders,
} from '../trigger-guard'

const scope = { tenantId: 'tenant', organizationId: 'org' }
const nextChain = { chain: ['first', 'second'], depth: 2 }

beforeEach(__resetRuleTriggerGuardsForTests)

it('carries the visited rule list only into the intended scope', () => {
  const headers = new Headers(buildRuleTriggerHeaders(nextChain, scope))
  expect(verifyRuleTriggerChainHeaders(headers, scope)).toEqual(nextChain)
  expect(verifyRuleTriggerChainHeaders(headers, { ...scope, organizationId: 'other' })).toBeNull()
  expect(validateRuleTriggerGuard(nextChain, 'first')).toMatchObject({ allowed: false, reason: 'cycle_detected' })
  const step = validateRuleTriggerGuard(nextChain, 'third')
  expect(step.allowed).toBe(true)
  if (step.allowed) {
    expect(validateRuleTriggerGuard(step.nextState, 'fourth')).toMatchObject({ allowed: false, reason: 'depth_exceeded' })
  }
})

it('attaches verified origin to one request only', async () => {
  await runInOwnedRequestScope(async () => {
    await interceptors[0].before?.({ headers: buildRuleTriggerHeaders(nextChain, scope) } as never, scope as never)
    expect(getEventCausation()).toEqual({ ...scope, ...nextChain })
  })
  await runInOwnedRequestScope(async () => {
    await interceptors[0].before?.({ headers: {} } as never, scope as never)
    expect(getEventCausation()).toBeUndefined()
  })
})

it('bounds repeated calls independently per rule and organization', async () => {
  const opts = { ...scope, ruleId: 'first', maxCalls: 1 }
  jest.useFakeTimers().setSystemTime(new Date('2026-03-16T00:00:00Z'))
  try {
    expect((await checkAndRecordOpenMercatoCallRateLimit(null, opts)).allowed).toBe(true)
    expect((await checkAndRecordOpenMercatoCallRateLimit(null, opts)).allowed).toBe(false)
    expect((await checkAndRecordOpenMercatoCallRateLimit(null, { ...opts, organizationId: 'other' })).allowed).toBe(true)
    expect((await checkAndRecordOpenMercatoCallRateLimit(null, { ...opts, ruleId: 'second' })).allowed).toBe(true)
  } finally {
    jest.useRealTimers()
  }
})
