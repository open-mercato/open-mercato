/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'

const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

import { AgentCorrection } from '../data/entities'
import { CORRECTION_REASON_SAMPLE_CAP, loadCorrectionReasons } from '../lib/processes/kpis/snapshotService'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const from = new Date('2026-11-10T00:00:00.000Z')
const to = new Date('2026-12-10T00:00:00.000Z')

function fakeEm(ids: string[]) {
  const execute = jest.fn(async (_sql: string, _params: unknown[]) => ids.map((id) => ({ id })))
  const em = { getConnection: () => ({ execute }) } as unknown as EntityManager
  return { em, execute }
}

describe('loadCorrectionReasons (encrypted agent_corrections.reason)', () => {
  beforeEach(() => findWithDecryption.mockReset())

  it('groups decrypted reasons in JS: trimmed, truncated to 140 chars, top 5 by count, recency breaks ties', async () => {
    const longReason = `${'x'.repeat(140)}tail`
    const reasons: Record<string, string> = {
      c1: 'wrong amount',
      c2: '  wrong amount ',
      c3: 'missing docs',
      c4: 'wrong amount',
      c5: longReason,
      c6: `${'x'.repeat(140)}other tail`,
      c7: 'missing docs',
      c8: 'tone',
      c9: 'policy',
      c10: 'duplicate',
      c11: '   ',
    }
    const ids = Object.keys(reasons)
    const { em, execute } = fakeEm(ids)
    findWithDecryption.mockResolvedValue(ids.map((id) => ({ id, reason: reasons[id] })))

    const result = await loadCorrectionReasons(em, scope, 'def-1', from, to)

    expect(result).toEqual([
      { reason: 'wrong amount', count: 3 },
      { reason: 'missing docs', count: 2 },
      { reason: 'x'.repeat(140), count: 2 },
      { reason: 'tone', count: 1 },
      { reason: 'policy', count: 1 },
    ])
    const [sql, params] = execute.mock.calls[0]
    expect(sql).not.toMatch(/group by|left\(|trim\(/i)
    expect(sql).toMatch(/order by ac\.created_at desc, ac\.id desc\s+limit \?/)
    expect(params).toEqual(['t-1', 'o-1', 'def-1', from, to, CORRECTION_REASON_SAMPLE_CAP])
  })

  it('reads the reasons through findWithDecryption, scoped to the tenant and organization', async () => {
    const { em } = fakeEm(['c1', 'c2'])
    findWithDecryption.mockResolvedValue([
      { id: 'c1', reason: 'decrypted reason' },
      { id: 'c2', reason: 'decrypted reason' },
    ])

    const result = await loadCorrectionReasons(em, scope, 'def-1', from, to)

    expect(result).toEqual([{ reason: 'decrypted reason', count: 2 }])
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      AgentCorrection,
      { id: { $in: ['c1', 'c2'] }, tenantId: 't-1', organizationId: 'o-1' },
      { fields: ['id', 'tenantId', 'organizationId', 'reason'] },
      scope,
    )
  })

  it('bounds the sample at 500 corrections by default and honours an explicit cap', async () => {
    expect(CORRECTION_REASON_SAMPLE_CAP).toBe(500)
    const { em, execute } = fakeEm([])

    await loadCorrectionReasons(em, scope, 'def-1', from, to, 2)

    expect(execute.mock.calls[0][1].at(-1)).toBe(2)
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})
