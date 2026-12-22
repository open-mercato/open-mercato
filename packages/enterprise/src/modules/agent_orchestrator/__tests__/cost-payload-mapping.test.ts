import { mapRun } from '../components/types'
import { mapProcessProjection } from '../components/processTypes'

const runBase = {
  id: '11111111-1111-4111-8111-111111111111',
  agent_id: 'agent_orchestrator.test',
  status: 'completed',
  created_at: '2026-12-11T10:00:00.000Z',
  cost_minor: 0,
  currency: 'USD',
}

describe('exact cost in run and execution payloads', () => {
  it('reads the flat cost_amount column of list rows', () => {
    expect(mapRun({ ...runBase, cost_amount: '0.003412' })?.costMicros).toBe(3412)
  })

  it('reads the embedded cost of a serialized run entity (run detail route)', () => {
    const run = mapRun({
      ...runBase,
      cost: { amount: '0.003412', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    })
    expect(run?.costMicros).toBe(3412)
  })

  it('keeps the legacy fallback when no exact cost exists', () => {
    expect(mapRun({ ...runBase, cost: null })?.costMicros).toBeNull()
  })

  it('reads the embedded cost of a serialized execution entity (execution detail route)', () => {
    const projection = mapProcessProjection({
      workflowInstanceId: '22222222-2222-4222-8222-222222222222',
      status: 'completed',
      costMinor: 0,
      cost: { amount: '0.010005', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    })
    expect(projection?.costAmount).toBe('0.010005')
    expect(projection?.costMicros).toBe(10005)
    expect(projection?.currency).toBe('USD')
  })

  it('reads the flat columns of execution list rows', () => {
    const projection = mapProcessProjection({
      workflow_instance_id: '22222222-2222-4222-8222-222222222222',
      status: 'completed',
      cost_amount: '1.5',
      cost_currency_code: 'USD',
    })
    expect(projection?.costMicros).toBe(1_500_000)
  })
})
