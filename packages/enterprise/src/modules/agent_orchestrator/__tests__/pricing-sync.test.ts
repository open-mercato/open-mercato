/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { changedSchedules, crossCheck, readPricingSyncConfig, syncPriceCatalog, DEFAULT_LITELLM_PRICES_URL } from '../lib/pricing/syncService'
import { rulesContentHash } from '../lib/pricing/sources'
import type { PriceSchedule } from '../lib/pricing/types'

const litellmPayload = {
  'gpt-test': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 0.000002, output_cost_per_token: 0.00001 },
  'gpt-same': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 0.000001, output_cost_per_token: 0.000004 },
}
const modelsDevPayload = {
  openai: {
    models: {
      'gpt-test': { cost: { input: 2.5, output: 10 } },
      'gpt-same': { cost: { input: 1, output: 4 } },
    },
  },
}

function schedule(model: string, input: string, source: PriceSchedule['source'] = 'litellm'): PriceSchedule {
  return {
    id: `${source}:${model}`,
    provider: 'openai',
    model,
    effectiveFrom: '2026-12-11T00:00:00.000Z',
    source,
    currency: 'USD',
    rules: [
      { meter: 'input', usdPerMillion: input },
      { meter: 'output', usdPerMillion: '10' },
    ],
  }
}

function fakeEm(latest: Array<{ provider: string; model: string; source: string; content_hash: string | null }> = []) {
  const executed: Array<{ sql: string; params: unknown[] }> = []
  const inserted: Array<Record<string, unknown>> = []
  const em = {
    getConnection: () => ({
      execute: async (sql: string, params: unknown[]) => {
        executed.push({ sql, params })
        if (sql.includes('distinct on (provider, model, source)')) return latest
        if (sql.startsWith('insert into agent_pricing_discrepancies')) return [{ id: `d-${executed.length}` }]
        if (sql.startsWith('select id, provider')) return []
        return []
      },
    }),
    insertMany: async (_entity: unknown, rows: Array<Record<string, unknown>>) => {
      inserted.push(...rows)
    },
  } as unknown as EntityManager
  return { em, executed, inserted }
}

function fetchFrom(map: Record<string, unknown | Error>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    const entry = Object.entries(map).find(([key]) => url.includes(key))?.[1]
    if (!entry || entry instanceof Error) throw entry ?? new Error('not mocked')
    return new Response(JSON.stringify(entry), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

const config = { enabled: true, litellmUrl: 'https://litellm.test/prices.json', modelsDevUrl: 'https://models.test/api.json', thresholdPct: 5 }

describe('pricing sync', () => {
  it('reads env config, turns off with OM_AGENT_PRICING_SYNC=off and ignores non-http urls', () => {
    expect(readPricingSyncConfig({ OM_AGENT_PRICING_SYNC: 'off' } as NodeJS.ProcessEnv).enabled).toBe(false)
    const parsed = readPricingSyncConfig({ OM_AGENT_PRICING_LITELLM_URL: 'file:///etc/passwd', OM_AGENT_PRICING_DIFF_THRESHOLD: '12' } as NodeJS.ProcessEnv)
    expect(parsed.enabled).toBe(true)
    expect(parsed.litellmUrl).toBe(DEFAULT_LITELLM_PRICES_URL)
    expect(parsed.thresholdPct).toBe(12)
  })

  it('inserts a version only when the rules changed', () => {
    const unchanged = schedule('a', '2')
    const changed = schedule('b', '3')
    const latest = new Map([
      ['litellm|openai|a', rulesContentHash(unchanged.rules)],
      ['litellm|openai|b', rulesContentHash(schedule('b', '2').rules)],
    ])
    expect(changedSchedules([unchanged, changed, schedule('c', '1')], latest).map((entry) => entry.model)).toEqual(['b', 'c'])
  })

  it('cross-checks only models both sources price', () => {
    const { compared, found } = crossCheck([schedule('a', '2'), schedule('only-primary', '2')], [schedule('a', '2.5', 'models_dev')], 5)
    expect([...compared]).toEqual(['openai/a'])
    expect(found).toEqual([expect.objectContaining({ model: 'a', meter: 'input', primaryValue: '2', checkValue: '2.5', diffPct: 20 })])
  })

  it('syncs both sources and opens a discrepancy for a meter that differs beyond the threshold', async () => {
    const { em, inserted, executed } = fakeEm()
    const result = await syncPriceCatalog(em, {
      config,
      now: new Date('2026-12-11T03:00:00.000Z'),
      fetchImpl: fetchFrom({ 'litellm.test': litellmPayload, 'models.test': modelsDevPayload }),
    })
    expect(result.sources.map((source) => [source.source, source.fetched, source.inserted, source.error])).toEqual([
      ['litellm', 2, 2, null],
      ['models_dev', 2, 2, null],
    ])
    expect(inserted.every((row) => row.tenantId === null && typeof row.contentHash === 'string')).toBe(true)
    expect(inserted.every((row) => row.createdAt instanceof Date && row.updatedAt instanceof Date)).toBe(true)
    expect(result.compared).toBe(2)
    expect(result.discrepanciesOpened).toBe(1)
    const discrepancyInsert = executed.find((entry) => entry.sql.startsWith('insert into agent_pricing_discrepancies'))
    expect(discrepancyInsert?.params.slice(0, 3)).toEqual(['openai', 'gpt-test', 'input'])
  })

  it('keeps the last rows of a source that fails and still syncs the other', async () => {
    const { em, inserted } = fakeEm()
    const result = await syncPriceCatalog(em, {
      config,
      fetchImpl: fetchFrom({ 'litellm.test': litellmPayload, 'models.test': new Error('offline') }),
    })
    expect(result.sources[0].error).toBeNull()
    expect(result.sources[1].error).toBe('offline')
    expect(inserted.every((row) => row.source === 'litellm')).toBe(true)
    expect(result.discrepanciesOpened).toBe(0)
  })

  it('does nothing when switched off', async () => {
    const { em, executed } = fakeEm()
    const result = await syncPriceCatalog(em, { config: { ...config, enabled: false } })
    expect(result.skipped).toBe(true)
    expect(executed).toHaveLength(0)
  })
})

describe('catalog usage attribution', () => {
  const { usageOwnerKeys } = jest.requireActual('../lib/pricing/catalogService') as typeof import('../lib/pricing/catalogService')
  const rows = [
    { key: '302ai/gpt-x', provider: '302ai', model: 'gpt-x', available: false, source: 'models_dev' },
    { key: 'azure/gpt-x', provider: 'azure', model: 'gpt-x', available: false, source: 'litellm' },
    { key: 'openai/gpt-x', provider: 'openai', model: 'gpt-x', available: true, source: 'litellm' },
    { key: 'openai/unused', provider: 'openai', model: 'unused', available: true, source: 'litellm' },
  ]
  const usage = (providers: string[]) => new Map([['gpt-x', { runs: 3, agents: 1, costMicros: 10, providers }]])

  it('gives a model’s spend to exactly one catalog row', () => {
    expect([...usageOwnerKeys(rows, usage([])).keys()]).toEqual(['openai/gpt-x'])
  })

  it('prefers the provider that priced the runs', () => {
    expect([...usageOwnerKeys(rows, usage(['azure'])).keys()]).toEqual(['azure/gpt-x'])
  })

  it('falls back to the strongest source when no provider serves the model', () => {
    const unavailable = rows.map((row) => ({ ...row, available: false }))
    expect([...usageOwnerKeys(unavailable, usage([])).keys()]).toEqual(['azure/gpt-x'])
  })
})
