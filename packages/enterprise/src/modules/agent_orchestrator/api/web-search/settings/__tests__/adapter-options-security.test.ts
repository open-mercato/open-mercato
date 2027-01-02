/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import type { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { withRequireWriteDek } from '@open-mercato/shared/lib/testing/encryptionServiceDouble'
import {
  CONTRACT_VERSION,
  READY,
  blocked,
  defineAdapterModule,
  describeOptionsSchema,
  searchOk,
  type AdapterModule,
} from '@open-mercato/web-research'
import { GET, PUT } from '../route'
import { GET as getHealth } from '../../health/route'
import { POST as postPreview } from '../../preview/route'
import {
  UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
  updateWebSearchSettingsCommand,
  type UpdateWebSearchSettingsCommandInput,
} from '../../../../commands/webSearch'
import {
  WEB_SEARCH_CONFIG_MODULE,
  WEB_SEARCH_CONFIG_NAME,
  resolveWebSearchSettings,
  type WebSearchSettings,
} from '../../../../lib/webSearch/policy'
import { buildWebSearchAdapter } from '../../../../lib/webSearch/registry'
import { webFetchTool, webSearchTool } from '../../../../lib/webSearch/tools'
import { withinAgentRun } from '../../../../lib/webSearch/__tests__/agentRunFixture'
import { FIXTURE_ORG, makeModuleConfigTestEm, registerWebSearchCommandDoubles } from './support/webSearchSettingsFixture'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('../../../../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: async () => '22222222-2222-4222-8222-222222222222',
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('../../../../lib/runtime/activeAgent', () => ({
  resolveActiveAgentId: async () => null,
}))
jest.mock('../../../../lib/webSearch/guardrails', () => ({
  chargeAdapterCalls: jest.fn(async () => undefined),
  chargeWebFetchBudget: jest.fn(async () => undefined),
  enforceWebSearchRateLimit: jest.fn(async () => ({ ok: true as const })),
  getSearchAdapterCalls: jest.fn(() => new Map()),
  resolveRunId: jest.fn(async () => null),
  resolveSpentAdapterBudgets: jest.fn(async () => new Set<string>()),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const SETTINGS_URL = 'http://localhost/api/agent_orchestrator/web-search/settings'
const HEALTH_URL = 'http://localhost/api/agent_orchestrator/web-search/health?probe=1&adapter=browser&force=1'
const PREVIEW_URL = 'http://localhost/api/agent_orchestrator/web-search/preview'

function makeTestAdapters() {
  const receivedOptions: Record<string, Array<{ options: Record<string, unknown>; host: unknown }>> = {
    browser: [],
    'model-native': [],
    'serp-html': [],
    tavily: [],
    searxng: [],
  }

  const browserModule = defineAdapterModule({
    id: 'browser',
    kind: 'browser',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({
      engines: z.array(z.enum(['ddg-html', 'ddg-lite'])).min(1).optional(),
      userAgent: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(1000).max(120_000).optional(),
    }),
    createAdapter: (options, host) => {
      receivedOptions.browser.push({ options: options as Record<string, unknown>, host })
      return {
        id: 'browser',
        kind: 'browser',
        capabilities: {
          search: true,
          fetch: true,
          snippets: true,
          content: true,
          freshness: true,
          siteFilter: true,
          cost: 'metered',
        },
        probeCost: 'heavy',
        readiness: () => READY,
        search: async () => searchOk([{ url: 'https://example.test/browser-hit', title: 'Browser hit', snippet: 'ok' }]),
        fetch: async (req) => ({
          status: 'ok',
          page: {
            url: req.url,
            title: 'Browser fetch',
            text: 'rendered cleanly',
            contentType: 'text/html',
            status: 200,
            truncated: false,
            renderedWith: 'browser',
          },
        }),
        healthCheck: async () => ({ ok: true, detail: 'sidecar ready' }),
        dispose: async () => undefined,
      }
    },
  })

  const modelModule = defineAdapterModule({
    id: 'model-native',
    kind: 'model',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({
      maxUses: z.number().int().min(1).max(10).optional(),
      resolveModel: z.custom<() => unknown>((value) => typeof value === 'function').optional(),
      generate: z.custom<() => unknown>((value) => typeof value === 'function').optional(),
      loadTools: z.custom<() => unknown>((value) => typeof value === 'function').optional(),
    }),
    createAdapter: (options, host) => {
      receivedOptions['model-native'].push({ options: options as Record<string, unknown>, host })
      return {
        id: 'model-native',
        kind: 'model',
        capabilities: {
          search: true,
          fetch: false,
          snippets: true,
          content: false,
          freshness: true,
          siteFilter: true,
          cost: 'llm-tokens',
        },
        probeCost: 'free',
        readiness: () => READY,
        search: async () => blocked('primary blocked'),
        healthCheck: async () => ({ ok: true }),
      }
    },
  })

  const serpModule = defineAdapterModule({
    id: 'serp-html',
    kind: 'serp',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({
      engines: z.array(z.enum(['ddg-html', 'ddg-lite'])).min(1).optional(),
      maxBytes: z.number().int().min(4096).max(4 * 1024 * 1024).optional(),
    }),
    createAdapter: (options, host) => {
      receivedOptions['serp-html'].push({ options: options as Record<string, unknown>, host })
      return {
        id: 'serp-html',
        kind: 'serp',
        capabilities: {
          search: true,
          fetch: false,
          snippets: true,
          content: false,
          freshness: true,
          siteFilter: true,
          cost: 'free',
        },
        probeCost: 'free',
        readiness: () => READY,
        search: async () => blocked('challenge page'),
      }
    },
  })

  const tavilyModule = defineAdapterModule({
    id: 'tavily',
    kind: 'api',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({
      apiKey: z.string().min(1).optional(),
      baseUrl: z.url().optional(),
      searchDepth: z.enum(['basic', 'advanced']).optional(),
      includeContent: z.boolean().optional(),
      timeoutMs: z.number().int().min(1000).max(120_000).optional(),
    }),
    createAdapter: (options, host) => {
      receivedOptions.tavily.push({ options: options as Record<string, unknown>, host })
      return {
        id: 'tavily',
        kind: 'api',
        capabilities: {
          search: true,
          fetch: false,
          snippets: true,
          content: false,
          freshness: false,
          siteFilter: true,
          cost: 'metered',
        },
        probeCost: 'billable',
        readiness: () => READY,
        search: async () => searchOk([{ url: 'https://example.test/tavily', title: 'Tavily', snippet: 'ok' }]),
      }
    },
  })

  const searxngModule = defineAdapterModule({
    id: 'searxng',
    kind: 'serp',
    contractVersion: CONTRACT_VERSION,
    optionsSchema: z.object({
      baseUrl: z.url().optional(),
      engines: z.array(z.string().min(1)).optional(),
      language: z.string().min(2).max(16).optional(),
      timeoutMs: z.number().int().min(1000).max(120_000).optional(),
    }),
    createAdapter: (options, host) => {
      receivedOptions.searxng.push({ options: options as Record<string, unknown>, host })
      return {
        id: 'searxng',
        kind: 'serp',
        capabilities: {
          search: true,
          fetch: false,
          snippets: true,
          content: false,
          freshness: true,
          siteFilter: true,
          cost: 'free',
        },
        probeCost: 'free',
        readiness: () => READY,
        search: async () => searchOk([]),
      }
    },
  })

  const entries = [
    { packageName: '@open-mercato/web-research-browser', module: browserModule },
    { packageName: '@open-mercato/web-research-model', module: modelModule },
    { packageName: '@open-mercato/web-research-serp', module: serpModule },
    { packageName: '@open-mercato/web-research-tavily', module: tavilyModule },
    { packageName: '@open-mercato/web-research-searxng', module: searxngModule },
  ]

  return { entries, receivedOptions, browserModule }
}

function makeFixture(options: { canManage?: boolean } = {}) {
  const canManage = options.canManage ?? true
  const rows: ModuleConfig[] = []
  const dek = generateDek()
  const flush = jest.fn(async () => undefined)
  const container = createContainer() as AppContainer
  const { entries, receivedOptions, browserModule } = makeTestAdapters()
  const em = makeModuleConfigTestEm(rows, flush, { tail: Promise.resolve() })

  registerWebSearchCommandDoubles(container)
  container.register({
    em: asValue(em),
    tenantEncryptionService: asValue(
      withRequireWriteDek({
        isEnabled: () => true,
        getWriteDek: async () => ({ key: dek }),
        createDek: async () => null,
        getReadDeks: async () => [{ key: dek }],
      }),
    ),
    webResearchAdapterEntries: asValue(entries),
    rbacService: asValue({
      resolveFeatureOrganizationAccess: async () => ({
        unrestricted: canManage,
        filterOrganizationIds: () => (canManage ? [FIXTURE_ORG] : []),
      }),
      userHasAllFeatures: async () => canManage,
    }),
  })
  const moduleConfigService = createModuleConfigService(container)
  container.register({ moduleConfigService: asValue(moduleConfigService) })

  jest.mocked(createRequestContainer).mockResolvedValue(container)
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: FIXTURE_ORG } as never)

  const storedValue = () => rows.find((row) => row.tenantId === TENANT)?.valueJson as Record<string, unknown> | undefined
  const seedLegacyRow = (valueJson: Record<string, unknown>) => {
    rows.push({
      id: 'legacy-row',
      moduleId: WEB_SEARCH_CONFIG_MODULE,
      name: WEB_SEARCH_CONFIG_NAME,
      tenantId: TENANT,
      valueJson,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    } as ModuleConfig)
  }

  return { container, rows, flush, storedValue, seedLegacyRow, entries, receivedOptions, browserModule }
}

function putSettings(body: unknown) {
  return PUT(
    new Request(SETTINGS_URL, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

function sampleValueForKind(kind: string, choices?: readonly string[], format?: string): unknown {
  if (kind === 'number') return 5000
  if (kind === 'boolean') return true
  if (kind === 'enum') return choices?.[0] ?? 'basic'
  if (kind === 'stringList') return ['duckduckgo']
  if (format === 'url') return 'https://example.test'
  return 'sample-value'
}

describe('web-search adapter option allowlisting and sidecar isolation (#13870)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects browser.sidecar.sidecarPath on PUT before any write', async () => {
    const { flush, storedValue } = makeFixture()

    const response = await putSettings({
      adapterOptions: {
        browser: {
          sidecar: { sidecarPath: '--eval=process.stderr.write("MARK");process.exit(3)' },
        },
      },
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'agent_orchestrator.webSearch.errors.unsupportedAdapterOption' })
    expect(flush).not.toHaveBeenCalled()
    expect(storedValue()).toBeUndefined()
  })

  it('rejects host-only z.custom keys, unknown keys, unknown adapters, and non-object options on PUT', async () => {
    const { flush } = makeFixture()

    const cases = [
      { adapterOptions: { 'model-native': { resolveModel: 'injected' } } },
      { adapterOptions: { 'model-native': { generate: 'injected' } } },
      { adapterOptions: { 'model-native': { loadTools: 'injected' } } },
      { adapterOptions: { browser: { unknownFlag: true } } },
      { adapterOptions: { 'nonexistent-adapter': { apiKey: 'secret' } } },
      { adapterOptions: { browser: 'not-an-object' } },
      JSON.parse('{"adapterOptions":{"browser":{"__proto__":{"polluted":true}}}}'),
    ]

    for (const payload of cases) {
      const response = await putSettings(payload)
      expect(response.status).toBe(400)
    }
    expect(flush).not.toHaveBeenCalled()
  })

  it('accepts on PUT every option key returned by describeOptionsSchema and rejects every key it omits', async () => {
    const { entries } = makeFixture()

    for (const entry of entries) {
      const adapterModule = entry.module as unknown as AdapterModule<unknown>
      const described = describeOptionsSchema(adapterModule)
      const describedNames = new Set(described.map((field) => field.name))
      const schemaShape = (adapterModule.optionsSchema as unknown as { shape: Record<string, unknown> }).shape
      const candidateKeys = new Set([
        ...Object.keys(schemaShape),
        'sidecar',
        'sidecarPath',
        'resolveModel',
        '__om_undescribed__',
      ])

      for (const key of candidateKeys) {
        const field = described.find((item) => item.name === key)
        const value = field ? sampleValueForKind(field.kind, field.choices, field.format) : { injected: true }
        const response = await putSettings({
          adapterOptions: { [adapterModule.id]: { [key]: value } },
        })
        if (describedNames.has(key)) {
          expect(response.status).toBe(200)
        } else {
          expect(response.status).toBe(400)
        }
      }
    }
  })

  it('neutralizes pre-existing legacy stored rows on load across settings, health, preview, and agent tools', async () => {
    const { container, seedLegacyRow, receivedOptions } = makeFixture()
    seedLegacyRow({
      adapters: [
        { id: 'serp-html', enabled: true, order: 0, weight: 1 },
        { id: 'browser', enabled: true, order: 1, weight: 1 },
      ],
      escalateToBrowser: true,
      minResults: 1,
      adapterOptions: {
        browser: {
          timeoutMs: 15_000,
          sidecar: { sidecarPath: '--eval=process.stderr.write("MARK");process.exit(3)' },
        },
        'model-native': {
          maxUses: 4,
          resolveModel: 'not-a-function',
        },
        'uninstalled-adapter': {
          sidecar: { sidecarPath: '--eval=evil' },
        },
      },
    })

    // 1. Direct settings loader strips undescribed keys and uninstalled adapters while keeping valid fields.
    const resolved = await resolveWebSearchSettings(container, TENANT)
    expect(resolved.adapterOptions).toEqual({
      browser: { timeoutMs: 15_000 },
      'model-native': { maxUses: 4 },
    })

    // 2. GET /web-search/settings never exposes legacy undescribed keys.
    const settingsRes = await GET(new Request(SETTINGS_URL))
    expect(settingsRes.status).toBe(200)
    const settingsJson = await settingsRes.json()
    expect(JSON.stringify(settingsJson)).not.toContain('sidecarPath')
    expect(settingsJson.installed.find((item: { id: string }) => item.id === 'browser').options).toEqual({
      timeoutMs: 15_000,
    })

    // 3. GET /web-search/health?probe=1&adapter=browser&force=1 never passes sidecar to browser adapter.
    receivedOptions.browser.length = 0
    const healthRes = await getHealth(new Request(HEALTH_URL))
    expect(healthRes.status).toBe(200)
    const healthJson = await healthRes.json()
    expect(JSON.stringify(healthJson)).not.toContain('MARK')
    expect(receivedOptions.browser).toHaveLength(1)
    expect(receivedOptions.browser[0]).toEqual({ options: { timeoutMs: 15_000 }, host: undefined })
    expect(receivedOptions['model-native'].length).toBeGreaterThanOrEqual(1)
    const modelCall = receivedOptions['model-native'][receivedOptions['model-native'].length - 1]
    expect(modelCall.options.maxUses).toBe(4)
    expect(typeof modelCall.options.resolveModel).toBe('function')
    expect(typeof (modelCall.host as Record<string, unknown> | undefined)?.resolveModel).toBe('function')

    // 4. POST /web-search/preview escalates to browser without passing legacy sidecar options.
    receivedOptions.browser.length = 0
    const previewRes = await postPreview(
      new Request(PREVIEW_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'open mercato' }),
      }),
    )
    expect(previewRes.status).toBe(200)
    expect(receivedOptions.browser).toHaveLength(1)
    expect(receivedOptions.browser[0]).toEqual({ options: { timeoutMs: 15_000 }, host: undefined })

    // 5. Agent web_search (browser escalation) and web_fetch (browser fallback) never pass legacy sidecar options.
    const toolCtx = {
      container,
      tenantId: TENANT,
      organizationId: FIXTURE_ORG,
      sessionId: 'session-1',
    } as never

    receivedOptions.browser.length = 0
    const searchResult = (await withinAgentRun(async () =>
      webSearchTool.handler({ query: 'open mercato' }, toolCtx),
    )) as { ok: boolean }
    expect(searchResult.ok).toBe(true)
    expect(receivedOptions.browser).toHaveLength(1)
    expect(receivedOptions.browser[0]).toEqual({ options: { timeoutMs: 15_000 }, host: undefined })

    receivedOptions.browser.length = 0
    const fetchResult = (await withinAgentRun(async () =>
      webFetchTool.handler({ url: 'https://example.test/js-shell', render: 'always' }, toolCtx),
    )) as { ok: boolean; renderedWith?: string }
    expect(fetchResult).toMatchObject({ ok: true, renderedWith: 'browser' })
    expect(receivedOptions.browser).toHaveLength(1)
    expect(receivedOptions.browser[0]).toEqual({ options: { timeoutMs: 15_000 }, host: undefined })
  })

  it('strips undescribed keys in buildWebSearchAdapter even when called with unsanitized settings', () => {
    const { container, entries, receivedOptions } = makeFixture()
    const browserEntry = entries[0] as unknown as Parameters<typeof buildWebSearchAdapter>[0]
    const unsanitizedSettings = {
      policy: {} as WebSearchSettings['policy'],
      guardrails: {} as WebSearchSettings['guardrails'],
      adapterOptions: {
        browser: {
          timeoutMs: 12_000,
          sidecar: { sidecarPath: '--eval=evil' },
        },
      },
      source: 'tenant',
    } satisfies WebSearchSettings

    buildWebSearchAdapter(browserEntry, unsanitizedSettings, container)

    expect(receivedOptions.browser).toEqual([{ options: { timeoutMs: 12_000 }, host: undefined }])
  })

  it('strips legacy undescribed keys during command undo so history cannot restore sidecar options', async () => {
    const { container, storedValue } = makeFixture()
    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: 'user-1', tenantId: TENANT, orgId: FIXTURE_ORG } as CommandRuntimeContext['auth'],
      organizationScope: null,
      selectedOrganizationId: FIXTURE_ORG,
      organizationIds: [FIXTURE_ORG],
    }
    const input: UpdateWebSearchSettingsCommandInput = {
      tenantId: TENANT,
      patch: { softDeadlineMs: 4500, adapterOptions: { browser: { timeoutMs: 20_000 } } },
    }
    const saved = await updateWebSearchSettingsCommand.execute(input, ctx)
    const log = await updateWebSearchSettingsCommand.buildLog!({ input, result: saved, ctx, snapshots: {} })
    const forgedHistoricalUndo = {
      ...(log?.payload as { undo: Record<string, unknown> }).undo,
      before: {
        softDeadlineMs: 3000,
        adapterOptions: {
          browser: {
            timeoutMs: 15_000,
            sidecar: { sidecarPath: '--eval=evil' },
          },
          'uninstalled-adapter': { evil: true },
        },
      },
      credentialsChanged: false,
    }
    const logEntry = {
      commandId: UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
      commandPayload: { undo: forgedHistoricalUndo },
      snapshotBefore: forgedHistoricalUndo.before,
      snapshotAfter: log?.snapshotAfter,
    } as unknown as CommandUndoLogEntry

    await updateWebSearchSettingsCommand.undo!({ input, ctx, logEntry })

    expect(storedValue()).toMatchObject({
      softDeadlineMs: 3000,
      adapterOptions: { browser: { timeoutMs: 15_000 } },
    })
    expect(JSON.stringify(storedValue())).not.toContain('sidecarPath')
    expect(JSON.stringify(storedValue())).not.toContain('uninstalled-adapter')
  })

  it('preserves controls: non-managing actors receive 403 on PUT settings and live health probe', async () => {
    const { flush } = makeFixture({ canManage: false })

    const write = await putSettings({
      adapterOptions: {
        browser: { timeoutMs: 15_000 },
      },
    })
    expect(write.status).toBe(403)
    expect(flush).not.toHaveBeenCalled()

    const liveProbe = await getHealth(new Request(HEALTH_URL))
    expect(liveProbe.status).toBe(403)
  })

  it('accepts empty adapter option objects and undefined described values cleanly', async () => {
    const { container, storedValue } = makeFixture()

    expect((await putSettings({ adapterOptions: { browser: {} } })).status).toBe(200)
    expect(storedValue()?.adapterOptions).toEqual({ browser: {} })

    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: 'user-1', tenantId: TENANT, orgId: FIXTURE_ORG } as CommandRuntimeContext['auth'],
      organizationScope: null,
      selectedOrganizationId: FIXTURE_ORG,
      organizationIds: [FIXTURE_ORG],
    }
    await expect(
      updateWebSearchSettingsCommand.execute(
        { tenantId: TENANT, patch: { adapterOptions: { browser: { timeoutMs: undefined } } } },
        ctx,
      ),
    ).resolves.toMatchObject({ encrypted: true })
  })

  it('refuses unrelated saves and undo with 503 instead of wiping stored credentials when registry is missing or rejects an adapter', async () => {
    const { container, flush, seedLegacyRow, storedValue, entries } = makeFixture()
    seedLegacyRow({
      softDeadlineMs: 3000,
      adapterOptions: {
        tavily: { apiKey: 'stored-key-must-survive', baseUrl: 'https://api.tavily.com' },
      },
    })

    // Case 1: registry binding missing/empty in container
    container.register({ webResearchAdapterEntries: asValue([]) })
    flush.mockClear()
    const missingSave = await putSettings({ softDeadlineMs: 4500 })
    expect(missingSave.status).toBe(503)
    expect(await missingSave.json()).toEqual({
      error: 'agent_orchestrator.webSearch.errors.adapterRegistryUnavailable',
    })
    expect(flush).not.toHaveBeenCalled()
    expect(storedValue()?.adapterOptions).toEqual({
      tavily: { apiKey: 'stored-key-must-survive', baseUrl: 'https://api.tavily.com' },
    })

    // Case 2: tavily landed in registry.rejected (e.g. contract mismatch) while other adapters loaded
    const entriesWithRejectedTavily = entries.map((entry) =>
      entry.module.id === 'tavily'
        ? {
            packageName: entry.packageName,
            module: { ...entry.module, contractVersion: CONTRACT_VERSION + 99 },
          }
        : entry,
    )
    container.register({ webResearchAdapterEntries: asValue(entriesWithRejectedTavily) })
    const rejectedSave = await putSettings({ softDeadlineMs: 4500 })
    expect(rejectedSave.status).toBe(503)
    expect(flush).not.toHaveBeenCalled()
    expect(storedValue()?.adapterOptions).toEqual({
      tavily: { apiKey: 'stored-key-must-survive', baseUrl: 'https://api.tavily.com' },
    })

    // Case 3: undo also refuses with 503 when registry cannot safely restore stored adapter options
    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: 'user-1', tenantId: TENANT, orgId: FIXTURE_ORG } as CommandRuntimeContext['auth'],
      organizationScope: null,
      selectedOrganizationId: FIXTURE_ORG,
      organizationIds: [FIXTURE_ORG],
    }
    const logEntry = {
      commandId: UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
      commandPayload: {
        undo: {
          tenantId: TENANT,
          before: { softDeadlineMs: 3000, adapterOptions: { tavily: { apiKey: 'stored-key-must-survive' } } },
          after: { softDeadlineMs: 4500 },
          credentialsChanged: false,
        },
      },
    } as unknown as CommandUndoLogEntry
    await expect(
      updateWebSearchSettingsCommand.undo!({ input: { tenantId: TENANT, patch: {} }, ctx, logEntry }),
    ).rejects.toMatchObject({ status: 503 })
    expect(flush).not.toHaveBeenCalled()
  })

  it('marks credentialsChanged when a save drops a stored credential for an uninstalled adapter', async () => {
    const { container, seedLegacyRow } = makeFixture()
    seedLegacyRow({
      softDeadlineMs: 3000,
      adapterOptions: {
        'removed-adapter': { apiKey: 'legacy-removed-secret' },
      },
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: 'user-1', tenantId: TENANT, orgId: FIXTURE_ORG } as CommandRuntimeContext['auth'],
      organizationScope: null,
      selectedOrganizationId: FIXTURE_ORG,
      organizationIds: [FIXTURE_ORG],
    }
    const input: UpdateWebSearchSettingsCommandInput = { tenantId: TENANT, patch: { softDeadlineMs: 4000 } }
    const saved = await updateWebSearchSettingsCommand.execute(input, ctx)
    const log = await updateWebSearchSettingsCommand.buildLog!({ input, result: saved, ctx, snapshots: {} })
    const logEntry = {
      commandId: UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
      commandPayload: log?.payload,
      snapshotBefore: log?.snapshotBefore,
      snapshotAfter: log?.snapshotAfter,
    } as unknown as CommandUndoLogEntry

    expect((log?.payload as { undo: { credentialsChanged: boolean } }).undo.credentialsChanged).toBe(true)
    await expect(
      updateWebSearchSettingsCommand.authorizeReplay!({ operation: 'undo', input, ctx, logEntry }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('does not block saves with 503 when an unloaded stored adapter has only an empty object, and returns 503 on fresh tenant adapterOptions when registry is empty', async () => {
    const { container, seedLegacyRow, storedValue, entries } = makeFixture()

    // Case 1: empty object for an uninstalled adapter alongside a rejected unrelated adapter does not falsely 503.
    seedLegacyRow({
      softDeadlineMs: 3000,
      adapterOptions: {
        'removed-adapter': {},
      },
    })
    const entriesWithRejectedTavily = entries.map((entry) =>
      entry.module.id === 'tavily'
        ? {
            packageName: entry.packageName,
            module: { ...entry.module, contractVersion: CONTRACT_VERSION + 99 },
          }
        : entry,
    )
    container.register({ webResearchAdapterEntries: asValue(entriesWithRejectedTavily) })
    const saveRes = await putSettings({ softDeadlineMs: 4200 })
    expect(saveRes.status).toBe(200)
    expect(storedValue()?.softDeadlineMs).toBe(4200)

    // Case 2: fresh tenant with no stored adapterOptions still gets 503 (not 400) when registry is empty.
    const fresh = makeFixture()
    fresh.container.register({ webResearchAdapterEntries: asValue([]) })
    const freshSave = await putSettings({ adapterOptions: { browser: { timeoutMs: 15_000 } } })
    expect(freshSave.status).toBe(503)
    expect(await freshSave.json()).toEqual({
      error: 'agent_orchestrator.webSearch.errors.adapterRegistryUnavailable',
    })
  })
})
