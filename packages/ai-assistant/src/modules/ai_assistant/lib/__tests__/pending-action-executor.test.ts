import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import {
  executePendingActionConfirm,
  PENDING_ACTION_CONFIRMED_EVENT_ID,
} from '../pending-action-executor'
import type { AiActionConfirmedPayload } from '../../events'
import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiToolDefinition } from '../types'
import type { AiPendingAction } from '../../data/entities'
import { AiPendingActionRepository } from '../../data/repositories/AiPendingActionRepository'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { AiPendingActionStateError } from '../pending-action-types'
import plTranslations from '../../i18n/pl.json'

const requestHeaders = { acceptLanguage: '' }

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => ({
    get: (name: string) => (name.toLowerCase() === 'accept-language' ? requestHeaders.acceptLanguage : null),
  }),
}))

function makeAction(overrides: Partial<AiPendingAction> = {}): AiPendingAction {
  return {
    id: 'pa_1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    agentId: 'catalog.merchandising_assistant',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    recordVersion: 'v-1',
    attachmentIds: [],
    normalizedInput: { productId: 'p-1', patch: { title: 'New' } },
    queueMode: 'inline',
    executionResult: null,
    targetEntityType: 'product',
    targetRecordId: 'p-1',
    conversationId: null,
    idempotencyKey: 'idem_1',
    createdByUserId: 'user-1',
    createdAt: new Date('2026-04-18T10:00:00.000Z'),
    expiresAt: new Date('2026-04-18T11:00:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
    ...overrides,
  } as unknown as AiPendingAction
}

function makeAgent(): AiAgentDefinition {
  return {
    id: 'catalog.merchandising_assistant',
    moduleId: 'catalog',
    label: 'Catalog Agent',
    description: '...',
    systemPrompt: '...',
    allowedTools: ['catalog.update_product'],
    readOnly: false,
    mutationPolicy: 'confirm-required',
  }
}

function makeTool(overrides: Partial<AiToolDefinition> = {}): AiToolDefinition {
  return {
    name: 'catalog.update_product',
    description: 'Update product',
    inputSchema: z.object({ productId: z.string(), patch: z.object({}).passthrough() }),
    handler: async () => ({ recordId: 'p-1', commandName: 'catalog.product.update' }),
    isMutation: true,
    ...overrides,
  } as AiToolDefinition
}

function makeRepoStub(initialRow: AiPendingAction) {
  let row = { ...initialRow } as AiPendingAction & Record<string, unknown>
  const setStatus = jest.fn(
    async (_id: string, nextStatus: string, _scope: unknown, extra?: Record<string, unknown>) => {
      if (extra?.expectedStatus && row.status !== extra.expectedStatus) {
        throw new AiPendingActionStateError(row.status, nextStatus as AiPendingAction['status'])
      }
      row = {
        ...row,
        status: nextStatus as never,
      }
      if (extra && 'executionResult' in extra) {
        row.executionResult = (extra.executionResult ?? null) as never
      }
      if (extra && 'failedRecords' in extra) {
        row.failedRecords = (extra.failedRecords ?? null) as never
      }
      if (extra && 'resolvedByUserId' in extra) {
        row.resolvedByUserId = extra.resolvedByUserId as never
      }
      if (nextStatus !== 'executing') {
        row.resolvedAt = ((extra?.now as Date | undefined) ?? new Date()) as never
      }
      return row as AiPendingAction
    },
  )
  return {
    setStatus,
    getById: jest.fn(async () => row),
    getByIdForApprover: jest.fn(async () => row),
    get current() {
      return row
    },
  }
}

function makeCtx() {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    userFeatures: ['ai_assistant.view'],
    isSuperAdmin: false,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return {}
        if (name === 'eventBus') return { emitEvent: async () => {} }
        throw new Error(`unknown dep ${name}`)
      },
    } as unknown as AwilixContainer,
  }
}

describe('executePendingActionConfirm', () => {
  it('executes one handler and emits one event for concurrent confirmations of detached pending snapshots', async () => {
    const action = makeAction()
    const repo = makeRepoStub(action)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const handler = jest.fn(async () => ({ recordId: 'p-1' }))
    const results = await Promise.all(Array.from({ length: 20 }, () => executePendingActionConfirm({
      action: { ...action },
      agent: makeAgent(),
      tool: makeTool({ handler }),
      ctx: makeCtx(),
      repo: repo as unknown as AiPendingActionRepository,
      emitEvent,
    })))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    const conflicts = results.filter((result) => !result.ok)
    expect(conflicts).toHaveLength(19)
    for (const result of conflicts) expect(result.executionResult.error?.code).toBe('execution_still_active')
    expect(repo.current.status).toBe('confirmed')
    expect(repo.current.executionResult).toEqual({ recordId: 'p-1' })
  })

  it.each(['cancelled', 'expired', 'failed'] as const)('localizes a lost claim to %s without invoking a handler or emitting', async (status) => {
    registerModules([
      { id: 'ai_assistant', translations: { pl: plTranslations } },
    ] as unknown as Parameters<typeof registerModules>[0])
    requestHeaders.acceptLanguage = 'pl'
    try {
      const repo = makeRepoStub(makeAction({ status }))
      const handler = jest.fn()
      const emitEvent = jest.fn()
      const result = await executePendingActionConfirm({
        action: makeAction(),
        agent: makeAgent(),
        tool: makeTool({ handler }),
        ctx: makeCtx(),
        repo: repo as unknown as AiPendingActionRepository,
        emitEvent,
      })
      expect(result.ok).toBe(false)
      expect(result.action.status).toBe(status)
      expect(result.executionResult.error).toEqual({
        code: 'invalid_status',
        message: plTranslations['ai_assistant.chat.mutation_cards.confirmation.invalidStatusBody'],
      })
      expect(handler).not.toHaveBeenCalled()
      expect(emitEvent).not.toHaveBeenCalled()
    } finally {
      requestHeaders.acceptLanguage = ''
    }
  })

  it('returns the localized lost-claim result when an approver loses a non-agent confirm race', async () => {
    const repo = makeRepoStub(makeAction({ channel: 'mcp' as never, status: 'expired' }))
    const handler = jest.fn()
    const emitEvent = jest.fn()
    const result = await executePendingActionConfirm({
      action: makeAction({ channel: 'mcp' as never, status: 'pending' }),
      agent: null,
      tool: makeTool({ handler }),
      ctx: { ...makeCtx(), userId: 'approver-2', userFeatures: ['ai_assistant.pending_actions.approve'] },
      repo: repo as unknown as AiPendingActionRepository,
      emitEvent,
    })
    expect(result.ok).toBe(false)
    expect(result.action.status).toBe('expired')
    expect(result.executionResult.error?.code).toBe('invalid_status')
    expect(repo.getByIdForApprover).toHaveBeenCalledWith(
      'pa_1',
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      { userId: 'approver-2', canApproveAny: true },
    )
    expect(handler).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('transitions pending → executing → confirmed on handler success and emits typed ai.action.confirmed', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const handler = jest.fn(async () => ({ recordId: 'p-1', commandName: 'catalog.product.update' }))
    const result = await executePendingActionConfirm({
      action: makeAction(),
      agent: makeAgent(),
      tool: makeTool({ handler }),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
    })
    expect(result.ok).toBe(true)
    expect(repo.setStatus).toHaveBeenCalledTimes(2)
    expect(repo.setStatus.mock.calls.map((call) => call[1])).toEqual([
      'executing',
      'confirmed',
    ])
    expect(result.executionResult).toEqual({
      recordId: 'p-1',
      commandName: 'catalog.product.update',
    })
    expect(handler).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ approvedPendingActionId: 'pa_1' }),
    )
    expect(emitEvent).toHaveBeenCalledTimes(1)
    const [emittedId, emittedPayload] = emitEvent.mock.calls[0] as [
      'ai.action.confirmed',
      AiActionConfirmedPayload,
    ]
    expect(emittedId).toBe(PENDING_ACTION_CONFIRMED_EVENT_ID)
    expect(emittedPayload).toMatchObject({
      pendingActionId: 'pa_1',
      agentId: 'catalog.merchandising_assistant',
      toolName: 'catalog.update_product',
      status: 'confirmed',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      resolvedByUserId: 'user-1',
      executionResult: {
        recordId: 'p-1',
        commandName: 'catalog.product.update',
      },
    })
    expect(typeof emittedPayload.resolvedAt).toBe('string')
  })

  it('transitions pending → executing → failed on handler throw and emits typed failure payload', async () => {
    const action = makeAction({ normalizedInput: { title: 'Submitted' } })
    const repo = makeRepoStub(action)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const throwingTool = makeTool({
      inputSchema: z.object({ title: z.string(), label: z.string().default('Schema default') }),
      handler: async (input) => {
        expect(input).toEqual({ title: 'Submitted' })
        throw new Error('db constraint')
      },
    })
    const result = await executePendingActionConfirm({
      action,
      agent: makeAgent(),
      tool: throwingTool,
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
    })
    expect(result.ok).toBe(false)
    expect(repo.setStatus.mock.calls.map((call) => call[1])).toEqual([
      'executing',
      'failed',
    ])
    expect(result.executionResult.error).toMatchObject({
      code: 'handler_error',
      message: 'Tool execution failed.',
    })
    expect(result.executionResult.error).not.toHaveProperty('input')
    expect(emitEvent).toHaveBeenCalledTimes(1)
    const [emittedId, emittedPayload] = emitEvent.mock.calls[0] as [
      'ai.action.confirmed',
      AiActionConfirmedPayload,
    ]
    expect(emittedId).toBe(PENDING_ACTION_CONFIRMED_EVENT_ID)
    expect(emittedPayload.status).toBe('failed')
    expect(emittedPayload.executionResult).toMatchObject({
      error: { code: 'handler_error', message: 'Tool execution failed.' },
    })
  })

  it('stores and emits validation paths and type hints without the rejected values', async () => {
    const action = makeAction({ normalizedInput: { productId: 'p-1', patch: { quantity: 'private input' } } })
    const repo = makeRepoStub(action)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const tool = makeTool({
      handler: async (input) => z.object({
        patch: z.object({ quantity: z.number({ error: 'private validation diagnostic' }) }),
      }).parse(input),
    })
    const result = await executePendingActionConfirm({
      action, tool, agent: makeAgent(), ctx: makeCtx(),
      repo: repo as unknown as AiPendingActionRepository, emitEvent,
    })
    expect(result.ok).toBe(false)
    expect(result.executionResult.error).toEqual({
      name: 'ZodError', code: 'validation_error', message: 'Tool input validation failed.',
      details: {
        issues: [{ code: 'invalid_type', path: ['patch', 'quantity'], message: 'invalid_type', expected: 'number' }],
        fieldErrors: { 'patch.quantity': ['invalid_type'] },
      },
    })
    expect(repo.current.executionResult).toEqual(result.executionResult)
    expect(emitEvent).toHaveBeenCalledWith(
      PENDING_ACTION_CONFIRMED_EVENT_ID,
      expect.objectContaining({ executionResult: result.executionResult }),
    )
    expect(JSON.stringify(emitEvent.mock.calls)).not.toContain('private')
  })

  it('records an opaque returned failure without persisting or emitting tool diagnostics', async () => {
    const action = makeAction()
    const repo = makeRepoStub(action)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const tool = makeTool({
      handler: async () => ({
        ok: false,
        recordId: 'private result',
        issues: [{ code: 'execution_failed', message: 'private diagnostic', details: { marker: 'private details' } }],
        error: { code: 'private_code', message: 'private error' },
        records: [{ recordId: 'private row', error: { code: 'private_code', message: 'private row error' } }],
      }),
    })
    const result = await executePendingActionConfirm({
      action,
      agent: makeAgent(),
      tool,
      ctx: makeCtx(),
      repo: repo as unknown as AiPendingActionRepository,
      emitEvent,
    })

    const expected = { error: { code: 'execution_failed', message: 'The action was approved but failed while running.' } }
    expect(result.ok).toBe(false)
    expect(repo.setStatus.mock.calls.map((call) => call[1])).toEqual(['executing', 'failed'])
    expect(repo.current.executionResult).toEqual(expected)
    expect(repo.current.failedRecords).toBeNull()
    expect(result.executionResult).toEqual(expected)
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith(
      PENDING_ACTION_CONFIRMED_EVENT_ID,
      expect.objectContaining({ status: 'failed', executionResult: expected }),
    )
  })

  it.each([
    ['workflows.start_test_run', 'e3107d8f-7a17-4cb0-a3e0-b13e745f5a26', { recordId: 'e3107d8f-7a17-4cb0-a3e0-b13e745f5a26' }],
    ['workflows.start_test_run', 'invalid reference', {}],
    ['other_tool', 'e3107d8f-7a17-4cb0-a3e0-b13e745f5a26', {}],
  ])('projects only a supported dry-run reference from %s (%s)', async (name, instanceId, expected) => {
    const action = makeAction({ toolName: name })
    const repo = makeRepoStub(action)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const result = await executePendingActionConfirm({
      action,
      agent: makeAgent(),
      tool: makeTool({
        name,
        handler: async () => ({ ok: true, isDryRun: true, instanceId, wouldDo: [{ context: 'private result' }] }),
      }),
      ctx: makeCtx(),
      repo: repo as unknown as AiPendingActionRepository,
      emitEvent,
    })

    expect(result.ok).toBe(true)
    expect(result.executionResult).toEqual(expected)
    expect(repo.current.executionResult).toEqual(expected)
    expect(emitEvent).toHaveBeenCalledWith(
      PENDING_ACTION_CONFIRMED_EVENT_ID,
      expect.objectContaining({ status: 'confirmed', executionResult: expected }),
    )
  })

  it('idempotent: calling twice on already-confirmed row returns prior result without re-executing', async () => {
    const priorResult = { recordId: 'p-1', commandName: 'catalog.product.update' }
    const repo = makeRepoStub(
      makeAction({
        status: 'confirmed' as never,
        executionResult: priorResult as never,
      }),
    )
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const handlerSpy = jest.fn(async () => ({ recordId: 'p-2' }))
    const result = await executePendingActionConfirm({
      action: makeAction({
        status: 'confirmed' as never,
        executionResult: priorResult as never,
      }),
      agent: makeAgent(),
      tool: makeTool({ handler: handlerSpy }),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
    })
    expect(result.ok).toBe(true)
    expect(result.executionResult).toEqual(priorResult)
    expect(handlerSpy).not.toHaveBeenCalled()
    expect(repo.setStatus).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('refuses a caller without the tool features before any state transition', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const handlerSpy = jest.fn(async () => ({ recordId: 'p-1' }))
    const result = await executePendingActionConfirm({
      action: makeAction(),
      agent: makeAgent(),
      tool: makeTool({ handler: handlerSpy, requiredFeatures: ['catalog.products.manage'] }),
      ctx: { ...makeCtx(), userFeatures: ['ai_assistant.view', 'catalog.products.view'] },
      repo: repo as unknown as never,
      emitEvent,
    })
    expect(result.ok).toBe(false)
    expect(result.executionResult.error?.code).toBe('tool_features_denied')
    expect(result.action.status).toBe('pending')
    expect(handlerSpy).not.toHaveBeenCalled()
    expect(repo.setStatus).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('localizes the tool_features_denied message for a non-English request', async () => {
    registerModules([
      { id: 'ai_assistant', translations: { pl: plTranslations } },
    ] as unknown as Parameters<typeof registerModules>[0])
    requestHeaders.acceptLanguage = 'pl'
    try {
      const repo = makeRepoStub(makeAction())
      const result = await executePendingActionConfirm({
        action: makeAction(),
        agent: makeAgent(),
        tool: makeTool({ requiredFeatures: ['catalog.products.manage'] }),
        ctx: { ...makeCtx(), userFeatures: ['ai_assistant.view', 'catalog.products.view'] },
        repo: repo as unknown as never,
        emitEvent: jest.fn().mockResolvedValue(undefined),
      })
      expect(result.executionResult.error).toEqual({
        code: 'tool_features_denied',
        message: 'Brakuje Ci jednego z uprawnień wymaganych przez narzędzie: catalog.products.manage',
      })
    } finally {
      requestHeaders.acceptLanguage = ''
    }
  })

  it('stops before the handler when the real repository refuses a non-owner transition', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000001'
    const otherId = '00000000-0000-4000-8000-000000000002'
    const stored = makeAction({ createdByUserId: ownerId } as never)
    const em = {
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
        where.id === stored.id && where.createdByUserId === stored.createdByUserId ? stored : null,
      ),
      persist: jest.fn().mockReturnThis(),
      flush: jest.fn(async () => undefined),
      transactional: async (run: (tx: unknown) => Promise<unknown>) => run(em),
    }
    const handlerSpy = jest.fn(async () => ({ recordId: 'p-1' }))
    await expect(
      executePendingActionConfirm({
        action: stored,
        agent: makeAgent(),
        tool: makeTool({ handler: handlerSpy }),
        ctx: { ...makeCtx(), userId: otherId },
        repo: new AiPendingActionRepository(em as never),
        emitEvent: jest.fn(),
      }),
    ).rejects.toThrow(/not found/)
    expect(handlerSpy).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(stored.status).toBe('pending')
  })

  it('carries partial-stale failedRecords[] onto the confirmed row', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const failed = [
      { recordId: 'r-2', error: { code: 'stale_version', message: 'x' } },
    ]
    const result = await executePendingActionConfirm({
      action: makeAction(),
      agent: makeAgent(),
      tool: makeTool(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      failedRecords: failed,
    })
    expect(result.ok).toBe(true)
    const firstCallExtra = repo.setStatus.mock.calls[0][3]
    expect(firstCallExtra).toMatchObject({ failedRecords: failed })
  })

  it.each([undefined, false])('keeps mixed batch results confirmed when the handler returns ok=%s', async (ok) => {
    const repo = makeRepoStub(makeAction({ toolName: 'catalog.bulk_update_products' }))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const batchTool = makeTool({
      name: 'catalog.bulk_update_products',
      isBulk: true,
      handler: async () => ({
        ok,
        commandName: 'catalog.products.update',
        records: [
          { recordId: 'p-1', status: 'updated', before: { title: 'A' }, after: { title: 'A*' } },
          { recordId: 'p-2', status: 'updated', before: { title: 'B' }, after: { title: 'B*' } },
          {
            recordId: 'p-3',
            status: 'failed',
            before: { title: 'C' },
            after: null,
            error: { code: 'command_failed', message: 'db constraint' },
          },
        ],
        failedRecordIds: ['p-3'],
      }),
    })
    const result = await executePendingActionConfirm({
      action: makeAction({ toolName: 'catalog.bulk_update_products' }),
      agent: makeAgent(),
      tool: batchTool,
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
    })
    expect(result.ok).toBe(true)
    expect(repo.setStatus.mock.calls.map((call) => call[1])).toEqual([
      'executing',
      'confirmed',
    ])
    const finalExtra = repo.setStatus.mock.calls[1][3] as Record<string, unknown>
    expect(finalExtra.failedRecords).toEqual([
      { recordId: 'p-3', error: { code: 'command_failed', message: 'db constraint' } },
    ])
    expect(repo.current.failedRecords).toEqual([
      { recordId: 'p-3', error: { code: 'command_failed', message: 'db constraint' } },
    ])
    expect(emitEvent).toHaveBeenCalledTimes(1)
    const [, emittedPayload] = emitEvent.mock.calls[0] as [
      'ai.action.confirmed',
      AiActionConfirmedPayload,
    ]
    expect(emittedPayload.failedRecords).toEqual([
      { recordId: 'p-3', error: { code: 'command_failed', message: 'db constraint' } },
    ])
  })

  it('Step 5.18 — partial-stale + handler failure merged into one failedRecords[] list', async () => {
    const repo = makeRepoStub(makeAction({ toolName: 'catalog.bulk_update_products' }))
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const stale = [
      { recordId: 'p-2', error: { code: 'stale_version', message: 'x' } },
    ]
    const batchTool = makeTool({
      name: 'catalog.bulk_update_products',
      handler: async () => ({
        commandName: 'catalog.products.update',
        records: [
          { recordId: 'p-1', status: 'updated', before: { title: 'A' }, after: { title: 'A*' } },
          {
            recordId: 'p-3',
            status: 'failed',
            before: { title: 'C' },
            after: null,
            error: { code: 'command_failed', message: 'db constraint' },
          },
        ],
        failedRecordIds: ['p-3'],
      }),
    })
    const result = await executePendingActionConfirm({
      action: makeAction({ toolName: 'catalog.bulk_update_products' }),
      agent: makeAgent(),
      tool: batchTool,
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
      failedRecords: stale,
    })
    expect(result.ok).toBe(true)
    const finalExtra = repo.setStatus.mock.calls[1][3] as Record<string, unknown>
    const merged = finalExtra.failedRecords as Array<{ recordId: string }>
    expect(merged.map((entry) => entry.recordId).sort()).toEqual(['p-2', 'p-3'])
  })

  it('Step 5.18 — single-record success: row.failedRecords remains null', async () => {
    const repo = makeRepoStub(makeAction())
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const result = await executePendingActionConfirm({
      action: makeAction(),
      agent: makeAgent(),
      tool: makeTool(),
      ctx: makeCtx(),
      repo: repo as unknown as never,
      emitEvent,
    })
    expect(result.ok).toBe(true)
    const finalExtra = repo.setStatus.mock.calls[1][3] as Record<string, unknown>
    expect(finalExtra.failedRecords).toBeNull()
  })
<<<<<<< HEAD
=======

  it('skips finalization and event emit when the row was reconciled out of executing mid-flight', async () => {
    const initial = makeAction()
    const repo = makeRepoStub(initial)
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const reconciledRow = makeAction({
      status: 'failed',
      executionResult: {
        error: { code: 'reconciled_not_applied', message: 'Reconciled' },
        reconciliation: {
          outcome: 'not_applied',
          auditVerified: true,
          reconciledByUserId: 'approver-1',
          reconciledAt: '2026-04-18T10:40:00.000Z',
        },
      },
    })
    repo.setStatus.mockImplementationOnce(async () => makeAction({ status: 'executing' }))
    repo.setStatus.mockImplementationOnce(async () => {
      throw new AiPendingActionStateError('failed', 'confirmed')
    })
    ;(repo as unknown as { getByIdForApprover: jest.Mock }).getByIdForApprover = jest.fn(async () => reconciledRow)

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await executePendingActionConfirm({
        action: initial,
        agent: makeAgent(),
        tool: makeTool(),
        ctx: makeCtx(),
        repo: repo as unknown as never,
        emitEvent,
      })
      expect(result.ok).toBe(false)
      expect(result.action.status).toBe('failed')
      expect(result.executionResult.reconciliation?.outcome).toBe('not_applied')
      expect(emitEvent).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
})
