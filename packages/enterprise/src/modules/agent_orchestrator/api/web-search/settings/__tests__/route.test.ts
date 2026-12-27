import { z } from 'zod'
import { CONTRACT_VERSION, SECRET_PLACEHOLDER, defineAdapterModule, instantiateAdapter } from '@open-mercato/web-research'
import { createFakeAdapter } from '@open-mercato/web-research/testing/fakeAdapter'

const mockSetValue = jest.fn().mockResolvedValue(undefined)
const mockGetRecord = jest.fn().mockResolvedValue(null)
const mockEncrypt = jest.fn(async (_container: unknown, _tenant: string, options: unknown) => ({
  adapterOptions: options,
  encrypted: true,
}))
const mockInvalidate = jest.fn().mockResolvedValue(undefined)
const mockResolveSettings = jest.fn()
const mockGetAuth = jest.fn()
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
type ScopedMutation = { action: 'write'; value: unknown } | { action: 'noop' }
const mockMutateScopedRecord = jest.fn(
  async (
    moduleId: string,
    name: string,
    scope: { tenantId?: string | null },
    mutator: (current: { value: unknown; updatedAt: string } | null) => Promise<ScopedMutation>,
  ) => {
    const record = (await mockGetRecord(moduleId, name, scope)) as { value: unknown } | null
    const before = record ? { value: record.value, updatedAt: '2026-12-01T00:00:00.000Z' } : null
    const decision = await mutator(before)
    if (decision.action === 'noop') return { before, after: before }
    await mockSetValue(moduleId, name, decision.value, { tenantId: scope.tenantId })
    return { before, after: { value: decision.value, updatedAt: '2026-12-16T00:00:00.000Z' } }
  },
)
const mockResolveFeatureOrganizationAccess = jest.fn(async () => ({ unrestricted: true, filterOrganizationIds: () => [] as string[] }))
const mockContainer = {
  resolve: (name: string): unknown => {
    if (name === 'moduleConfigService') {
      return {
        setValue: mockSetValue,
        getRecord: mockGetRecord,
        getScopedRecordFresh: async () => null,
        mutateScopedRecord: mockMutateScopedRecord,
      }
    }
    if (name === 'webResearchAdapterEntries') return adapters
    if (name === 'rbacService') return { resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess }
    if (name === 'commandBus') {
      return {
        execute: async (_id: string, options: { input: unknown; ctx: unknown }) => ({
          result: await updateWebSearchSettingsCommand.execute(options.input as never, options.ctx as never),
        }),
      }
    }
    throw new Error(`[internal] Unexpected service: ${name}`)
  },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => ({ warn: jest.fn() }) }),
}))
jest.mock('../../../../lib/webSearch/policy', () => ({
  ...jest.requireActual('../../../../lib/webSearch/policy'),
  resolveWebSearchSettings: (...args: unknown[]) => mockResolveSettings(...args),
  resolveWebSearchSettingsFromStored: (...args: unknown[]) => mockResolveSettings(...args),
}))
jest.mock('../../../../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: async () => ORG,
}))
jest.mock('../../../../lib/webSearch/registry', () => ({
  buildWebSearchAdapter: (
    entry: Parameters<typeof instantiateAdapter>[0],
    settings: { adapterOptions: Record<string, unknown> },
  ) => instantiateAdapter(entry, settings.adapterOptions[entry.module.id] ?? {}),
}))
jest.mock('../../../../lib/webSearch/healthCache', () => ({
  invalidateWebSearchHealthCache: (...args: unknown[]) => mockInvalidate(...args),
}))
jest.mock('../../../../lib/webSearch/secretStorage', () => ({
  adapterSecretFields: () => ({}),
  adapterOptionsCarrySecret: () => false,
  runWithAdapterSecretWritePin: (_container: unknown, _tenantId: string, run: () => Promise<unknown>) => run(),
  canEncryptSecrets: async () => true,
  describeSecretsWithoutKey: () => 'refused',
  encryptAdapterSecrets: (...args: Parameters<typeof mockEncrypt>) => mockEncrypt(...args),
}))

import { PUT } from '../route'
import { updateWebSearchSettingsCommand } from '../../../../commands/webSearch'
import { buildSettingsPatch } from '../../../../backend/settings/web-search/settingsPatch'

const adapters = ['tavily', 'firecrawl', 'exa'].map((id) => ({
  packageName: `fixture-${id}`,
  module: defineAdapterModule({
    id,
    kind: 'api',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({
      apiKey: z.string().optional(),
      accessToken: z.string().optional(),
      baseUrl: z.string().optional(),
      endpoint: z.url().optional(),
      searchEndpoint: z.string().url().optional(),
      prefixedEndpoint: z.string().startsWith('https://').url().optional(),
      fallbackUrl: z.url().default('https://fallback.example'),
      timeoutMs: z.number().optional(),
    }),
    createAdapter: () => createFakeAdapter({ id }),
  }),
}))

const original = { apiKey: 'fixture-key', baseUrl: 'https://original.example' }

async function save(adapterOptions?: Record<string, unknown>) {
  return PUT(new Request('http://localhost/api/agent_orchestrator/web-search/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(adapterOptions === undefined ? {} : { adapterOptions }) }),
  }))
}

function expectNoWrite() {
  expect(mockEncrypt).not.toHaveBeenCalled()
  expect(mockSetValue).not.toHaveBeenCalled()
  expect(mockInvalidate).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetRecord.mockResolvedValue(null)
  mockGetAuth.mockResolvedValue({ sub: 'user-1', tenantId: TENANT })
  mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
  mockResolveSettings.mockResolvedValue({
    policy: {},
    guardrails: {},
    source: 'tenant',
    adapterOptions: { tavily: { ...original }, firecrawl: { ...original }, exa: { ...original } },
  })
})

describe('web-search credential destination binding', () => {
  it.each(['tavily', 'firecrawl', 'exa'])('rejects a retarget with a masked %s key before any write', async (id) => {
    const response = await save({ [id]: { apiKey: SECRET_PLACEHOLDER, baseUrl: 'https://new.example' } })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'agent_orchestrator.webSearch.errors.reenterCredentials' })
    expectNoWrite()
  })

  it.each(['endpoint', 'searchEndpoint', 'prefixedEndpoint', 'fallbackUrl'])('protects every URL option, including %s', async (field) => {
    const response = await save({ tavily: { ...original, apiKey: SECRET_PLACEHOLDER, [field]: 'https://new.example' } })
    expect(response.status).toBe(400)
    expectNoWrite()
  })

  it('rejects removing an explicit URL to switch to the adapter default', async () => {
    expect((await save({ tavily: { apiKey: SECRET_PLACEHOLDER } })).status).toBe(400)
    expectNoWrite()
  })

  it('rejects adding an explicit URL to a previously default destination', async () => {
    mockResolveSettings.mockResolvedValue({ policy: {}, guardrails: {}, source: 'tenant', adapterOptions: { tavily: { apiKey: 'fixture-key' } } })
    expect((await save({ tavily: { apiKey: SECRET_PLACEHOLDER, baseUrl: 'https://new.example' } })).status).toBe(400)
    expectNoWrite()
  })

  it('keeps a hidden key when URL options stay omitted and adapter defaults still apply', async () => {
    mockResolveSettings.mockResolvedValue({ policy: {}, guardrails: {}, source: 'tenant', adapterOptions: { tavily: { apiKey: 'fixture-key' } } })
    expect((await save({ tavily: { apiKey: SECRET_PLACEHOLDER, timeoutMs: 1000 } })).status).toBe(200)
    expect(mockEncrypt.mock.calls[0][2]).toEqual({ tavily: { apiKey: 'fixture-key', timeoutMs: 1000 } })
  })

  it('preserves masked credentials and other adapters when saving unrelated options', async () => {
    expect((await save({ tavily: { ...original, apiKey: SECRET_PLACEHOLDER, timeoutMs: 1000 } })).status).toBe(200)
    expect(mockEncrypt.mock.calls[0][2]).toEqual({
      tavily: { ...original, timeoutMs: 1000 }, firecrawl: original, exa: original,
    })
    expect(mockSetValue).toHaveBeenCalledWith('agent_orchestrator', 'web_search', expect.any(Object), { tenantId: TENANT })
    expect(mockInvalidate).toHaveBeenCalledWith(mockContainer, TENANT)
  })

  it('allows retargeting with fresh credentials', async () => {
    const incoming = { apiKey: 'fixture-replacement', baseUrl: 'https://new.example' }
    expect((await save({ tavily: incoming })).status).toBe(200)
    expect(mockEncrypt.mock.calls[0][2]).toMatchObject({ tavily: incoming })
  })

  it('allows retargeting without restoring an omitted secret', async () => {
    const incoming = { baseUrl: 'https://new.example' }
    expect((await save({ tavily: incoming })).status).toBe(200)
    expect(mockEncrypt.mock.calls[0][2]).toEqual({ tavily: incoming, firecrawl: original, exa: original })
  })

  it('rejects removing another URL option even when baseUrl is unchanged', async () => {
    mockResolveSettings.mockResolvedValue({
      policy: {}, guardrails: {}, source: 'tenant',
      adapterOptions: { tavily: { ...original, fallbackUrl: 'https://custom.example' } },
    })
    expect((await save({ tavily: { ...original, apiKey: SECRET_PLACEHOLDER } })).status).toBe(400)
    expectNoWrite()
  })

  it('preserves hidden credentials with unchanged explicit default URL values', async () => {
    const options = { ...original, fallbackUrl: 'https://fallback.example' }
    mockResolveSettings.mockResolvedValue({ policy: {}, guardrails: {}, source: 'tenant', adapterOptions: { tavily: options } })
    expect((await save({ tavily: { ...options, apiKey: SECRET_PLACEHOLDER } })).status).toBe(200)
    expect(mockEncrypt.mock.calls[0][2]).toEqual({ tavily: options })
  })

  it('requires every masked secret to be re-entered even when another secret is fresh', async () => {
    expect((await save({ tavily: { apiKey: 'fixture-replacement', accessToken: SECRET_PLACEHOLDER, baseUrl: 'https://new.example' } })).status).toBe(400)
    expectNoWrite()
  })

  it('rejects the whole update when a later adapter retargets a hidden key', async () => {
    expect((await save({
      tavily: { ...original, apiKey: SECRET_PLACEHOLDER },
      exa: { apiKey: SECRET_PLACEHOLDER, baseUrl: 'https://new.example' },
    })).status).toBe(400)
    expectNoWrite()
  })

  it('preserves all adapters when the settings update omits adapter options', async () => {
    expect((await save()).status).toBe(200)
    expect(mockEncrypt.mock.calls[0][2]).toEqual({ tavily: original, firecrawl: original, exa: original })
  })

  it('rejects unauthenticated and unscoped writes before restoring secrets', async () => {
    mockGetAuth.mockResolvedValueOnce(null)
    expect((await save()).status).toBe(401)
    mockGetAuth.mockResolvedValueOnce({ sub: 'user-1' })
    expect((await save()).status).toBe(400)
    expect(mockResolveSettings).not.toHaveBeenCalled()
    expectNoWrite()
  })
})


describe('partial settings saves after another manager writes', () => {
  it('preserves the other manager minResults change when a stale screen edits concurrency', async () => {
    const baseline = { concurrency: 2, minResults: 5 }
    mockGetRecord.mockResolvedValue({ value: { ...baseline, minResults: 6 } })
    const response = await PUT(new Request('http://localhost/api/agent_orchestrator/web-search/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSettingsPatch({ ...baseline, concurrency: 4 }, baseline)),
    }))
    expect(response.status).toBe(200)
    expect(mockSetValue).toHaveBeenCalledWith('agent_orchestrator', 'web_search', expect.objectContaining({
      concurrency: 4,
      minResults: 6,
    }), { tenantId: TENANT })
    expect(mockEncrypt.mock.calls[0][2]).toEqual({ tavily: original, firecrawl: original, exa: original })
  })
})


describe('operator guardrails through the settings write boundary', () => {
  it.each([false, true])('round-trips an operator fetch limit and rejects an excess: exceeds=%s', async (exceeds) => {
    const previous = process.env.OM_WEB_FETCH_MAX_BYTES
    const operatorLimit = 8 * 1024 * 1024
    process.env.OM_WEB_FETCH_MAX_BYTES = String(operatorLimit)
    try {
      const response = await PUT(new Request('http://localhost/api/agent_orchestrator/web-search/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guardrails: { maxFetchBytes: operatorLimit + (exceeds ? 1 : 0) } }),
      }))
      expect(response.status).toBe(exceeds ? 400 : 200)
      if (exceeds) {
        expectNoWrite()
      } else {
        expect(mockSetValue).toHaveBeenCalledWith('agent_orchestrator', 'web_search', expect.objectContaining({
          guardrails: expect.objectContaining({ maxFetchBytes: operatorLimit }),
        }), { tenantId: TENANT })
      }
    } finally {
      if (previous === undefined) delete process.env.OM_WEB_FETCH_MAX_BYTES
      else process.env.OM_WEB_FETCH_MAX_BYTES = previous
    }
  })
})
