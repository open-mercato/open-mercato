import { applyLiveProposalCountDelta } from '../liveProposalCount'

const thread = {
  id: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

describe('applyLiveProposalCountDelta', () => {
  it('runs one atomic, floored update on the given EntityManager, scoped by tenant and organization', async () => {
    const em = { execute: jest.fn(async () => undefined) }
    const now = new Date('2026-12-27T10:00:00.000Z')

    await applyLiveProposalCountDelta(em as never, thread, -1, now)

    expect(em.execute).toHaveBeenCalledTimes(1)
    const [sql, params] = em.execute.mock.calls[0] as unknown as [string, unknown[]]
    const normalized = sql.replace(/\s+/g, ' ')
    expect(normalized).toContain('UPDATE assisted_selling_threads')
    expect(normalized).toContain('live_proposal_count = GREATEST(live_proposal_count + ?, 0)')
    expect(normalized).toContain("updated_at = GREATEST(CAST(? AS timestamptz), updated_at + INTERVAL '1 millisecond')")
    expect(normalized).toContain('WHERE id = ? AND tenant_id = ? AND organization_id = ?')
    expect(params).toEqual([-1, now.toISOString(), thread.id, thread.tenantId, thread.organizationId])
  })

  it('stamps updated_at with the application clock by default', async () => {
    const em = { execute: jest.fn(async () => undefined) }
    const before = Date.now()

    await applyLiveProposalCountDelta(em as never, thread, 1)

    const params = (em.execute.mock.calls[0] as unknown as [string, unknown[]])[1]
    expect(params[0]).toBe(1)
    expect(new Date(params[1] as string).getTime()).toBeGreaterThanOrEqual(before)
  })
})
