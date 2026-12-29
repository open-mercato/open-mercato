import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { createAgentExternalToolGateway } from '../externalToolGateway'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

describe('externalToolGateway per-tool MCP mutation policy resolution', () => {
  it('allows an overridden direct mutation tool under OM_MCP_MUTATION_MODE=approval, then refuses immediately on live DB revocation', async () => {
    let currentDbMode: 'direct' | 'approval' | 'deny' = 'direct'
    const forkCalls: Array<Record<string, unknown> | undefined> = []

    const em = {
      find: jest.fn(async () => [
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          toolName: 'customers.add_note',
          mutationMode: currentDbMode,
          deletedAt: null,
        },
      ]),
      fork: jest.fn((opts?: Record<string, unknown>) => {
        forkCalls.push(opts)
        return em
      }),
    }

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        return undefined
      },
      hasRegistration: (name: string) => name === 'em',
    } as unknown as AwilixContainer

    const executeToolMock = jest.fn(async (_name, _args, _ctx, opts) => {
      if (opts?.mutationMode === 'direct' && opts?.explicitDirectMode === true) {
        return { success: true, result: { noteId: 'n-1' } }
      }
      return { success: false, errorCode: 'MUTATION_REQUIRES_APPROVAL', error: 'blocked' }
    })

    const tool = {
      name: 'customers.add_note',
      description: 'Add a customer note',
      inputSchema: z.object({ customerId: z.string(), body: z.string() }),
      handler: jest.fn(),
      isMutation: true,
      external: { expose: true, allowMutation: true, subjectArg: 'customerId' },
    }

    const gateway = createAgentExternalToolGateway(container, {
      env: { OM_MCP_MUTATION_MODE: 'approval' },
      loadRun: async () => ({
        id: RUN_ID,
        agentId: 'voice-agent',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        status: 'waiting_external',
        runtime: 'elevenlabs',
        externalRunner: 'elevenlabs',
        externalExpiresAt: new Date(Date.now() + 60_000),
        workflowInstanceId: null,
        parentRunId: null,
      }),
      resolvePrincipal: async () => ({
        userId: USER_ID,
        onBehalfOfUserId: null,
        features: ['customers.notes.manage'],
        isSuperAdmin: false,
      }),
      loadTools: async () => undefined,
      getTool: () => tool as never,
      findStoredCall: async () => null,
      claimCall: async () => 'claimed',
      recordCall: async () => 'written',
      recordAudit: async () => undefined,
      emitProgress: async () => undefined,
      checkRateLimit: async () => ({ allowed: true }),
      executeTool: executeToolMock as never,
    })

    const first = await gateway.execute({
      runId: RUN_ID,
      toolName: 'customers.add_note',
      args: { customerId: 'c-1', body: 'hi' },
      allowedTools: ['customers.add_note'],
      idempotencyKey: 'idem-1',
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID, subject: { entityType: 'customer', id: 'c-1' } },
    })

    expect(first).toEqual({ ok: true, result: { noteId: 'n-1' } })
    expect(executeToolMock).toHaveBeenCalledTimes(1)
    expect(executeToolMock.mock.calls[0][3]).toMatchObject({
      channel: 'external-runtime',
      mutationMode: 'direct',
      explicitDirectMode: true,
    })
    expect(forkCalls).toEqual([{ clear: true }])

    // Revoke in DB to approval without restarting or clearing any cache
    currentDbMode = 'approval'
    const second = await gateway.execute({
      runId: RUN_ID,
      toolName: 'customers.add_note',
      args: { customerId: 'c-1', body: 'hi again' },
      allowedTools: ['customers.add_note'],
      idempotencyKey: 'idem-2',
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID, subject: { entityType: 'customer', id: 'c-1' } },
    })

    expect(second).toMatchObject({ ok: false })
    expect(executeToolMock).toHaveBeenCalledTimes(2)
    expect(executeToolMock.mock.calls[1][3]).toMatchObject({
      channel: 'external-runtime',
      mutationMode: 'approval',
      explicitDirectMode: false,
    })
    expect(forkCalls).toEqual([{ clear: true }, { clear: true }])
  })
})
