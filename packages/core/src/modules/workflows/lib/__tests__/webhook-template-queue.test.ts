/** @jest-environment node */

const mockEnqueue = jest.fn(async (_payload: unknown, _options?: unknown) => 'queued-webhook-1')
const mockLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: jest.fn(),
}
mockLogger.child.mockImplementation(() => mockLogger)

jest.mock('@open-mercato/shared/lib/logger', () => ({ createLogger: jest.fn(() => mockLogger) }))
jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual<typeof import('@open-mercato/queue')>('@open-mercato/queue'),
  createModuleQueue: jest.fn(() => ({
    enqueue: (payload: unknown, options?: unknown) => mockEnqueue(payload, options),
  })),
}))
jest.mock('../event-logger', () => ({ logWorkflowEvent: jest.fn(async () => undefined) }))

import type { EntityManager } from '@mikro-orm/core'
import '../../events'
import type { WorkflowInstance } from '../../data/entities'
import { enqueueActivity, type ActivityContext } from '../activity-executor'

const context: ActivityContext = {
  workflowInstance: {
    id: 'instance-1',
    definitionId: 'definition-1',
    workflowId: 'legacy-webhook',
    currentStepId: 'step-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  } as WorkflowInstance,
  workflowContext: {
    legacyToken: 'queued-context-token',
    recordId: 'record-1',
    opaque: '{{context.mustRemainFrozen}}',
  },
  transitionId: 'transition-1',
  stepInstanceId: 'step-instance-1',
}

describe('CALL_WEBHOOK template queue boundary', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('validates authored headers before freezing legacy values and defers secret references until dispatch', async () => {
    await enqueueActivity({} as EntityManager, {
      activityId: 'activity-1',
      activityType: 'CALL_WEBHOOK',
      config: {
        url: 'https://example.com/{{context.recordId}}',
        headers: {
          Authorization: 'Bearer {{context.legacyToken}}',
          'X-Api-Key': '{{secret.my_crm.apiKey}}',
          'X-Record': '{{context.recordId}}',
        },
        body: { opaque: '{{context.opaque}}' },
      },
    }, context)

    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({
      activityId: 'activity-1',
      transitionId: 'transition-1',
      activityConfig: {
        url: 'https://example.com/record-1',
        method: 'POST',
        headers: {
          Authorization: 'Bearer queued-context-token',
          'X-Api-Key': '{{secret.my_crm.apiKey}}',
          'X-Record': 'record-1',
        },
        body: { opaque: '{{context.mustRemainFrozen}}' },
      },
      workflowContext: context.workflowContext,
    }), undefined)
  })

  it('rejects literal credentials before creating an async job', async () => {
    await expect(enqueueActivity({} as EntityManager, {
      activityId: 'activity-1',
      activityType: 'CALL_WEBHOOK',
      config: {
        url: 'https://example.com/webhook',
        headers: { Authorization: 'Bearer raw-new-token' },
        legacyHeaderTrusted: true,
      },
    }, context)).rejects.toThrow('cannot store a literal secret')
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('retains strict enqueue-time failure for missing sensitive-header context', async () => {
    await expect(enqueueActivity({} as EntityManager, {
      activityId: 'activity-1',
      activityType: 'CALL_WEBHOOK',
      config: {
        url: 'https://example.com/webhook',
        headers: { Authorization: 'Bearer {{context.missingToken}}' },
      },
    }, { ...context, interpolationMode: 'strict' })).rejects.toThrow('Cannot interpolate')
    expect(mockEnqueue).not.toHaveBeenCalled()
  })
})
