import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'

const enqueueMock = jest.fn<Promise<string>, [unknown, unknown?]>()

jest.mock('../../../auth/lib/activeStaffUser', () => ({
  resolveActiveStaffActorId: async (_em: unknown, actorId?: string | null) => actorId?.trim() || null,
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

import {
  executeInvokeAgent,
  type ActivityContext,
} from '../activity-executor'
import type { WorkflowActivityJobInvokeAgent } from '../activity-queue-types'

const ATTACHMENT_ID = '11111111-1111-4111-8111-111111111111'

function makeContext(overrides: Partial<ActivityContext> = {}): ActivityContext {
  return {
    workflowInstance: {
      id: 'instance-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      currentStepId: 'agent_step',
      metadata: { initiatedBy: 'user-1' },
    } as unknown as ActivityContext['workflowInstance'],
    workflowContext: {
      dealId: 'deal-1',
      __files: { attachments: [{ attachmentId: ATTACHMENT_ID }] },
      __internalKey: 'secret',
    },
    stepContext: { stepId: 'agent_step' },
    stepInstanceId: 'step-instance-1',
    userId: 'user-1',
    ...overrides,
  }
}

beforeEach(() => {
  enqueueMock.mockReset().mockResolvedValue('job-1')
})

describe('executeInvokeAgent __files context filtering', () => {
  it('preserves __files while stripping other __* keys on the inline parallel-branch path', async () => {
    const invokeAgentForWorkflow = jest.fn().mockResolvedValue({ kind: 'research', data: { ok: true } })
    const em = {} as EntityManager
    const container = {
      resolve: jest.fn((name: string) => (name === 'agentWorkflowBridge' ? { invokeAgentForWorkflow } : em)),
    } as unknown as AwilixContainer

    await executeInvokeAgent(
      {
        agentId: 'support.file_agent',
        input: {},
        inputFromWorkflowContext: true,
        onResult: { alwaysAsk: true },
      },
      makeContext({ branchInstanceId: 'branch-1' }),
      container,
    )

    expect(invokeAgentForWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          dealId: 'deal-1',
          __files: { attachments: [{ attachmentId: ATTACHMENT_ID }] },
        },
      }),
    )
  })

  it('preserves __files while stripping other __* keys on the queued path', async () => {
    const em = {} as EntityManager
    const container = {
      resolve: jest.fn((name: string) => (name === 'agentWorkflowBridge' ? { invokeAgentForWorkflow: jest.fn() } : em)),
    } as unknown as AwilixContainer

    await executeInvokeAgent(
      {
        agentId: 'support.file_agent',
        input: {},
        inputFromWorkflowContext: true,
        onResult: { alwaysAsk: true },
      },
      makeContext(),
      container,
    )

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [job] = enqueueMock.mock.calls[0] as [WorkflowActivityJobInvokeAgent]
    expect(job.input).toEqual({
      dealId: 'deal-1',
      __files: { attachments: [{ attachmentId: ATTACHMENT_ID }] },
    })
  })
})
