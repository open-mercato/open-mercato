/**
 * The numeric guardrails a tenant may store have a ceiling.
 *
 * Size and rate caps are always enforced per the spec, but the write schema had
 * only minimums, so one tenant on a shared instance could store
 * `maxFetchBytes: Number.MAX_SAFE_INTEGER` and pull arbitrarily large pages into
 * shared memory. Two barriers: the write schema rejects values above the
 * ceiling, and the read path cuts rows saved before the ceiling existed.
 */
import { searchPolicySchema } from '@open-mercato/web-research'
import { GUARDRAIL_MAXIMUMS, guardrailsSchema, resolveWebSearchSettings } from '../policy'

function containerWithStoredGuardrails(guardrails: Record<string, unknown>) {
  return {
    resolve: (name: string) => {
      if (name !== 'moduleConfigService') throw new Error(`unexpected resolve: ${name}`)
      return { getRecord: async () => ({ source: 'tenant', value: { guardrails } }) }
    },
  } as never
}

describe('tenant guardrail maximums', () => {
  it.each([
    ['maxFetchBytes', Number.MAX_SAFE_INTEGER],
    ['callsPerTenantPerMinute', 1_000_000],
    ['searchesPerRun', GUARDRAIL_MAXIMUMS.searchesPerRun + 1],
    ['fetchesPerRun', GUARDRAIL_MAXIMUMS.fetchesPerRun + 1],
  ])('rejects %s above the ceiling', (field, value) => {
    expect(guardrailsSchema.safeParse({ [field]: value }).success).toBe(false)
  })

  it('accepts every guardrail at its ceiling', () => {
    expect(guardrailsSchema.safeParse({ ...GUARDRAIL_MAXIMUMS }).success).toBe(true)
  })

  it('keeps the sibling content.maxBytesPerPage ceiling', () => {
    expect(searchPolicySchema.safeParse({ content: { maxBytesPerPage: 5_000_000 } }).success).toBe(false)
  })

  it('cuts oversized values stored before the ceiling existed', async () => {
    const settings = await resolveWebSearchSettings(
      containerWithStoredGuardrails({
        maxFetchBytes: Number.MAX_SAFE_INTEGER,
        callsPerTenantPerMinute: 1_000_000,
        searchesPerRun: 10_000,
        fetchesPerRun: 10_000,
      }),
      'tenant-1',
      {} as NodeJS.ProcessEnv,
    )

    expect(settings.guardrails.maxFetchBytes).toBe(GUARDRAIL_MAXIMUMS.maxFetchBytes)
    expect(settings.guardrails.callsPerTenantPerMinute).toBe(GUARDRAIL_MAXIMUMS.callsPerTenantPerMinute)
    expect(settings.guardrails.searchesPerRun).toBe(GUARDRAIL_MAXIMUMS.searchesPerRun)
    expect(settings.guardrails.fetchesPerRun).toBe(GUARDRAIL_MAXIMUMS.fetchesPerRun)
  })

  it('leaves stored values within the ceiling untouched', async () => {
    const settings = await resolveWebSearchSettings(
      containerWithStoredGuardrails({ maxFetchBytes: 2048, callsPerTenantPerMinute: 30 }),
      'tenant-1',
      {} as NodeJS.ProcessEnv,
    )

    expect(settings.guardrails.maxFetchBytes).toBe(2048)
    expect(settings.guardrails.callsPerTenantPerMinute).toBe(30)
  })

  it('lets an operator env value above the ceiling stand', async () => {
    const operatorBytes = GUARDRAIL_MAXIMUMS.maxFetchBytes * 2
    const settings = await resolveWebSearchSettings(
      containerWithStoredGuardrails({ maxFetchBytes: operatorBytes }),
      'tenant-1',
      { OM_WEB_FETCH_MAX_BYTES: String(operatorBytes) } as NodeJS.ProcessEnv,
    )

    expect(settings.guardrails.maxFetchBytes).toBe(operatorBytes)
  })
})


describe('operator-aware tenant write ceilings', () => {
  it.each([
    ['searchesPerRun', 'OM_WEB_SEARCH_RATE_PER_RUN'],
    ['fetchesPerRun', 'OM_WEB_FETCH_RATE_PER_RUN'],
    ['callsPerTenantPerMinute', 'OM_WEB_SEARCH_RATE_PER_TENANT_PER_MINUTE'],
    ['maxFetchBytes', 'OM_WEB_FETCH_MAX_BYTES'],
  ] as const)('accepts the operator limit for %s but rejects anything larger', (field, environmentKey) => {
    const previous = process.env[environmentKey]
    const operatorLimit = GUARDRAIL_MAXIMUMS[field] * 2
    process.env[environmentKey] = String(operatorLimit)
    try {
      expect(guardrailsSchema.safeParse({ [field]: operatorLimit }).success).toBe(true)
      expect(guardrailsSchema.safeParse({ [field]: operatorLimit + 1 }).success).toBe(false)
    } finally {
      if (previous === undefined) delete process.env[environmentKey]
      else process.env[environmentKey] = previous
    }
  })
})
