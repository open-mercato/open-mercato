import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { AiMcpToolPolicy } from '../../data/entities'
import { resolveMcpExposureConfig } from '../mcp-exposure'
import { runPendingActionRechecks, type PendingActionAuthContext } from '../pending-action-recheck'
import { AI_RAW_TOOL_AGENT_ID } from '../pending-action-types'
import { resolveAiAgentTools } from '../agent-tools'
import { toolRegistry } from '../tool-registry'
import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiPendingAction } from '../../data/entities'
import type { AiToolDefinition } from '../types'

const findOneWithDecryptionMock = jest.fn()
const loadAgentRegistryMock = jest.fn(async () => undefined)
const registeredAgents = new Map<string, AiAgentDefinition>()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: EntityManager, entity: unknown, where: unknown, options?: unknown) => {
    if (entity === AiMcpToolPolicy && em && typeof em.find === 'function') {
      return em.find(entity as never, where as never, options as never)
    }
    return []
  }),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('../agent-registry', () => ({
  loadAgentRegistry: () => loadAgentRegistryMock(),
  getAgent: (id: string) => registeredAgents.get(id),
}))

jest.mock('../tool-loader', () => ({
  ensureModuleToolsLoaded: jest.fn(async () => undefined),
}))

jest.mock('../agent-policy', () => {
  const actual = jest.requireActual<typeof import('../agent-policy')>('../agent-policy')
  return actual
})

function makePolicyRow(overrides: Partial<AiMcpToolPolicy>): AiMcpToolPolicy {
  return Object.assign(new AiMcpToolPolicy(), {
    id: 'row-1',
    tenantId: 'tenant-1',
    organizationId: null,
    toolName: 'catalog.update_product',
    mutationMode: 'deny',
    updatedByUserId: 'admin-1',
    createdAt: new Date('2026-12-23T10:00:00.000Z'),
    updatedAt: new Date('2026-12-23T10:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  })
}

function makeLivePolicyEm(rowsRef: { current: AiMcpToolPolicy[] }) {
  const forkCalls: Array<Record<string, unknown> | undefined> = []
  const em: Record<string, unknown> = {
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      return rowsRef.current.filter((row) => {
        if (where.deletedAt === null && row.deletedAt !== null) return false
        if (where.tenantId && row.tenantId !== where.tenantId) return false
        if (where.toolName && row.toolName !== where.toolName) return false
        if (Array.isArray(where.$or)) {
          const matchesOr = where.$or.some((branch: Record<string, unknown>) => {
            if ('organizationId' in branch) {
              return (row.organizationId ?? null) === (branch.organizationId ?? null)
            }
            return true
          })
          if (!matchesOr) return false
        } else if ('organizationId' in where) {
          if ((row.organizationId ?? null) !== (where.organizationId ?? null)) return false
        }
        return true
      })
    }),
    fork: jest.fn((opts?: Record<string, unknown>) => {
      forkCalls.push(opts)
      return em
    }),
  }
  return { em: em as unknown as EntityManager, forkCalls }
}

function makeMutationTool(name: string, overrides: Partial<AiToolDefinition> = {}): AiToolDefinition {
  return {
    name,
    description: `${name} description`,
    inputSchema: z.object({ id: z.string() }),
    requiredFeatures: ['catalog.manage'],
    handler: async () => ({ ok: true }),
    isMutation: true,
    loadBeforeRecord: async () => ({
      recordId: 'p-1',
      entityType: 'catalog.product',
      recordVersion: 'v-1',
      before: { title: 'Old' },
    }),
    ...overrides,
  } as AiToolDefinition
}

function makePendingAction(overrides: Partial<AiPendingAction> = {}): AiPendingAction {
  return {
    id: 'pa-1',
    tenantId: 'tenant-1',
    organizationId: 'org-a',
    agentId: AI_RAW_TOOL_AGENT_ID,
    channel: 'mcp',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: null,
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    recordVersion: 'v-1',
    attachmentIds: [],
    normalizedInput: { id: 'p-1' },
    queueMode: 'inline',
    executionResult: null,
    targetEntityType: 'catalog.product',
    targetRecordId: 'p-1',
    conversationId: null,
    idempotencyKey: 'idem-1',
    createdByUserId: 'requester-1',
    apiKeyId: null,
    createdAt: new Date('2026-12-23T10:00:00.000Z'),
    expiresAt: new Date('2026-12-23T12:00:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
    ...overrides,
  } as unknown as AiPendingAction
}

describe('MCP per-tool policy runtime enforcement', () => {
  const savedMode = process.env.OM_MCP_MUTATION_MODE
  const savedMax = process.env.OM_MCP_MAX_MUTATION_MODE

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_MCP_MUTATION_MODE
    delete process.env.OM_MCP_MAX_MUTATION_MODE
    registeredAgents.clear()
    toolRegistry.clear()
    findOneWithDecryptionMock.mockResolvedValue(null)
  })

  afterEach(() => {
    if (savedMode === undefined) delete process.env.OM_MCP_MUTATION_MODE
    else process.env.OM_MCP_MUTATION_MODE = savedMode
    if (savedMax === undefined) delete process.env.OM_MCP_MAX_MUTATION_MODE
    else process.env.OM_MCP_MAX_MUTATION_MODE = savedMax
  })

  describe('pending-action-recheck live DB revocation', () => {
    it('blocks confirming a raw MCP pending action when org-scoped DB policy switches to deny, even if approver is in All organizations', async () => {
      const rowsRef = {
        current: [
          makePolicyRow({
            tenantId: 'tenant-1',
            organizationId: 'org-a',
            toolName: 'catalog.update_product',
            mutationMode: 'deny',
          }),
        ],
      }
      const { em, forkCalls } = makeLivePolicyEm(rowsRef)
      const loadAcl = jest.fn(async () => ({ features: ['catalog.manage'], isSuperAdmin: false }))
      const container = {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return { loadAcl }
          return undefined
        },
      } as unknown as AwilixContainer

      const ctx: PendingActionAuthContext = {
        tenantId: 'tenant-1',
        // Approver is operating in "All organizations" (null), while action belongs to org-a
        organizationId: null,
        userId: 'approver-1',
        userFeatures: ['ai_assistant.view', 'ai_assistant.pending_actions.approve', 'catalog.manage'],
        isSuperAdmin: true,
        container,
        em,
      }

      const result = await runPendingActionRechecks({
        action: makePendingAction({ organizationId: 'org-a' }),
        agent: null,
        tool: makeMutationTool('catalog.update_product'),
        ctx,
        now: new Date('2026-12-23T10:30:00.000Z'),
        exposureConfig: resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' }, {}),
      })

      expect(result).toMatchObject({ ok: false, status: 403, code: 'tool_not_exposed' })
      expect(forkCalls).toEqual([{ clear: true }])
    })

    it('blocks confirming a non-raw mcp-channel pending action when inner tool is switched to deny in action org', async () => {
      const rowsRef = {
        current: [
          makePolicyRow({
            tenantId: 'tenant-1',
            organizationId: 'org-a',
            toolName: 'catalog.update_product',
            mutationMode: 'deny',
          }),
        ],
      }
      const { em } = makeLivePolicyEm(rowsRef)
      const loadAcl = jest.fn(async () => ({ features: ['catalog.manage'], isSuperAdmin: false }))
      const container = {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return { loadAcl }
          return undefined
        },
      } as unknown as AwilixContainer

      const agent: AiAgentDefinition = {
        id: 'catalog.assistant',
        moduleId: 'catalog',
        label: 'Catalog Assistant',
        description: 'Helps with catalog',
        systemPrompt: '...',
        allowedTools: ['catalog.update_product'],
        readOnly: false,
        mutationPolicy: 'confirm-required',
      }

      const ctx: PendingActionAuthContext = {
        tenantId: 'tenant-1',
        organizationId: null,
        userId: 'approver-1',
        userFeatures: ['ai_assistant.view', 'catalog.manage'],
        isSuperAdmin: false,
        container,
        em,
      }

      const result = await runPendingActionRechecks({
        action: makePendingAction({
          agentId: 'catalog.assistant',
          channel: 'mcp',
          organizationId: 'org-a',
        }),
        agent,
        tool: makeMutationTool('catalog.update_product'),
        ctx,
        now: new Date('2026-12-23T10:30:00.000Z'),
        exposureConfig: resolveMcpExposureConfig({ OM_MCP_MUTATION_MODE: 'approval' }, {}),
      })

      expect(result).toMatchObject({ ok: false, status: 403, code: 'tool_not_exposed' })
    })

    it('allows confirming a chat-channel pending action even when MCP per-tool policy is deny', async () => {
      const rowsRef = {
        current: [
          makePolicyRow({
            tenantId: 'tenant-1',
            organizationId: 'org-a',
            toolName: 'catalog.update_product',
            mutationMode: 'deny',
          }),
        ],
      }
      const { em } = makeLivePolicyEm(rowsRef)
      const container = {
        resolve: (name: string) => (name === 'em' ? em : undefined),
      } as unknown as AwilixContainer

      const agent: AiAgentDefinition = {
        id: 'catalog.assistant',
        moduleId: 'catalog',
        label: 'Catalog Assistant',
        description: 'Helps with catalog',
        systemPrompt: '...',
        allowedTools: ['catalog.update_product'],
        readOnly: false,
        mutationPolicy: 'confirm-required',
      }

      const ctx: PendingActionAuthContext = {
        tenantId: 'tenant-1',
        organizationId: 'org-a',
        userId: 'requester-1',
        userFeatures: ['ai_assistant.view', 'catalog.manage'],
        isSuperAdmin: false,
        container,
        em,
      }

      const result = await runPendingActionRechecks({
        action: makePendingAction({
          agentId: 'catalog.assistant',
          channel: 'agent',
          organizationId: 'org-a',
        }),
        agent,
        tool: makeMutationTool('catalog.update_product'),
        ctx,
        now: new Date('2026-12-23T10:30:00.000Z'),
      })

      expect(result).toEqual({ ok: true })
    })
  })

  describe('agent-tools inner mutation stripping on mcp / tools-api channels', () => {
    it('strips inner mutation tools overridden to deny while preserving non-denied and read-only tools', async () => {
      const readTool = makeMutationTool('catalog.list_products', { isMutation: false, requiredFeatures: ['catalog.view'] })
      const allowedMut = makeMutationTool('catalog.update_product', { isMutation: true })
      const deniedMut = makeMutationTool('catalog.delete_product', { isMutation: true, isDestructive: true })

      toolRegistry.registerTool(readTool)
      toolRegistry.registerTool(allowedMut)
      toolRegistry.registerTool(deniedMut)

      registeredAgents.set('catalog.assistant', {
        id: 'catalog.assistant',
        moduleId: 'catalog',
        label: 'Catalog Assistant',
        description: 'Helps with catalog',
        systemPrompt: '...',
        allowedTools: ['catalog.list_products', 'catalog.update_product', 'catalog.delete_product'],
        readOnly: false,
        mutationPolicy: 'confirm-required',
      })

      const rowsRef = {
        current: [
          makePolicyRow({
            tenantId: 'tenant-1',
            organizationId: 'org-a',
            toolName: 'catalog.delete_product',
            mutationMode: 'deny',
          }),
          makePolicyRow({
            tenantId: 'tenant-1',
            organizationId: 'org-a',
            toolName: 'catalog.update_product',
            mutationMode: 'direct',
          }),
        ],
      }
      const { em } = makeLivePolicyEm(rowsRef)
      const container = {
        resolve: (name: string) => (name === 'em' ? em : undefined),
      } as unknown as AwilixContainer

      const resolved = await resolveAiAgentTools({
        agentId: 'catalog.assistant',
        authContext: {
          tenantId: 'tenant-1',
          organizationId: 'org-a',
          userId: 'user-1',
          features: ['catalog.view', 'catalog.manage'],
          isSuperAdmin: false,
        },
        container,
        channel: 'mcp',
        mutationMode: 'approval',
      })

      expect(Object.keys(resolved.tools).sort()).toEqual([
        'catalog__list_products',
        'catalog__update_product',
      ])
    })

    it('preserves read-only downgrade when clamped deployment mutationMode is deny (agentRef regression)', async () => {
      const readTool = makeMutationTool('catalog.list_products', { isMutation: false, requiredFeatures: ['catalog.view'] })
      const allowedMut = makeMutationTool('catalog.update_product', { isMutation: true })
      toolRegistry.registerTool(readTool)
      toolRegistry.registerTool(allowedMut)

      registeredAgents.set('catalog.assistant', {
        id: 'catalog.assistant',
        moduleId: 'catalog',
        label: 'Catalog Assistant',
        description: 'Helps with catalog',
        systemPrompt: '...',
        allowedTools: ['catalog.list_products', 'catalog.update_product'],
        readOnly: false,
        mutationPolicy: 'confirm-required',
      })

      const { em } = makeLivePolicyEm({ current: [] })
      const container = {
        resolve: (name: string) => (name === 'em' ? em : undefined),
      } as unknown as AwilixContainer

      const resolved = await resolveAiAgentTools({
        agentId: 'catalog.assistant',
        authContext: {
          tenantId: 'tenant-1',
          organizationId: 'org-a',
          userId: 'user-1',
          features: ['catalog.view', 'catalog.manage'],
          isSuperAdmin: false,
        },
        container,
        channel: 'mcp',
        mutationMode: 'deny',
      })

      expect(Object.keys(resolved.tools)).toEqual(['catalog__list_products'])
    })
  })
})
