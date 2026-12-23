import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AI_ASSISTANT_MODULE_ID,
  AI_ASSISTANT_RETENTION_WORKER_ID,
  pruneAiAssistantOperationalData,
} from '../../lib/retention'
import handle, { handleAiAssistantRetentionPruneJob, metadata } from '../retention-prune'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
  recordTelemetryMetric: jest.fn(),
  withTelemetrySpan: jest.fn(async (_name: string, fn: (span: { setAttributes: jest.Mock }) => Promise<unknown>) =>
    fn({ setAttributes: jest.fn() }),
  ),
}))

jest.mock('../../lib/retention', () => {
  const actual = jest.requireActual('../../lib/retention')
  return {
    ...actual,
    pruneAiAssistantOperationalData: jest.fn(),
  }
})

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-ai-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('ai_assistant retention-prune worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: AI_ASSISTANT_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('ignores jobs targeting another module without resolving em', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve,
    }

    const res = await handleAiAssistantRetentionPruneJob(makeJob({ module: 'webhooks' }), ctx)
    await handle(makeJob({ module: 'webhooks' }), ctx)

    expect(res).toBeNull()
    expect(resolve).not.toHaveBeenCalled()
    expect(pruneAiAssistantOperationalData).not.toHaveBeenCalled()
  })

  it('forks em and delegates to pruneAiAssistantOperationalData for module ai_assistant', async () => {
    const forkedEm = { id: 'forked-em' } as unknown as EntityManager
    const rootEm = { fork: jest.fn(() => forkedEm) } as unknown as EntityManager
    const mockResult = {
      moduleId: AI_ASSISTANT_MODULE_ID,
      results: [],
      errors: [],
      totalAffected: 5,
      totalScanned: 5,
      totalBatches: 1,
      durationMs: 12,
      hasMore: false,
      continuationQueued: false,
    }
    jest.mocked(pruneAiAssistantOperationalData).mockResolvedValueOnce(mockResult)

    const ctx = {
      jobId: 'job-2',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn((name: string) => {
        if (name === 'em') return rootEm
        throw new Error(`unexpected resolve(${name})`)
      }),
    }

    const result = await handleAiAssistantRetentionPruneJob(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      ctx,
      { batchSize: 100 },
    )

    expect(result).toBe(mockResult)
    expect(rootEm.fork).toHaveBeenCalledTimes(1)
    expect(pruneAiAssistantOperationalData).toHaveBeenCalledWith(
      expect.objectContaining({
        em: forkedEm,
        batchSize: 100,
      }),
    )
  })

  it('isolates unexpected failures in default handle and reports telemetry error', async () => {
    const failure = new Error('db connection lost')
    jest.mocked(pruneAiAssistantOperationalData).mockRejectedValueOnce(failure)

    const ctx = {
      jobId: 'job-3',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn(() => ({ fork: () => ({}) })),
    }

    await expect(
      handle(makeJob({ module: AI_ASSISTANT_MODULE_ID }), ctx),
    ).resolves.toBeUndefined()

    expect(reportTelemetryError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        module: AI_ASSISTANT_MODULE_ID,
        code: 'ai_assistant.retention_prune_failed',
      }),
    )
  })
})
