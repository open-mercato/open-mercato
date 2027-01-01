/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { AgentDefinition } from '../data/entities'
import { createAgentDefinitionsPrivacyHandler } from '../lib/privacy'
import {
  agentRegistryItemCacheKey,
  agentRegistryListCacheKey,
  createAgentRegistryService,
} from '../lib/sdk/agentRegistry'
import { AgentDefinitionStaleError } from '../lib/runtime/errors'
import { AgentWorkflowBridgeService } from '../lib/runtime/invokeAgentForWorkflow'
import type { CompileToolLike } from '../lib/sdk/compileAgentDefinition'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock
const findOneWithDecryptionMock = findMod.findOneWithDecryption as jest.Mock

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

const READ_TOOL: CompileToolLike = {
  name: 'customers.list_people',
  isMutation: false,
  requiredFeatures: ['customers.people.view'],
}

function makeDbRow(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  const row = new AgentDefinition()
  row.id = overrides.id ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
  row.tenantId = overrides.tenantId ?? TENANT_ID
  row.organizationId = overrides.organizationId ?? ORG_A
  row.slug = overrides.slug ?? 'pricing_check'
  row.agentId = overrides.agentId ?? `custom.${row.slug}`
  row.version = overrides.version ?? 1
  row.lifecycle = overrides.lifecycle ?? 'published'
  row.definitionHash = overrides.definitionHash ?? 'sha256:0000000000000000000000000000000000000000000000000000000000000001'
  row.label = overrides.label ?? 'Org A Pricing'
  row.description = overrides.description ?? 'Checks pricing'
  row.agentType = overrides.agentType ?? 'researcher'
  row.resultKind = overrides.resultKind ?? 'research'
  row.instructions = overrides.instructions ?? 'TOP SECRET PROMPT FOR ORG A'
  row.tools = overrides.tools ?? ['customers.list_people']
  row.skills = overrides.skills ?? []
  row.allowedActions = overrides.allowedActions ?? null
  row.facts = overrides.facts ?? null
  row.outcomeSchema = overrides.outcomeSchema ?? {
    type: 'object',
    properties: { margin: { type: 'number' } },
    required: ['margin'],
  }
  row.defaultProvider = overrides.defaultProvider ?? null
  row.defaultModel = overrides.defaultModel ?? null
  row.modelSettings = overrides.modelSettings ?? null
  row.maxSteps = overrides.maxSteps ?? 5
  row.sampleInput = overrides.sampleInput ?? { customerEmail: 'secret@example.com' }
  row.requiredFeatures = overrides.requiredFeatures ?? ['agent_orchestrator.agents.run']
  row.acceptedMediaTypes = overrides.acceptedMediaTypes ?? null
  row.attachmentLimits = overrides.attachmentLimits ?? null
  row.createdByUserId = overrides.createdByUserId ?? USER_ID
  row.publishedByUserId = overrides.publishedByUserId ?? USER_ID
  row.createdAt = new Date('2026-12-24T10:00:00.000Z')
  row.updatedAt = new Date('2026-12-24T10:05:00.000Z')
  row.deletedAt = null
  return row
}

function makeMemoryCache() {
  const store = new Map<string, unknown>()
  const tagsMap = new Map<string, Set<string>>()
  const setCalls: Array<{ key: string; value: unknown; options: unknown }> = []
  const cache: CacheStrategy = {
    async get(key: string) {
      return (store.get(key) as never) ?? null
    },
    async set(key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) {
      store.set(key, value)
      setCalls.push({ key, value, options })
      for (const tag of options?.tags ?? []) {
        if (!tagsMap.has(tag)) tagsMap.set(tag, new Set())
        tagsMap.get(tag)!.add(key)
      }
    },
    async delete(key: string) {
      store.delete(key)
    },
    async deleteByTags(tags: string[]) {
      let count = 0
      for (const tag of tags) {
        for (const key of tagsMap.get(tag) ?? []) {
          if (store.delete(key)) count += 1
        }
        tagsMap.delete(tag)
      }
      return count
    },
    async clear() {
      store.clear()
      tagsMap.clear()
    },
  }
  return { cache, store, setCalls }
}

describe('agentRegistry DB integration, cache security, and stale degradation', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
  })

  it('never writes decrypted instructions or sampleInput to cache and uses non-sensitive projections for list/get', async () => {
    const rowA = makeDbRow()
    const { cache, setCalls } = makeMemoryCache()
    const em = {
      find: jest.fn(async () => [rowA]),
      findOne: jest.fn(async () => rowA),
    } as unknown as EntityManager

    const registry = createAgentRegistryService({
      getEm: () => em,
      getCache: () => cache,
      compileDeps: {
        getTool: (id) => (id === READ_TOOL.name ? READ_TOOL : undefined),
        getSkill: () => undefined,
      },
    })

    const scopeA = { tenantId: TENANT_ID, organizationId: ORG_A }
    const listed = await registry.list(scopeA)
    const uiEntry = listed.find((e) => e.id === 'custom.pricing_check')
    expect(uiEntry).toBeDefined()
    expect(uiEntry?.instructions).toBe('')
    expect(uiEntry?.sampleInput).toBeUndefined()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()

    // Verify em.find used explicit non-sensitive field projection excluding instructions & sampleInput.
    const findOpts = (em.find as jest.Mock).mock.calls[0]?.[2] as { fields?: string[] }
    expect(findOpts.fields).toBeDefined()
    expect(findOpts.fields).not.toContain('instructions')
    expect(findOpts.fields).not.toContain('sampleInput')

    // Verify cached payload contains ZERO plaintext instructions or sampleInput.
    expect(setCalls).toHaveLength(1)
    expect(setCalls[0].key).toBe(agentRegistryListCacheKey(scopeA))
    const serializedCache = JSON.stringify(setCalls[0].value)
    expect(serializedCache).not.toContain('TOP SECRET PROMPT')
    expect(serializedCache).not.toContain('secret@example.com')
    expect(serializedCache).not.toContain('"instructions"')
    expect(serializedCache).not.toContain('"sampleInput"')

    // Non-sensitive item get caches metadata only, then hits cache on second call.
    const item1 = await registry.get('custom.pricing_check', scopeA)
    expect(item1?.label).toBe('Org A Pricing')
    expect(item1?.instructions).toBe('')
    expect(em.findOne).toHaveBeenCalledTimes(1)
    const item2 = await registry.get('custom.pricing_check', scopeA)
    expect(item2?.label).toBe('Org A Pricing')
    expect(em.findOne).toHaveBeenCalledTimes(1)
    expect(setCalls[1].key).toBe(agentRegistryItemCacheKey(scopeA, 'custom.pricing_check'))
    expect(JSON.stringify(setCalls[1].value)).not.toContain('TOP SECRET PROMPT')

    // Execution read (`includeSensitive: true`) bypasses cache and uses findOneWithDecryption.
    findOneWithDecryptionMock.mockResolvedValueOnce(rowA)
    const execEntry = await registry.get('custom.pricing_check', scopeA, { includeSensitive: true })
    expect(findOneWithDecryptionMock).toHaveBeenCalledTimes(1)
    expect(execEntry?.instructions).toBe('TOP SECRET PROMPT FOR ORG A')
    expect(execEntry?.sampleInput).toEqual({ customerEmail: 'secret@example.com' })
    expect(setCalls).toHaveLength(2) // did NOT populate cache

    // Draft read (`getDraft`) bypasses cache and queries lifecycle: 'draft'.
    const draftRow = makeDbRow({ version: 2, lifecycle: 'draft', instructions: 'DRAFT PROMPT' })
    findOneWithDecryptionMock.mockResolvedValueOnce(draftRow)
    const draftEntry = await registry.getDraft('custom.pricing_check', scopeA)
    expect(draftEntry?.instructions).toBe('DRAFT PROMPT')
    expect(draftEntry?.version).toBe(2)
    expect(findOneWithDecryptionMock).toHaveBeenLastCalledWith(
      em,
      AgentDefinition,
      expect.objectContaining({ lifecycle: 'draft', agentId: 'custom.pricing_check', organizationId: ORG_A }),
      undefined,
      scopeA,
    )
    expect(setCalls).toHaveLength(2) // drafts are never cached
  })

  it('isolates stale UI agents per entry in list(), non-execution get(), author get(), and Workflow bridge while throwing 503 on execution', async () => {
    const healthy = makeDbRow({ slug: 'healthy_one', label: 'Healthy Agent' })
    const stale = makeDbRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      slug: 'stale_one',
      label: 'Stale Agent',
      tools: ['removed.tool'],
      instructions: 'AUTHORED INSTRUCTIONS FOR STALE AGENT',
      sampleInput: { id: 'sample-1' },
    })

    const em = {
      find: jest.fn(async () => [healthy, stale]),
      findOne: jest.fn(async (_entity: unknown, where: { agentId?: string }) =>
        where.agentId === 'custom.stale_one' ? stale : healthy,
      ),
    } as unknown as EntityManager

    const registry = createAgentRegistryService({
      getEm: () => em,
      compileDeps: {
        getTool: (id) => (id === READ_TOOL.name ? READ_TOOL : undefined),
        getSkill: () => undefined,
      },
    })

    const scope = { tenantId: TENANT_ID, organizationId: ORG_A }

    // 1. list() isolates per-entry error and returns degraded stale entry alongside healthy entry.
    const listed = await registry.list(scope)
    const healthyEntry = listed.find((e) => e.id === 'custom.healthy_one')
    const staleEntry = listed.find((e) => e.id === 'custom.stale_one')
    expect(healthyEntry?.stale).toBeUndefined()
    expect(staleEntry?.stale).toBe(true)
    expect(staleEntry?.staleReason).toContain('removed.tool')
    expect(staleEntry?.label).toBe('Stale Agent')

    // 2. Non-execution get() (default allowStale: true) returns degraded entry with label (for Work Inbox, OTel, eval).
    const readStale = await registry.get('custom.stale_one', scope)
    expect(readStale?.stale).toBe(true)
    expect(readStale?.label).toBe('Stale Agent')
    expect(readStale?.instructions).toBe('')

    // 3. Author detail get({ includeSensitive: true, allowStale: true }) preserves decrypted authored fields + stale flag.
    findOneWithDecryptionMock.mockResolvedValueOnce(stale)
    const authorStale = await registry.get('custom.stale_one', scope, { includeSensitive: true, allowStale: true })
    expect(authorStale?.stale).toBe(true)
    expect(authorStale?.instructions).toBe('AUTHORED INSTRUCTIONS FOR STALE AGENT')
    expect(authorStale?.sampleInput).toEqual({ id: 'sample-1' })

    // 4. Execution get({ includeSensitive: true }) (default allowStale: false) throws 503 AgentDefinitionStaleError.
    findOneWithDecryptionMock.mockResolvedValueOnce(stale)
    await expect(
      registry.get('custom.stale_one', scope, { includeSensitive: true }),
    ).rejects.toBeInstanceOf(AgentDefinitionStaleError)

    // 5. getDraft() always throws AgentDefinitionStaleError.
    findOneWithDecryptionMock.mockResolvedValueOnce(stale)
    await expect(registry.getDraft('custom.stale_one', scope)).rejects.toBeInstanceOf(AgentDefinitionStaleError)

    // 6. Workflow bridge listAgentOutcomeContracts skips stale entries while keeping healthy UI entries.
    const bridge = new AgentWorkflowBridgeService({
      container: {
        resolve: (name: string) => (name === 'agentRegistry' ? registry : undefined),
      } as never,
      agentRuntime: {} as never,
      dispositionService: {} as never,
    })
    const contracts = await bridge.listAgentOutcomeContracts(scope)
    expect(contracts.some((c) => c.agentId === 'custom.healthy_one')).toBe(true)
    expect(contracts.some((c) => c.agentId === 'custom.stale_one')).toBe(false)
  })

  it('hydrates attachment settings from the database, the cache and execution reads', async () => {
    const row = makeDbRow({ acceptedMediaTypes: ['pdf'], attachmentLimits: { maxCount: 2 } })
    const { cache } = makeMemoryCache()
    const em = { find: jest.fn(async () => [row]), findOne: jest.fn(async () => row) } as unknown as EntityManager
    const registry = createAgentRegistryService({
      getEm: () => em,
      getCache: () => cache,
      compileDeps: {
        getTool: (id) => (id === READ_TOOL.name ? READ_TOOL : undefined),
        getSkill: () => undefined,
      },
    })
    const scope = { tenantId: TENANT_ID, organizationId: ORG_A }
    const expected = { acceptedMediaTypes: ['pdf'], attachmentLimits: { maxCount: 2 } }

    expect((await registry.list(scope)).find((entry) => entry.id === row.agentId)).toMatchObject(expected)
    expect((em.find as jest.Mock).mock.calls[0]?.[2].fields).toEqual(
      expect.arrayContaining(['acceptedMediaTypes', 'attachmentLimits']),
    )
    expect(await registry.get(row.agentId, scope)).toMatchObject(expected)
    expect(await registry.get(row.agentId, scope)).toMatchObject(expected)
    expect(em.findOne).toHaveBeenCalledTimes(1)
    findOneWithDecryptionMock.mockResolvedValueOnce(row)
    expect(await registry.get(row.agentId, scope, { includeSensitive: true })).toMatchObject(expected)
  })

  it('isolates identical slugs across organizations in DB queries and cache keys', async () => {
    const rowOrgA = makeDbRow({ organizationId: ORG_A, slug: 'pricing', label: 'Org A Pricing' })
    const rowOrgB = makeDbRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      organizationId: ORG_B,
      slug: 'pricing',
      label: 'Org B Pricing',
    })
    const { cache } = makeMemoryCache()
    const em = {
      find: jest.fn(async (_entity: unknown, where: { organizationId: string }) =>
        where.organizationId === ORG_A ? [rowOrgA] : [rowOrgB],
      ),
      findOne: jest.fn(async (_entity: unknown, where: { organizationId: string }) =>
        where.organizationId === ORG_A ? rowOrgA : rowOrgB,
      ),
    } as unknown as EntityManager

    const registry = createAgentRegistryService({
      getEm: () => em,
      getCache: () => cache,
      compileDeps: {
        getTool: (id) => (id === READ_TOOL.name ? READ_TOOL : undefined),
        getSkill: () => undefined,
      },
    })

    const a = await registry.get('custom.pricing', { tenantId: TENANT_ID, organizationId: ORG_A })
    const b = await registry.get('custom.pricing', { tenantId: TENANT_ID, organizationId: ORG_B })
    expect(a?.label).toBe('Org A Pricing')
    expect(b?.label).toBe('Org B Pricing')

    // Invalidating Org A does not evict Org B.
    await registry.invalidate({ tenantId: TENANT_ID, organizationId: ORG_A }, 'custom.pricing')
    await registry.get('custom.pricing', { tenantId: TENANT_ID, organizationId: ORG_B })
    expect(em.findOne).toHaveBeenCalledTimes(2) // Org B stayed cached
  })

  it('anonymizes user attribution via agentDefinitionsPrivacyHandler without deleting org definitions', async () => {
    const row = makeDbRow({ createdByUserId: USER_ID, publishedByUserId: USER_ID })
    findWithDecryptionMock.mockResolvedValue([row])
    const nativeUpdate = jest.fn(async () => 1)
    const tx = { nativeUpdate } as unknown as EntityManager
    const em = {
      fork: () => ({
        transactional: async <T>(fn: (em: EntityManager) => Promise<T>) => fn(tx),
      }),
    } as unknown as EntityManager

    const handler = createAgentDefinitionsPrivacyHandler(em)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_A },
      subject: { kind: 'auth:user' as const, id: USER_ID },
    }

    const count = await handler.countSubject(request)
    expect(count).toEqual({ sections: [{ key: 'agent_definitions', records: 1 }], files: 0 })

    const exported = await handler.exportSubject(request)
    expect(exported.sections[0]?.key).toBe('agent_definitions')
    expect(exported.sections[0]?.records[0]).toMatchObject({ agentId: 'custom.pricing_check', createdByUserId: USER_ID })

    // Dry run does not mutate.
    const dryRes = await handler.eraseSubject(request, { dryRun: true, mode: 'anonymize' })
    expect(dryRes.anonymized).toBe(1)
    expect(dryRes.deleted).toBe(0)
    expect(nativeUpdate).not.toHaveBeenCalled()

    // Real erase nulls both attribution columns and deletes nothing.
    const realRes = await handler.eraseSubject(request, { dryRun: false, mode: 'anonymize' })
    expect(realRes.anonymized).toBe(1)
    expect(realRes.deleted).toBe(0)
    expect(nativeUpdate).toHaveBeenCalledTimes(2)
    expect(nativeUpdate).toHaveBeenCalledWith(
      AgentDefinition,
      expect.objectContaining({ createdByUserId: USER_ID }),
      { createdByUserId: null },
    )
    expect(nativeUpdate).toHaveBeenCalledWith(
      AgentDefinition,
      expect.objectContaining({ publishedByUserId: USER_ID }),
      { publishedByUserId: null },
    )
  })
})
