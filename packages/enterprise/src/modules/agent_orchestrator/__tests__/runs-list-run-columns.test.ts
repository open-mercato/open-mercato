/** @jest-environment node */
import { runListQuerySchema } from '../data/validators'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({ GET: jest.fn() })),
}))

type RunListOptions = {
  list: {
    fields: string[]
    buildFilters: (query: Record<string, unknown>, ctx?: unknown) => Promise<Record<string, unknown>>
  }
}

const INVOKER = '11111111-1111-4111-8111-111111111111'

async function loadRunListOptions(): Promise<RunListOptions> {
  const { makeCrudRoute } = await import('@open-mercato/shared/lib/crud/factory')
  await import('../api/runs/route')
  return (makeCrudRoute as jest.Mock).mock.calls[0][0] as RunListOptions
}

describe('GET /runs — promoted run columns', () => {
  it('projects the promoted columns', async () => {
    const options = await loadRunListOptions()
    expect(options.list.fields).toEqual(
      expect.arrayContaining([
        'invoker_kind',
        'invoker_user_id',
        'entry_point',
        'channel',
        'correlation_id',
        'definition_hash',
        'capture_level',
        'integrity_outcome',
      ]),
    )
  })

  it('filters on entry point, correlation id, invoker and integrity outcome directly on agent_runs', async () => {
    const options = await loadRunListOptions()
    const query = runListQuerySchema.parse({
      entryPoint: 'run_api',
      correlationId: 'corr-1',
      invokerUserId: INVOKER,
      integrityOutcome: 'flagged',
      source: 'runtime',
    })
    await expect(options.list.buildFilters(query)).resolves.toEqual({
      source: { $eq: 'runtime' },
      entry_point: { $eq: 'run_api' },
      correlation_id: { $eq: 'corr-1' },
      invoker_user_id: { $eq: INVOKER },
      integrity_outcome: { $eq: 'flagged' },
    })
  })

  it('builds the needs-review facet from the run-level integrity outcome without a run-id cap', async () => {
    const options = await loadRunListOptions()
    const filters = await options.list.buildFilters(runListQuerySchema.parse({ filter: 'needs-review', source: 'eval' }))
    expect(filters).toEqual({
      source: { $eq: 'eval' },
      'run_reviews.id': { $exists: false },
      $or: [
        { eval_passed: { $eq: false } },
        { confidence: { $lt: 0.5 } },
        { integrity_outcome: { $eq: 'needs_review' } },
      ],
    })
  })

  it('builds the not-applicable facet as an AND on the run-level integrity outcome', async () => {
    const options = await loadRunListOptions()
    const filters = await options.list.buildFilters(
      runListQuerySchema.parse({ filter: 'not-applicable', agentId: 'agent.one' }),
    )
    expect(filters).toEqual({
      agent_id: { $eq: 'agent.one' },
      'run_reviews.id': { $exists: false },
      $and: [{ integrity_outcome: { $eq: 'not_applicable' } }],
    })
  })

  it.each(['needs-review', 'not-applicable'])('keeps reviewed runs in the %s facet when includeReviewed is true', async (filter) => {
    const options = await loadRunListOptions()
    const filters = await options.list.buildFilters(runListQuerySchema.parse({ filter, includeReviewed: 'true' }))
    expect(filters).not.toHaveProperty(['run_reviews.id'])
  })

  it('rejects malformed promoted-column filters', () => {
    expect(runListQuerySchema.safeParse({ invokerUserId: 'not-a-uuid' }).success).toBe(false)
    expect(runListQuerySchema.safeParse({ integrityOutcome: 'bogus' }).success).toBe(false)
    expect(runListQuerySchema.safeParse({ correlationId: 'x'.repeat(129) }).success).toBe(false)
    expect(runListQuerySchema.safeParse({ entryPoint: 'x'.repeat(33) }).success).toBe(false)
  })
})
