import { z } from 'zod'
import { createContainer, InjectionMode, asValue, type AwilixContainer } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import { getAmbientAuditCorrelation } from '@open-mercato/shared/lib/commands/auditCorrelationScope'
import { executePendingActionConfirm } from '../pending-action-executor'
import type { AiPendingAction } from '../../data/entities'
import type { AiPendingActionRepository } from '../../data/repositories/AiPendingActionRepository'
import type { AiToolDefinition } from '../types'

jest.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => ({ get: () => null }),
}))

function makeAction(overrides: Partial<AiPendingAction> = {}): AiPendingAction {
  return {
    id: 'pa-corr-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    agentId: '__mcp_raw_tool__',
    toolName: 'catalog.update_product',
    status: 'pending',
    fieldDiff: [],
    records: null,
    failedRecords: null,
    sideEffectsSummary: null,
    recordVersion: null,
    attachmentIds: [],
    normalizedInput: { productId: 'p-1' },
    queueMode: 'inline',
    executionResult: null,
    targetEntityType: 'product',
    targetRecordId: 'p-1',
    conversationId: null,
    idempotencyKey: 'idem-corr-1',
    createdByUserId: 'requester-1',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    expiresAt: new Date('2026-12-10T11:00:00.000Z'),
    resolvedAt: null,
    resolvedByUserId: null,
    channel: 'mcp',
    apiKeyId: 'key-1',
    correlationId: 'corr-1',
    ...overrides,
  } as unknown as AiPendingAction
}

function makeTool(overrides: Partial<AiToolDefinition> = {}): AiToolDefinition {
  return {
    name: 'catalog.update_product',
    description: 'Update product',
    inputSchema: z.object({ productId: z.string() }),
    handler: async () => ({ ok: true }),
    isMutation: true,
    ...overrides,
  } as AiToolDefinition
}

function makeRepoStub(initialRow: AiPendingAction) {
  let row = { ...initialRow } as AiPendingAction & Record<string, unknown>
  return {
    setStatus: jest.fn(async (_id: string, nextStatus: string, _scope: unknown, extra?: Record<string, unknown>) => {
      row = { ...row, status: nextStatus as never }
      if (extra && 'executionResult' in extra) row.executionResult = (extra.executionResult ?? null) as never
      if (extra && 'failedRecords' in extra) row.failedRecords = (extra.failedRecords ?? null) as never
      if (extra && 'resolvedByUserId' in extra) row.resolvedByUserId = extra.resolvedByUserId as never
      return row as AiPendingAction
    }),
    getById: jest.fn(async () => row),
  }
}

function makeCtx(extraContainer: Record<string, unknown> = {}) {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue({}),
    eventBus: asValue({ emitEvent: async () => {} }),
    ...Object.fromEntries(Object.entries(extraContainer).map(([k, v]) => [k, asValue(v)])),
  })
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'approver-1',
    userFeatures: ['ai_assistant.view'],
    isSuperAdmin: false,
    container: container as unknown as AwilixContainer,
  }
}

describe('executePendingActionConfirm audit correlation', () => {
  it('propagates correlation fields into ambient scope during handler execution and cleans up afterwards', async () => {
    let observedAmbient: Record<string, string> | null = null
    const action = makeAction()
    const result = await executePendingActionConfirm({
      action,
      agent: null,
      tool: makeTool({
        handler: async () => {
          observedAmbient = getAmbientAuditCorrelation()
          return { ok: true }
        },
      }),
      ctx: makeCtx(),
      repo: makeRepoStub(action) as unknown as AiPendingActionRepository,
      emitEvent: jest.fn().mockResolvedValue(undefined),
    })

    expect(result.ok).toBe(true)
    expect(observedAmbient).toEqual({
      correlationId: 'corr-1',
      apiKeyId: 'key-1',
      pendingActionId: 'pa-corr-1',
      requestedByUserId: 'requester-1',
      channel: 'mcp',
    })
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('omits null and whitespace-only correlation fields from ambient scope', async () => {
    let observedAmbient: Record<string, string> | null = null
    const action = makeAction({
      correlationId: null,
      apiKeyId: '   ',
      channel: 'agent',
    })
    const result = await executePendingActionConfirm({
      action,
      agent: null,
      tool: makeTool({
        handler: async () => {
          observedAmbient = getAmbientAuditCorrelation()
          return { ok: true }
        },
      }),
      ctx: makeCtx(),
      repo: makeRepoStub(action) as unknown as AiPendingActionRepository,
      emitEvent: jest.fn().mockResolvedValue(undefined),
    })

    expect(result.ok).toBe(true)
    expect(observedAmbient).toEqual({
      pendingActionId: 'pa-corr-1',
      requestedByUserId: 'requester-1',
      channel: 'agent',
    })
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('cleans up ambient scope when the handler throws', async () => {
    const action = makeAction()
    const result = await executePendingActionConfirm({
      action,
      agent: null,
      tool: makeTool({
        handler: async () => {
          expect(getAmbientAuditCorrelation()).not.toBeNull()
          throw new Error('handler failed')
        },
      }),
      ctx: makeCtx(),
      repo: makeRepoStub(action) as unknown as AiPendingActionRepository,
      emitEvent: jest.fn().mockResolvedValue(undefined),
    })

    expect(result.ok).toBe(false)
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('persists ambient correlation into action_logs via CommandBus without overwriting explicit ctx.auditCorrelation', async () => {
    const logMock = jest.fn(async () => ({ id: 'action-log-1' }))
    const commandId = 'test.pending_action.audit_correlation'
    registerCommand({
      id: commandId,
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({ actionLabel: 'Update', resourceKind: 'catalog.product', resourceId: 'p-1' })),
    })

    const ctx = makeCtx({ actionLogService: { log: logMock } })
    const action = makeAction()
    const result = await executePendingActionConfirm({
      action,
      agent: null,
      tool: makeTool({
        handler: async (_input, handlerCtx) => {
          await new CommandBus().execute(commandId, {
            input: {},
            ctx: {
              container: handlerCtx.container,
              auth: { sub: handlerCtx.userId ?? 'approver-1', tenantId: 'tenant-1', orgId: 'org-1' },
              organizationScope: null,
              selectedOrganizationId: 'org-1',
              organizationIds: ['org-1'],
              auditCorrelation: { correlationId: 'explicit-corr' },
            },
          })
          return { ok: true }
        },
      }),
      ctx,
      repo: makeRepoStub(action) as unknown as AiPendingActionRepository,
      emitEvent: jest.fn().mockResolvedValue(undefined),
    })

    expect(result.ok).toBe(true)
    expect(logMock).toHaveBeenCalledTimes(1)
    const logged = (logMock.mock.calls[0] as unknown[])[0] as { context?: { correlation?: Record<string, string> } }
    expect(logged.context?.correlation).toEqual({
      correlationId: 'explicit-corr',
      apiKeyId: 'key-1',
      pendingActionId: 'pa-corr-1',
      requestedByUserId: 'requester-1',
      channel: 'mcp',
    })
  })
})
