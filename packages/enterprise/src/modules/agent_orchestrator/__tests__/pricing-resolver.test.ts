import type { EntityManager } from '@mikro-orm/postgresql'
import {
  envSchedules,
  loadScheduleCandidates,
  modelIdCandidates,
  pickSchedule,
  resolveStaticPriceSchedule,
} from '../lib/pricing/priceResolver'
import { priceRequests } from '../lib/pricing/runCost'
import { normalizeTotalsUsage } from '../lib/pricing/usageNormalizer'
import type { PriceSchedule } from '../lib/pricing/types'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
}))

function daysFrom(base: Date, days: number): string {
  return new Date(base.getTime() + days * 86_400_000).toISOString()
}

function schedule(partial: Partial<PriceSchedule>): PriceSchedule {
  return {
    id: partial.id ?? 'x',
    provider: partial.provider ?? 'openai',
    model: partial.model ?? 'gpt-6.1-sol',
    effectiveFrom: partial.effectiveFrom ?? '2026-12-01T00:00:00.000Z',
    source: partial.source ?? 'litellm',
    currency: 'USD',
    rules: partial.rules ?? [
      { meter: 'input', usdPerMillion: '2' },
      { meter: 'output', usdPerMillion: '10' },
    ],
    ...(partial.organizationId !== undefined ? { organizationId: partial.organizationId } : {}),
  }
}

describe('price resolution', () => {
  const at = new Date('2026-12-10T12:00:00.000Z')

  it('tolerates provider, region and date-suffixed model ids', () => {
    expect(modelIdCandidates('azure/eu/gpt-6.1-sol')).toEqual(['azure/eu/gpt-6.1-sol', 'gpt-6.1-sol'])
    expect(modelIdCandidates('claude-haiku-4-5-20251001')).toContain('claude-haiku-4-5')
  })

  it('a tenant override beats the synced catalog, which beats the built-in snapshot', () => {
    const picked = pickSchedule(
      [schedule({ id: 'builtin', source: 'builtin' }), schedule({ id: 'sync', source: 'litellm' }), schedule({ id: 'mine', source: 'override' })],
      { model: 'gpt-6.1-sol', at },
    )
    expect(picked?.id).toBe('mine')
  })

  it('takes the newest version already in force and ignores future-dated ones', () => {
    const picked = pickSchedule(
      [
        schedule({ id: 'old', effectiveFrom: daysFrom(at, -300) }),
        schedule({ id: 'current', effectiveFrom: daysFrom(at, -9) }),
        schedule({ id: 'future', effectiveFrom: daysFrom(at, 22) }),
      ],
      { model: 'gpt-6.1-sol', at },
    )
    expect(picked?.id).toBe('current')
  })

  it('prefers the run provider when the same model id is listed under several providers', () => {
    const picked = pickSchedule(
      [schedule({ id: 'azure', provider: 'azure' }), schedule({ id: 'openai', provider: 'openai' })],
      { model: 'gpt-6.1-sol', provider: 'openai', at },
    )
    expect(picked?.id).toBe('openai')
  })

  it('the built-in snapshot prices the demo model with no database', () => {
    const picked = resolveStaticPriceSchedule({ model: 'gpt-6.1-sol', provider: 'openai', at })
    expect(picked?.source).toBe('builtin')
    expect(picked?.rules).toEqual(expect.arrayContaining([{ meter: 'input', usdPerMillion: '2' }]))
  })

  it('a legacy provider-less env price wins over the catalog when the run names its provider', () => {
    const [env] = envSchedules('{"gpt-6.1-sol":{"inputPer1M":1,"outputPer1M":4}}')
    const picked = pickSchedule(
      [schedule({ id: 'sync', source: 'litellm', provider: 'openai' }), schedule({ id: 'builtin', source: 'builtin', provider: 'openai' }), env],
      { model: 'gpt-6.1-sol', provider: 'openai', at },
    )
    expect(picked?.source).toBe('env')
  })

  it('prices a run older than every catalog version at the oldest catalog version', () => {
    const picked = pickSchedule(
      [
        schedule({ id: 'newer', source: 'litellm', effectiveFrom: '2026-12-11T00:00:00.000Z' }),
        schedule({ id: 'oldest', source: 'litellm', effectiveFrom: '2026-12-10T00:00:00.000Z' }),
        schedule({ id: 'snapshot', source: 'builtin', effectiveFrom: '2026-12-10T00:00:00.000Z' }),
      ],
      { model: 'gpt-6.1-sol', at: new Date('2025-06-01T00:00:00.000Z') },
    )
    expect(picked?.id).toBe('oldest')
  })

  it('never applies a tenant override before its effective date', () => {
    const picked = pickSchedule(
      [schedule({ id: 'mine', source: 'override', effectiveFrom: '2026-12-10T00:00:00.000Z' }), schedule({ id: 'snapshot', source: 'builtin', effectiveFrom: '2026-12-10T00:00:00.000Z' })],
      { model: 'gpt-6.1-sol', at: new Date('2025-06-01T00:00:00.000Z') },
    )
    expect(picked?.id).toBe('snapshot')
  })

  it('reads legacy OM_AGENT_MODEL_PRICING pairs as env schedules', () => {
    const [env] = envSchedules('{"my-model":{"inputPer1M":1.5,"outputPer1M":6}}')
    expect(env).toMatchObject({ source: 'env', model: 'my-model' })
    expect(envSchedules('not json')).toEqual([])
  })

  it('isolates org-scoped overrides and prefers org-scoped overrides over legacy tenant-wide null overrides', () => {
    const orgA = '11111111-1111-4111-8111-111111111111'
    const orgB = '22222222-2222-4222-8222-222222222222'
    const candidates = [
      schedule({ id: 'builtin', source: 'builtin' }),
      schedule({ id: 'legacy-null', source: 'override', organizationId: null, effectiveFrom: '2026-12-09T00:00:00.000Z' }),
      schedule({ id: 'org-a-override', source: 'override', organizationId: orgA, effectiveFrom: '2026-12-02T00:00:00.000Z' }),
    ]

    expect(pickSchedule(candidates, { model: 'gpt-6.1-sol', organizationId: orgA, at })?.id).toBe('org-a-override')
    expect(pickSchedule(candidates, { model: 'gpt-6.1-sol', organizationId: orgB, at })?.id).toBe('legacy-null')
    expect(pickSchedule(candidates, { model: 'gpt-6.1-sol', organizationId: null, at })?.id).toBe('legacy-null')
    expect(
      pickSchedule([schedule({ id: 'builtin', source: 'builtin' }), schedule({ id: 'org-a-override', source: 'override', organizationId: orgA })], {
        model: 'gpt-6.1-sol',
        organizationId: orgB,
        at,
      })?.id,
    ).toBe('builtin')
  })

  it('queries DB override candidates scoped to organizationId or legacy null when org is set, and null-only otherwise', async () => {
    const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const findMock = findWithDecryption as jest.Mock
    findMock.mockReset()
    findMock.mockResolvedValue([])

    const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const orgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const em = {} as EntityManager

    await loadScheduleCandidates(em, { model: 'gpt-6.1-sol', tenantId, organizationId: orgId })
    expect(findMock.mock.calls[0][2]).toMatchObject({
      $or: [
        { tenantId: null },
        { tenantId, source: 'override', $or: [{ organizationId: orgId }, { organizationId: null }] },
      ],
    })

    findMock.mockClear()
    await loadScheduleCandidates(em, { model: 'gpt-6.1-sol', tenantId, organizationId: null })
    expect(findMock.mock.calls[0][2]).toMatchObject({
      $or: [{ tenantId: null }, { tenantId, source: 'override', organizationId: null }],
    })
  })
})

describe('run cost', () => {
  it('prices each request on its own and stores the sub-cent total', () => {
    const steps = [normalizeTotalsUsage(2_834, 368)!, normalizeTotalsUsage(1_000, 100)!]
    const stamp = priceRequests(steps, schedule({}))
    expect(stamp.costMicros).toBe(9_348 + 3_000)
    expect(stamp.costMinor).toBe(1)
    expect(stamp.usageDetail?.inputUncached).toBe(3_834)
  })

  it('keeps the usage but no cost when the model has no price', () => {
    const stamp = priceRequests([normalizeTotalsUsage(10, 10)!], null)
    expect(stamp.costMicros).toBeNull()
    expect(stamp.usageDetail).not.toBeNull()
  })
})
