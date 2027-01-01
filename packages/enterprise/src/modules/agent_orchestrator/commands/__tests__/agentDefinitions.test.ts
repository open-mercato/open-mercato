/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockEmitEvent = jest.fn(async () => undefined)
const mockAfterCommitCallbacks: Array<() => Promise<void> | void> = []
const mockDeferAfterTransactionCommit = jest.fn(
  async (_em: unknown, cb: () => Promise<void> | void) => {
    mockAfterCommitCallbacks.push(cb)
  },
)

jest.mock('../../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => mockEmitEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/db/afterCommit', () => ({
  deferAfterTransactionCommit: (...args: unknown[]) =>
    mockDeferAfterTransactionCommit(args[0], args[1] as () => Promise<void> | void),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
  getModules: () => [
    {
      id: 'agent_orchestrator',
      features: [
        { id: 'agent_orchestrator.agents.run' },
        { id: 'agent_orchestrator.agents.view' },
        { id: 'agent_orchestrator.agents.author' },
      ],
    },
    {
      id: 'customers',
      features: [{ id: 'customers.people.view' }],
    },
  ],
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader', () => ({
  loadAllModuleTools: jest.fn(async () => undefined),
}))

const mockToolsMap = new Map<string, { name: string; isMutation?: boolean; requiredFeatures?: string[]; agentRef?: string }>()
jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry', () => ({
  getToolRegistry: () => ({
    getTool: (name: string) => mockToolsMap.get(name),
    getTools: () => mockToolsMap,
  }),
}))

jest.mock('../../lib/sdk/defineSkill', () => ({
  ensureSkillsLoaded: jest.fn(async () => undefined),
  getSkillEntry: jest.fn(() => undefined),
  listSkillEntries: jest.fn(() => []),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
    getSnapshot: jest.fn(async () => null),
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (em: { find: (entity: unknown, where: unknown, opts?: unknown) => Promise<unknown[]> }, entity: unknown, where: unknown, opts?: unknown) =>
      em.find(entity, where, opts),
  ),
  findOneWithDecryption: jest.fn(
    async (em: { findOne: (entity: unknown, where: unknown, opts?: unknown) => Promise<unknown> }, entity: unknown, where: unknown, opts?: unknown) =>
      em.findOne(entity, where, opts),
  ),
}))

import { AgentDefinition } from '../../data/entities'
import { AGENT_REGISTRY_DI_KEY } from '../../lib/sdk/agentRegistry'
import {
  archiveAgentDefinitionCommand,
  createAgentDefinitionCommand,
  deleteAgentDefinitionCommand,
  publishAgentDefinitionCommand,
  updateAgentDefinitionCommand,
} from '../agentDefinitions'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '44444444-4444-4444-8444-444444444444'
const API_KEY_ID = '77777777-7777-4777-8777-777777777777'

const RESEARCH_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
  },
  required: ['summary'],
  additionalProperties: false,
}

type StoredRow = Record<string, unknown>

function createFakeDb() {
  const rows: StoredRow[] = []
  let seq = 0
  let clockMs = Date.parse('2026-12-29T10:00:00.000Z')
  const findCalls: Array<{ where: Record<string, unknown>; opts?: Record<string, unknown> }> = []
  let forceUniqueViolationOnNextFlush = false

  function matches(row: StoredRow, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => {
      const cell = row[key] ?? null
      if (value && typeof value === 'object' && '$in' in (value as Record<string, unknown>)) {
        const list = (value as { $in: unknown[] }).$in
        return list.includes(cell)
      }
      return cell === value
    })
  }

  let pendingNew: StoredRow[] = []
  let transactionSnapshot: StoredRow[] | null = null
  let transactionCallbacksStart = 0
  const managedSnapshots = new Map<StoredRow, StoredRow>()

  const em = {
    fork() {
      return em
    },
    isInTransaction: () => transactionSnapshot !== null,
    async begin() {
      transactionSnapshot = rows.map((row) => ({ ...row }))
      transactionCallbacksStart = mockAfterCommitCallbacks.length
    },
    async commit() {
      transactionSnapshot = null
      const callbacks = mockAfterCommitCallbacks.splice(transactionCallbacksStart)
      for (const callback of callbacks) await callback()
    },
    async rollback() {
      rows.splice(0, rows.length, ...(transactionSnapshot ?? []))
      managedSnapshots.clear()
      for (const row of rows) managedSnapshots.set(row, structuredClone(row))
      pendingNew = []
      mockAfterCommitCallbacks.splice(transactionCallbacksStart)
      transactionSnapshot = null
    },
    async transactional<T>(cb: (tx: EntityManager) => Promise<T>): Promise<T> {
      await em.begin()
      try {
        const result = await cb(em as unknown as EntityManager)
        await em.commit()
        return result
      } catch (err) {
        await em.rollback()
        throw err
      }
    },
    create(_entity: unknown, data: StoredRow) {
      const row: StoredRow = {
        id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
        ...data,
      }
      return row
    },
    persist(row: StoredRow) {
      pendingNew.push(row)
      return em
    },
    async flush() {
      if (forceUniqueViolationOnNextFlush) {
        forceUniqueViolationOnNextFlush = false
        pendingNew = []
        const pgErr = new Error('duplicate key value violates unique constraint') as Error & { code: string }
        pgErr.code = '23505'
        throw pgErr
      }
      for (const row of pendingNew.splice(0)) {
        if (!rows.includes(row)) rows.push(row)
        managedSnapshots.set(row, structuredClone(row))
      }
      clockMs += 100
      for (const row of rows) {
        if (JSON.stringify(row) === JSON.stringify(managedSnapshots.get(row))) continue
        const prev = row.updatedAt instanceof Date ? row.updatedAt.getTime() : 0
        row.updatedAt = new Date(Math.max(clockMs, prev + 1))
        managedSnapshots.set(row, structuredClone(row))
      }
    },
    getUnitOfWork() {
      return {
        computeChangeSets: () => undefined,
        getChangeSets: () => [],
        merge(row: StoredRow) {
          managedSnapshots.set(row, structuredClone(row))
        },
        getOriginalEntityData(row: StoredRow) {
          return managedSnapshots.get(row)
        },
      }
    },
    async nativeUpdate(_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) {
      const matched = rows.filter((row) => matches(row, where))
      for (const row of matched) {
        Object.assign(row, data)
      }
      return matched.length
    },
    async find(_entity: unknown, where: Record<string, unknown>, opts?: Record<string, unknown>) {
      findCalls.push({ where, opts })
      const matched = rows.filter((row) => matches(row, where))
      if (opts?.orderBy && (opts.orderBy as Record<string, string>).id === 'asc') {
        matched.sort((a, b) => String(a.id).localeCompare(String(b.id)))
      }
      return matched
    },
    async findOne(_entity: unknown, where: Record<string, unknown>, opts?: Record<string, unknown>) {
      const list = await em.find(_entity, where, opts)
      return list[0] ?? null
    },
  }

  return {
    em: em as unknown as EntityManager,
    rows,
    findCalls,
    triggerUniqueViolationNext: () => {
      forceUniqueViolationOnNextFlush = true
    },
  }
}

function makeCtx(params: {
  em: EntityManager
  invalidate?: jest.Mock
  hasAuthor?: boolean
  features?: string[]
  isSuperAdmin?: boolean
  auth?: Record<string, unknown>
  expectedUpdatedAt?: string
  transactional?: boolean
  log?: jest.Mock
}): CommandRuntimeContext {
  const invalidate = params.invalidate ?? jest.fn(async () => undefined)
  const hasAuthor = params.hasAuthor ?? true
  const features = params.features ?? [
    'agent_orchestrator.agents.author',
    'agent_orchestrator.agents.run',
    'customers.people.view',
  ]
  const isSuperAdmin = params.isSuperAdmin ?? false
  const rbacService = {
    loadAcl: jest.fn(async () => ({ isSuperAdmin, features })),
    loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin, features })),
    userHasAllFeatures: jest.fn(async () => hasAuthor),
    userHasAllFeaturesWithEntityManager: jest.fn(async () => hasAuthor),
  }
  const container = {
    hasRegistration: () => false,
    resolve: (token: string) => {
      if (token === 'actionLogService' && params.log) return { log: params.log }
      if (token === 'em') return params.em
      if (token === 'rbacService') return rbacService
      if (token === AGENT_REGISTRY_DI_KEY) return { get: jest.fn(), getDraft: jest.fn(), list: jest.fn(), invalidate }
      return null
    },
  }
  const headers = new Headers()
  if (params.expectedUpdatedAt) {
    headers.set(OPTIMISTIC_LOCK_HEADER_NAME, params.expectedUpdatedAt)
  }
  return {
    container,
    auth: { sub: USER, tenantId: TENANT, orgId: ORG, ...(params.auth ?? {}) },
    organizationScope: { selectedId: ORG, filterIds: [ORG], allowedIds: [ORG], tenantId: TENANT },
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    tenantId: TENANT,
    request: new Request('http://localhost/api/agent_orchestrator/agent-definitions', { headers }),
    ...(params.transactional ? { transactionalEm: params.em } : {}),
  } as unknown as CommandRuntimeContext
}

async function runAtomicReplay<T>(
  em: EntityManager,
  work: () => Promise<T>,
): Promise<T> {
  return (em as unknown as { transactional: <R>(cb: (tx: EntityManager) => Promise<R>) => Promise<R> }).transactional(
    async () => {
      const result = await work()
      await em.flush()
      return result
    },
  )
}

function toLogEntry(logMeta: { payload?: unknown; snapshotBefore?: unknown; snapshotAfter?: unknown } | null | undefined): CommandUndoLogEntry {
  return {
    commandPayload: logMeta?.payload ?? null,
    snapshotBefore: logMeta?.snapshotBefore ?? null,
    snapshotAfter: logMeta?.snapshotAfter ?? null,
    tenantId: TENANT,
    organizationId: ORG,
  }
}

describe('commands/agentDefinitions — lifecycle, atomicReplay undo/redo, anti-escalation & locks', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAfterCommitCallbacks.length = 0
    mockToolsMap.clear()
    mockToolsMap.set('customers_search', {
      name: 'customers_search',
      isMutation: false,
      requiredFeatures: ['customers.people.view'],
    })
  })

  it('supports chained create -> update -> undo -> undo -> redo -> redo -> undo -> undo with exact updated_at restoration and forward-only events', async () => {
    const db = createFakeDb()
    const invalidate = jest.fn(async () => undefined)

    // 1. CREATE
    const createInput = {
      tenantId: TENANT,
      organizationId: ORG,
      slug: 'deal_helper',
      label: 'Deal Helper v1',
      description: 'First draft',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Inspect deals carefully.',
      tools: ['customers_search'],
      skills: [],
      outcomeSchema: RESEARCH_SCHEMA,
    }
    const createCtx = makeCtx({ em: db.em, invalidate })
    const created = await createAgentDefinitionCommand.execute(createInput, createCtx)
    const createLog = toLogEntry(
      await createAgentDefinitionCommand.buildLog!({
        input: createInput,
        result: created,
        ctx: createCtx,
        snapshots: {},
      }),
    )
    expect(created.item.version).toBe(1)
    expect(created.item.lifecycle).toBe('draft')
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'agent_orchestrator.agent_definition.created',
      expect.objectContaining({ agentId: 'custom.deal_helper', version: 1 }),
    )
    const t1 = db.rows[0].updatedAt as Date

    // 2. UPDATE in-place
    const updateInput = {
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'custom.deal_helper',
      label: 'Deal Helper v1 edited',
      description: 'Updated draft',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Inspect deals even more carefully.',
      tools: ['customers_search'],
      skills: [],
      outcomeSchema: RESEARCH_SCHEMA,
    }
    const updateCtx = makeCtx({ em: db.em, invalidate, expectedUpdatedAt: t1.toISOString() })
    const updated = await updateAgentDefinitionCommand.execute(updateInput, updateCtx)
    const updateLog = toLogEntry(
      await updateAgentDefinitionCommand.buildLog!({
        input: updateInput,
        result: updated,
        ctx: updateCtx,
        snapshots: {},
      }),
    )
    expect(updated.autoCreated).toBe(false)
    expect(updated.item.label).toBe('Deal Helper v1 edited')
    const t2 = db.rows[0].updatedAt as Date
    expect(t2.getTime()).toBeGreaterThan(t1.getTime())

    // Verify deterministic PESSIMISTIC_WRITE + refresh + id ASC was used
    expect(
      db.findCalls.some(
        (c) => c.opts?.lockMode === LockMode.PESSIMISTIC_WRITE && c.opts?.refresh === true,
      ),
    ).toBe(true)

    const eventCountBeforeReplay = mockEmitEvent.mock.calls.length

    // 3. UNDO update -> restores t1 and original label
    const replayCtx = makeCtx({ em: db.em, invalidate, transactional: true })
    await runAtomicReplay(db.em, async () => {
      await updateAgentDefinitionCommand.authorizeReplay!({
        operation: 'undo',
        input: updateInput,
        ctx: replayCtx,
        logEntry: updateLog,
      })
      await updateAgentDefinitionCommand.undo!({ input: updateInput, ctx: replayCtx, logEntry: updateLog })
    })
    expect(db.rows[0].label).toBe('Deal Helper v1')
    expect((db.rows[0].updatedAt as Date).getTime()).toBe(t1.getTime())

    // 4. UNDO create -> soft-deletes row while preserving t1
    await runAtomicReplay(db.em, async () => {
      await createAgentDefinitionCommand.undo!({ input: createInput, ctx: replayCtx, logEntry: createLog })
    })
    expect(db.rows[0].deletedAt).not.toBeNull()
    expect((db.rows[0].updatedAt as Date).getTime()).toBe(t1.getTime())

    // 5. REDO create -> restores row with t1 + builds new log entry
    const redoneCreateLog = await runAtomicReplay(db.em, async () => {
      const res = await createAgentDefinitionCommand.redo!({
        input: createInput,
        ctx: replayCtx,
        logEntry: createLog,
      })
      return toLogEntry(
        await createAgentDefinitionCommand.buildLog!({
          input: createInput,
          result: res,
          ctx: replayCtx,
          snapshots: {},
        }),
      )
    })
    expect(db.rows[0].deletedAt).toBeNull()
    expect((db.rows[0].updatedAt as Date).getTime()).toBe(t1.getTime())

    // 6. REDO update -> restores edited label with t2 + builds new log entry
    const redoneUpdateLog = await runAtomicReplay(db.em, async () => {
      const res = await updateAgentDefinitionCommand.redo!({
        input: updateInput,
        ctx: replayCtx,
        logEntry: updateLog,
      })
      return toLogEntry(
        await updateAgentDefinitionCommand.buildLog!({
          input: updateInput,
          result: res,
          ctx: replayCtx,
          snapshots: {},
        }),
      )
    })
    expect(db.rows[0].label).toBe('Deal Helper v1 edited')
    expect((db.rows[0].updatedAt as Date).getTime()).toBe(t2.getTime())

    // 7. UNDO redone update -> back to t1
    await runAtomicReplay(db.em, async () => {
      await updateAgentDefinitionCommand.undo!({ input: updateInput, ctx: replayCtx, logEntry: redoneUpdateLog })
    })
    expect(db.rows[0].label).toBe('Deal Helper v1')
    expect((db.rows[0].updatedAt as Date).getTime()).toBe(t1.getTime())

    // 8. UNDO redone create -> soft-deleted again
    await runAtomicReplay(db.em, async () => {
      await createAgentDefinitionCommand.undo!({ input: createInput, ctx: replayCtx, logEntry: redoneCreateLog })
    })
    expect(db.rows[0].deletedAt).not.toBeNull()

    // No domain events emitted during any undo/redo!
    expect(mockEmitEvent.mock.calls.length).toBe(eventCountBeforeReplay)
    // Cache invalidated after every committed mutation + replay
    expect(invalidate).toHaveBeenCalledTimes(8)
  })

  it('persists attachment settings through create, update, undo, redo and publish', async () => {
    const db = createFakeDb()
    const fields = {
      tenantId: TENANT,
      organizationId: ORG,
      label: 'Invoice Reader',
      description: '',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Read invoices.',
      tools: [],
      skills: [],
      outcomeSchema: RESEARCH_SCHEMA,
    }
    const createInput = {
      ...fields,
      slug: 'invoice_reader',
      acceptedMediaTypes: ['pdf' as const, 'image' as const],
      attachmentLimits: { maxCount: 2, maxPdfBytes: 1024 },
    }
    const created = await createAgentDefinitionCommand.execute(createInput, makeCtx({ em: db.em }))
    expect(created.item).toMatchObject({
      acceptedMediaTypes: ['pdf', 'image'],
      attachmentLimits: { maxCount: 2, maxPdfBytes: 1024 },
    })
    expect(db.rows[0]).toMatchObject({
      acceptedMediaTypes: ['pdf', 'image'],
      attachmentLimits: { maxCount: 2, maxPdfBytes: 1024 },
    })

    const updateInput = {
      ...fields,
      agentId: 'custom.invoice_reader',
      acceptedMediaTypes: ['file' as const],
      attachmentLimits: { maxTextBytes: 2048 },
    }
    const updateCtx = makeCtx({ em: db.em, expectedUpdatedAt: created.item.updatedAt })
    const updated = await updateAgentDefinitionCommand.execute(updateInput, updateCtx)
    const updateLog = toLogEntry(
      await updateAgentDefinitionCommand.buildLog!({ input: updateInput, result: updated, ctx: updateCtx, snapshots: {} }),
    )
    expect(db.rows[0]).toMatchObject({ acceptedMediaTypes: ['file'], attachmentLimits: { maxTextBytes: 2048 } })

    const replayCtx = makeCtx({ em: db.em, transactional: true })
    await runAtomicReplay(db.em, async () => {
      await updateAgentDefinitionCommand.undo!({ input: updateInput, ctx: replayCtx, logEntry: updateLog })
    })
    expect(db.rows[0]).toMatchObject({
      acceptedMediaTypes: ['pdf', 'image'],
      attachmentLimits: { maxCount: 2, maxPdfBytes: 1024 },
    })
    await runAtomicReplay(db.em, async () => {
      await updateAgentDefinitionCommand.redo!({ input: updateInput, ctx: replayCtx, logEntry: updateLog })
    })
    expect(db.rows[0]).toMatchObject({ acceptedMediaTypes: ['file'], attachmentLimits: { maxTextBytes: 2048 } })

    const published = await publishAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.invoice_reader' },
      makeCtx({ em: db.em, expectedUpdatedAt: (db.rows[0].updatedAt as Date).toISOString() }),
    )
    expect(published.item).toMatchObject({
      lifecycle: 'published',
      acceptedMediaTypes: ['file'],
      attachmentLimits: { maxTextBytes: 2048 },
    })

    const cleared = await updateAgentDefinitionCommand.execute(
      { ...updateInput, acceptedMediaTypes: null, attachmentLimits: null },
      makeCtx({ em: db.em, expectedUpdatedAt: published.item.updatedAt }),
    )
    expect(cleared.autoCreated).toBe(true)
    expect(cleared.item).toMatchObject({ lifecycle: 'draft', acceptedMediaTypes: null, attachmentLimits: null })
  })

  it.each(['create', 'update', 'publish', 'archive', 'delete'] as const)(
    'rolls back %s and its commit effects when the command bus cannot persist the audit log',
    async (operation) => {
      const db = createFakeDb()
      const invalidate = jest.fn(async () => undefined)
      const fields = {
        label: 'Atomic Bot',
        description: '',
        agentType: 'researcher' as const,
        resultKind: 'research' as const,
        instructions: 'Return a summary.',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      }
      const createInput = { ...fields, tenantId: TENANT, organizationId: ORG, slug: 'atomic_bot' }
      const agentInput = { tenantId: TENANT, organizationId: ORG, agentId: 'custom.atomic_bot' }
      let updatedAt: string | undefined
      if (operation !== 'create') {
        const created = await createAgentDefinitionCommand.execute(createInput, makeCtx({ em: db.em, invalidate }))
        updatedAt = created.item.updatedAt
        if (operation === 'archive') {
          const published = await publishAgentDefinitionCommand.execute(
            agentInput,
            makeCtx({ em: db.em, invalidate, expectedUpdatedAt: updatedAt }),
          )
          updatedAt = published.item.updatedAt
        }
      }
      const beforeRows = structuredClone(db.rows)
      invalidate.mockClear()
      mockEmitEvent.mockClear()
      const log = jest.fn(async (_payload: unknown, logEm: EntityManager) => {
        expect(logEm).toBe(db.em)
        expect(logEm.isInTransaction()).toBe(true)
        throw new Error('Audit storage unavailable')
      })
      const commands = {
        create: { command: createAgentDefinitionCommand, input: createInput },
        update: { command: updateAgentDefinitionCommand, input: { ...fields, ...agentInput, label: 'Changed label' } },
        publish: { command: publishAgentDefinitionCommand, input: agentInput },
        archive: { command: archiveAgentDefinitionCommand, input: { ...agentInput, includeDraft: false } },
        delete: { command: deleteAgentDefinitionCommand, input: agentInput },
      }
      const { command, input } = commands[operation]
      await expect(new CommandBus().execute(command.id, {
        input,
        ctx: makeCtx({ em: db.em, invalidate, log, expectedUpdatedAt: updatedAt }),
      })).rejects.toThrow('Audit storage unavailable')
      expect(log).toHaveBeenCalledTimes(1)
      expect(db.rows).toEqual(beforeRows)
      expect(db.em.isInTransaction()).toBe(false)
      expect(invalidate).not.toHaveBeenCalled()
      expect(mockEmitEvent).not.toHaveBeenCalled()
      expect(mockAfterCommitCallbacks).toHaveLength(0)
    },
  )

  it('keeps the locked create snapshot when another write publishes before log capture', async () => {
    const db = createFakeDb()
    const createInput = {
      tenantId: TENANT,
      organizationId: ORG,
      slug: 'interleaved_bot',
      label: 'Interleaved Bot',
      description: '',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Return a summary.',
      tools: [],
      skills: [],
      outcomeSchema: RESEARCH_SCHEMA,
    }
    const createCtx = makeCtx({ em: db.em })
    const created = await createAgentDefinitionCommand.execute(createInput, createCtx)
    const published = await publishAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: created.item.agentId },
      makeCtx({ em: db.em, expectedUpdatedAt: created.item.updatedAt }),
    )
    const createLog = toLogEntry(await createAgentDefinitionCommand.buildLog!({
      input: createInput,
      result: created,
      ctx: createCtx,
      snapshots: {},
    }))
    expect(createLog.snapshotAfter).toMatchObject({ lifecycle: 'draft', updatedAt: created.item.updatedAt })
    await expect(runAtomicReplay(db.em, async () => {
      await createAgentDefinitionCommand.undo!({
        input: createInput,
        ctx: makeCtx({ em: db.em, transactional: true }),
        logEntry: createLog,
      })
    })).rejects.toMatchObject({ status: 409, body: { code: 'agent_definition_undo_conflict' } })
    expect(db.rows[0]).toMatchObject({ lifecycle: 'published', deletedAt: null })
    expect((db.rows[0].updatedAt as Date).toISOString()).toBe(published.item.updatedAt)
  })

  it('keeps an update snapshot separate from an edit committed before its log capture', async () => {
    const db = createFakeDb()
    const fields = {
      label: 'Initial Bot',
      description: '',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Return a summary.',
      tools: [],
      skills: [],
      outcomeSchema: RESEARCH_SCHEMA,
    }
    const created = await createAgentDefinitionCommand.execute(
      { ...fields, tenantId: TENANT, organizationId: ORG, slug: 'edited_bot' },
      makeCtx({ em: db.em }),
    )
    const input = { ...fields, tenantId: TENANT, organizationId: ORG, agentId: created.item.agentId, label: 'First edit' }
    const updateCtx = makeCtx({ em: db.em, expectedUpdatedAt: created.item.updatedAt })
    const updated = await updateAgentDefinitionCommand.execute(input, updateCtx)
    const later = await updateAgentDefinitionCommand.execute(
      { ...input, label: 'Later edit' },
      makeCtx({ em: db.em, expectedUpdatedAt: updated.item.updatedAt }),
    )
    const logEntry = toLogEntry(await updateAgentDefinitionCommand.buildLog!({
      input,
      result: updated,
      ctx: updateCtx,
      snapshots: {},
    }))
    expect(logEntry.snapshotAfter).toMatchObject({ label: 'First edit', updatedAt: updated.item.updatedAt })
    await expect(runAtomicReplay(db.em, async () => {
      await updateAgentDefinitionCommand.undo!({
        input,
        ctx: makeCtx({ em: db.em, transactional: true }),
        logEntry,
      })
    })).rejects.toMatchObject({ status: 409, body: { code: 'agent_definition_undo_conflict' } })
    expect(db.rows[0].label).toBe('Later edit')
    expect((db.rows[0].updatedAt as Date).toISOString()).toBe(later.item.updatedAt)
  })

  it('keeps restored timestamps clean through the post-handler audit flush', async () => {
    const db = createFakeDb()
    const input = {
      tenantId: TENANT,
      organizationId: ORG,
      slug: 'timestamp_bot',
      label: 'Timestamp Bot',
      description: '',
      agentType: 'researcher' as const,
      resultKind: 'research' as const,
      instructions: 'Return a summary.',
      tools: [],
      skills: [],
      outcomeSchema: RESEARCH_SCHEMA,
    }
    const ctx = makeCtx({ em: db.em })
    const created = await createAgentDefinitionCommand.execute(input, ctx)
    const logEntry = toLogEntry(await createAgentDefinitionCommand.buildLog!({ input, ctx, result: created, snapshots: {} }))
    const replayCtx = makeCtx({ em: db.em, transactional: true })
    await runAtomicReplay(db.em, async () => {
      await createAgentDefinitionCommand.undo!({ input, ctx: replayCtx, logEntry })
      const row = db.rows[0] as unknown as AgentDefinition
      const original = db.em.getUnitOfWork().getOriginalEntityData(row)
      expect(original?.updatedAt).toEqual(new Date(created.item.updatedAt))
      await db.em.flush()
      expect(row.updatedAt.toISOString()).toBe(created.item.updatedAt)
    })
    const redone = await runAtomicReplay(db.em, async () =>
      createAgentDefinitionCommand.redo!({ input, ctx: replayCtx, logEntry }),
    )
    expect(redone.item.updatedAt).toBe(created.item.updatedAt)
    expect((db.rows[0].updatedAt as Date).toISOString()).toBe(created.item.updatedAt)
  })

  it('covers publish (archive-before-promote), auto-create draft, archive (includeDraft), delete, and undo-after-redo across all remaining commands', async () => {
    const db = createFakeDb()
    const invalidate = jest.fn(async () => undefined)
    const replayCtx = makeCtx({ em: db.em, invalidate, transactional: true })

    // Create v1 draft
    const created = await createAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        slug: 'lifecycle_bot',
        label: 'Lifecycle Bot',
        description: 'v1',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Run v1.',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      makeCtx({ em: db.em, invalidate }),
    )

    // Publish v1
    const pub1Ctx = makeCtx({ em: db.em, invalidate, expectedUpdatedAt: created.item.updatedAt })
    const pub1 = await publishAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
      pub1Ctx,
    )
    const pub1Log = toLogEntry(
      await publishAgentDefinitionCommand.buildLog!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        result: pub1,
        ctx: pub1Ctx,
        snapshots: {},
      }),
    )
    expect(pub1.item.lifecycle).toBe('published')
    expect(pub1.archivedVersion).toBeNull()

    // Undo -> redo -> undo publish v1 -> redo publish v1
    await runAtomicReplay(db.em, async () => {
      await publishAgentDefinitionCommand.undo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: pub1Log,
      })
    })
    expect(db.rows[0].lifecycle).toBe('draft')

    const pub1RedoLog = await runAtomicReplay(db.em, async () => {
      const res = await publishAgentDefinitionCommand.redo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: pub1Log,
      })
      return toLogEntry(
        await publishAgentDefinitionCommand.buildLog!({
          input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
          result: res,
          ctx: replayCtx,
          snapshots: {},
        }),
      )
    })
    expect(db.rows[0].lifecycle).toBe('published')

    // Undo redone publish, then redo again so v1 stays published
    await runAtomicReplay(db.em, async () => {
      await publishAgentDefinitionCommand.undo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: pub1RedoLog,
      })
      await publishAgentDefinitionCommand.redo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: pub1RedoLog,
      })
    })
    expect(db.rows[0].lifecycle).toBe('published')

    // DELETE on published_only fails 409 agent_definition_published_cannot_delete
    await expect(
      deleteAgentDefinitionCommand.execute(
        { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        makeCtx({ em: db.em, invalidate, expectedUpdatedAt: (db.rows[0].updatedAt as Date).toISOString() }),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'agent_definition_published_cannot_delete' } })

    // PUT on published_only auto-creates Draft v2
    const autoCtx = makeCtx({
      em: db.em,
      invalidate,
      expectedUpdatedAt: (db.rows[0].updatedAt as Date).toISOString(),
    })
    const autoDraft = await updateAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        agentId: 'custom.lifecycle_bot',
        label: 'Lifecycle Bot v2',
        description: 'v2 draft',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Run v2.',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      autoCtx,
    )
    expect(autoDraft.autoCreated).toBe(true)
    expect(autoDraft.item.version).toBe(2)

    // Archive published + includeDraft: true
    const archiveCtx = makeCtx({
      em: db.em,
      invalidate,
      expectedUpdatedAt: (db.rows[0].updatedAt as Date).toISOString(),
    })
    const archived = await archiveAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
      archiveCtx,
    )
    const archiveLog = toLogEntry(
      await archiveAgentDefinitionCommand.buildLog!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
        result: archived,
        ctx: archiveCtx,
        snapshots: {},
      }),
    )
    expect(archived.archivedVersions).toEqual([1, 2])

    // Undo -> redo -> undo -> redo archive
    await runAtomicReplay(db.em, async () => {
      await archiveAgentDefinitionCommand.undo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
        ctx: replayCtx,
        logEntry: archiveLog,
      })
    })
    expect(db.rows[0].lifecycle).toBe('published')
    expect(db.rows[1].lifecycle).toBe('draft')

    const archiveRedoLog = await runAtomicReplay(db.em, async () => {
      const res = await archiveAgentDefinitionCommand.redo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
        ctx: replayCtx,
        logEntry: archiveLog,
      })
      return toLogEntry(
        await archiveAgentDefinitionCommand.buildLog!({
          input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
          result: res,
          ctx: replayCtx,
          snapshots: {},
        }),
      )
    })
    expect(db.rows[0].lifecycle).toBe('archived')
    expect(db.rows[1].lifecycle).toBe('archived')

    // Undo redone archive then redo so both stay archived
    await runAtomicReplay(db.em, async () => {
      await archiveAgentDefinitionCommand.undo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
        ctx: replayCtx,
        logEntry: archiveRedoLog,
      })
      await archiveAgentDefinitionCommand.redo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot', includeDraft: true },
        ctx: replayCtx,
        logEntry: archiveRedoLog,
      })
    })

    // DELETE archived_only soft-deletes both archived rows
    const latestArchivedUpdatedAt = (db.rows[1].updatedAt as Date).toISOString()
    const delCtx = makeCtx({ em: db.em, invalidate, expectedUpdatedAt: latestArchivedUpdatedAt })
    const deleted = await deleteAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
      delCtx,
    )
    const delLog = toLogEntry(
      await deleteAgentDefinitionCommand.buildLog!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        result: deleted,
        ctx: delCtx,
        snapshots: {},
      }),
    )
    expect(deleted.deletedIds).toHaveLength(2)
    expect(db.rows.every((r) => r.deletedAt !== null)).toBe(true)

    // Undo -> redo -> undo delete
    await runAtomicReplay(db.em, async () => {
      await deleteAgentDefinitionCommand.undo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: delLog,
      })
    })
    expect(db.rows.every((r) => r.deletedAt === null)).toBe(true)

    const delRedoLog = await runAtomicReplay(db.em, async () => {
      const res = await deleteAgentDefinitionCommand.redo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: delLog,
      })
      return toLogEntry(
        await deleteAgentDefinitionCommand.buildLog!({
          input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
          result: res,
          ctx: replayCtx,
          snapshots: {},
        }),
      )
    })
    expect(db.rows.every((r) => r.deletedAt !== null)).toBe(true)

    await runAtomicReplay(db.em, async () => {
      await deleteAgentDefinitionCommand.undo!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.lifecycle_bot' },
        ctx: replayCtx,
        logEntry: delRedoLog,
      })
    })
    expect(db.rows.every((r) => r.deletedAt === null)).toBe(true)
  })

  it('rejects authorizeReplay with 403 when agents.author is revoked, and blocks undo anti-escalation with 403', async () => {
    const db = createFakeDb()
    const created = await createAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        slug: 'escalation_check',
        label: 'Escalation Check',
        description: 'desc',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Use customer search.',
        tools: ['customers_search'],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      makeCtx({ em: db.em }),
    )
    const updCtx = makeCtx({ em: db.em, expectedUpdatedAt: created.item.updatedAt })
    const updated = await updateAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        agentId: 'custom.escalation_check',
        label: 'Escalation Check v2',
        description: 'desc',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'No tools now.',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      updCtx,
    )
    const updLog = toLogEntry(
      await updateAgentDefinitionCommand.buildLog!({
        input: {
          tenantId: TENANT,
          organizationId: ORG,
          agentId: 'custom.escalation_check',
          label: 'Escalation Check v2',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'No tools now.',
          tools: [],
          skills: [],
          outcomeSchema: RESEARCH_SCHEMA,
        },
        result: updated,
        ctx: updCtx,
        snapshots: {},
      }),
    )

    // Revoked agents.author -> authorizeReplay throws 403
    const revokedAuthorCtx = makeCtx({ em: db.em, hasAuthor: false, transactional: true })
    await expect(
      updateAgentDefinitionCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: revokedAuthorCtx,
        logEntry: updLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Still holds agents.author, but lost customers.people.view -> undo restoring customers_search fails 403
    const reducedFeatureCtx = makeCtx({
      em: db.em,
      hasAuthor: true,
      features: ['agent_orchestrator.agents.author', 'agent_orchestrator.agents.run'],
      transactional: true,
    })
    await expect(
      runAtomicReplay(db.em, () =>
        updateAgentDefinitionCommand.undo!({
          input: {} as never,
          ctx: reducedFeatureCtx,
          logEntry: updLog,
        }),
      ),
    ).rejects.toMatchObject({ status: 403, body: { code: 'agent_definition_tool_acl_escalation' } })
  })

  it('never invalidates cache on transaction rollback and stores null createdByUserId for non-user-bound API keys', async () => {
    const db = createFakeDb()
    const invalidate = jest.fn(async () => undefined)

    // Force unique violation on create -> rollback -> cache NOT invalidated
    db.triggerUniqueViolationNext()
    await expect(
      createAgentDefinitionCommand.execute(
        {
          tenantId: TENANT,
          organizationId: ORG,
          slug: 'race_slug',
          label: 'Race Slug',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Inspect.',
          tools: [],
          skills: [],
          outcomeSchema: RESEARCH_SCHEMA,
        },
        makeCtx({ em: db.em, invalidate }),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'agent_definition_slug_exists' } })
    expect(invalidate).not.toHaveBeenCalled()
    expect(mockEmitEvent).not.toHaveBeenCalled()

    // Non-user-bound API key creates draft -> createdByUserId is null (never `api_key:...`)
    await createAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        slug: 'api_key_bot',
        label: 'API Key Bot',
        description: 'desc',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'Inspect.',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      makeCtx({
        em: db.em,
        invalidate,
        auth: { sub: `api_key:${API_KEY_ID}`, isApiKey: true, keyId: API_KEY_ID },
      }),
    )
    expect(db.rows[0].createdByUserId).toBeNull()
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('guards archived-mode delete undo/redo against slug reuse and active draft/published versions, and covers two-row publish & auto-draft replay', async () => {
    const db = createFakeDb()
    const invalidate = jest.fn(async () => undefined)
    const replayCtx = makeCtx({ em: db.em, invalidate, transactional: true })

    // Create & publish v1
    const v1 = await createAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        slug: 'archive_guard_bot',
        label: 'Bot v1',
        description: 'v1',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'v1 instructions',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      makeCtx({ em: db.em, invalidate }),
    )
    const pub1 = await publishAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot' },
      makeCtx({ em: db.em, invalidate, expectedUpdatedAt: v1.item.updatedAt }),
    )

    // Auto-create draft v2 via update on published_only, then undo/redo that auto-created draft
    const autoCtx = makeCtx({ em: db.em, invalidate, expectedUpdatedAt: pub1.item.updatedAt })
    const autoDraft = await updateAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        agentId: 'custom.archive_guard_bot',
        label: 'Bot v2',
        description: 'v2',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'v2 instructions',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      autoCtx,
    )
    const autoLog = toLogEntry(
      await updateAgentDefinitionCommand.buildLog!({
        input: {} as never,
        result: autoDraft,
        ctx: autoCtx,
        snapshots: {},
      }),
    )
    await runAtomicReplay(db.em, () =>
      updateAgentDefinitionCommand.undo!({ input: {} as never, ctx: replayCtx, logEntry: autoLog }),
    )
    expect(db.rows.filter((r) => r.deletedAt === null && r.lifecycle === 'draft')).toHaveLength(0)
    await runAtomicReplay(db.em, () =>
      updateAgentDefinitionCommand.redo!({ input: {} as never, ctx: replayCtx, logEntry: autoLog }),
    )
    expect(db.rows.filter((r) => r.deletedAt === null && r.lifecycle === 'draft')).toHaveLength(1)

    // Two-row publish (archive v1 before promoting v2) + undo -> redo
    const pub2Ctx = makeCtx({ em: db.em, invalidate, expectedUpdatedAt: autoDraft.item.updatedAt })
    const pub2 = await publishAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot' },
      pub2Ctx,
    )
    expect(pub2.archivedVersion).toBe(1)
    expect(pub2.item.version).toBe(2)
    const pub2Log = toLogEntry(
      await publishAgentDefinitionCommand.buildLog!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot' },
        result: pub2,
        ctx: pub2Ctx,
        snapshots: {},
      }),
    )
    await runAtomicReplay(db.em, () =>
      publishAgentDefinitionCommand.undo!({ input: {} as never, ctx: replayCtx, logEntry: pub2Log }),
    )
    expect(db.rows.find((r) => r.version === 1)?.lifecycle).toBe('published')
    expect(db.rows.find((r) => r.version === 2)?.lifecycle).toBe('draft')
    await runAtomicReplay(db.em, () =>
      publishAgentDefinitionCommand.redo!({ input: {} as never, ctx: replayCtx, logEntry: pub2Log }),
    )
    expect(db.rows.find((r) => r.version === 1)?.lifecycle).toBe('archived')
    expect(db.rows.find((r) => r.version === 2)?.lifecycle).toBe('published')

    // Archive v2, then delete archived-only family
    const v2Row = db.rows.find((r) => r.version === 2)!
    await archiveAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot', includeDraft: true },
      makeCtx({ em: db.em, invalidate, expectedUpdatedAt: (v2Row.updatedAt as Date).toISOString() }),
    )
    const delCtx = makeCtx({ em: db.em, invalidate, expectedUpdatedAt: (v2Row.updatedAt as Date).toISOString() })
    const deleted = await deleteAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot' },
      delCtx,
    )
    const delLog = toLogEntry(
      await deleteAgentDefinitionCommand.buildLog!({
        input: { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot' },
        result: deleted,
        ctx: delCtx,
        snapshots: {},
      }),
    )

    // Reuse slug to create a new active draft -> undo of earlier archived delete must fail 409
    const reused = await createAgentDefinitionCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        slug: 'archive_guard_bot',
        label: 'Reused Bot',
        description: 'reused',
        agentType: 'researcher',
        resultKind: 'research',
        instructions: 'reused',
        tools: [],
        skills: [],
        outcomeSchema: RESEARCH_SCHEMA,
      },
      makeCtx({ em: db.em, invalidate }),
    )
    await expect(
      runAtomicReplay(db.em, () =>
        deleteAgentDefinitionCommand.undo!({ input: {} as never, ctx: replayCtx, logEntry: delLog }),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'agent_definition_undo_conflict' } })

    // Clean up reused draft, undo archived delete, then introduce active draft -> redo must fail 409
    await deleteAgentDefinitionCommand.execute(
      { tenantId: TENANT, organizationId: ORG, agentId: 'custom.archive_guard_bot' },
      makeCtx({ em: db.em, invalidate, expectedUpdatedAt: reused.item.updatedAt }),
    )
    await runAtomicReplay(db.em, () =>
      deleteAgentDefinitionCommand.undo!({ input: {} as never, ctx: replayCtx, logEntry: delLog }),
    )
    const activeDraftAfterUndo = db.rows.find((r) => r.id === reused.item.id)!
    activeDraftAfterUndo.deletedAt = null
    await expect(
      runAtomicReplay(db.em, () =>
        deleteAgentDefinitionCommand.redo!({ input: {} as never, ctx: replayCtx, logEntry: delLog }),
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'agent_definition_redo_conflict' } })
  })
})
