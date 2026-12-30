/** @jest-environment node */

const reportStepProgress = jest.fn(async (..._args: unknown[]) => ({ ok: true }))
jest.mock('../../lib/step-progress', () => {
  const actual = jest.requireActual('../../lib/step-progress')
  return { ...actual, reportStepProgress: (...args: unknown[]) => reportStepProgress(...args) }
})

const handle = require('../step-progress-reported').default as typeof import('../step-progress-reported').default

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const INSTANCE = '33333333-3333-4333-8333-333333333333'
const forkedEm = { forked: true }

function ctx(scope: { tenantId?: string | null; organizationId?: string | null }) {
  return {
    resolve: <T,>() => ({ fork: () => forkedEm }) as T,
    ...scope,
  }
}

const payload = {
  instanceId: INSTANCE,
  stepId: 'call_customer',
  subStatus: 'ringing',
  tenantId: TENANT,
  organizationId: ORG,
}

beforeEach(() => reportStepProgress.mockClear())

describe('workflows.step.progress_reported subscriber', () => {
  it('applies a report whose payload scope matches the trusted emit scope', async () => {
    await handle(payload, ctx({ tenantId: TENANT, organizationId: ORG }))
    expect(reportStepProgress).toHaveBeenCalledWith(forkedEm, expect.objectContaining({
      instanceId: INSTANCE,
      stepId: 'call_customer',
      subStatus: 'ringing',
      tenantId: TENANT,
      organizationId: ORG,
    }))
  })

  it('ignores a report emitted without a trusted scope', async () => {
    await handle(payload, ctx({}))
    expect(reportStepProgress).not.toHaveBeenCalled()
  })

  it('ignores a report addressing another organization', async () => {
    await handle(payload, ctx({ tenantId: TENANT, organizationId: '44444444-4444-4444-8444-444444444444' }))
    expect(reportStepProgress).not.toHaveBeenCalled()
  })

  it('ignores a malformed report', async () => {
    await handle({ ...payload, subStatus: 'Not A Key' }, ctx({ tenantId: TENANT, organizationId: ORG }))
    await handle(null, ctx({ tenantId: TENANT, organizationId: ORG }))
    expect(reportStepProgress).not.toHaveBeenCalled()
  })
})
