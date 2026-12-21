import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
  AI_CHAT_DRAFTS_RETENTION_ENV_VAR,
  ATTACHMENTS_MODULE_ID,
  ATTACHMENTS_RETENTION_WORKER_ID,
  resetAttachmentsRetentionWarningsForTests,
} from '../../lib/retention'
import handle, { handleAttachmentsRetentionPruneJob, metadata } from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-attachments-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('attachments retention-prune worker', () => {
  beforeEach(() => {
    resetAttachmentsRetentionWarningsForTests()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: ATTACHMENTS_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('returns early without touching the container for jobs targeting another module or invalid payloads', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-other',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve,
    }

    expect(await handleAttachmentsRetentionPruneJob(makeJob({ module: 'auth' }), ctx)).toBeNull()
    expect(await handleAttachmentsRetentionPruneJob(makeJob({}), ctx)).toBeNull()
    await handle(makeJob({ module: 'business_rules' }), ctx)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('skips cleanly when aiChatAttachmentReferences is not registered on container.hasRegistration', async () => {
    const execute = jest.fn()
    const forkedEm = { execute } as unknown as EntityManager
    const rawEm = { fork: jest.fn(() => forkedEm) } as unknown as EntityManager
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return rawEm
      throw new Error(`should not resolve ${name}`)
    })
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

    const result = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      {
        jobId: 'job-no-ai',
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        resolve: resolve as <T = unknown>(name: string) => T,
        container: {
          hasRegistration: (name: string) => name !== AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
        },
      },
      { env: {}, logger, continuationQueue: null },
    )

    expect(result).not.toBeNull()
    expect(result?.totalAffected).toBe(0)
    expect(result?.totalScanned).toBe(0)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith('em')
    expect(execute).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('falls back to optional try/catch resolution when hasRegistration is unavailable on ctx', async () => {
    const execute = jest.fn()
    const forkedEm = { execute } as unknown as EntityManager
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return forkedEm
      throw new Error(`Could not resolve '${name}'`)
    })
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

    const result = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      {
        jobId: 'job-shim-no-ai',
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        resolve: resolve as <T = unknown>(name: string) => T,
      },
      { env: {}, logger, continuationQueue: null },
    )

    expect(result?.totalAffected).toBe(0)
    expect(execute).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('resolves both aiChatAttachmentReferences and attachmentService when registered and enabled', async () => {
    const execute = jest.fn(async () => [])
    const forkedEm = { execute } as unknown as EntityManager
    const rawEm = { fork: jest.fn(() => forkedEm) } as unknown as EntityManager
    const filterUnreferenced = jest.fn(async () => [])
    const releaseScoped = jest.fn(async () => undefined)
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return rawEm
      if (name === AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY) return { filterUnreferenced }
      if (name === 'attachmentService') return { releaseScoped }
      throw new Error(`unexpected ${name}`)
    })

    const result = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      {
        jobId: 'job-ok',
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        resolve: resolve as <T = unknown>(name: string) => T,
        hasRegistration: () => true,
      },
      { env: {}, continuationQueue: null, logReport: false },
    )

    expect(result?.totalAffected).toBe(0)
    expect(result?.totalBatches).toBe(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('does not resolve aiChatAttachmentReferences or attachmentService when disabled with 0', async () => {
    const forkedEm = { execute: jest.fn() } as unknown as EntityManager
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return forkedEm
      throw new Error(`should not resolve ${name}`)
    })

    const result = await handleAttachmentsRetentionPruneJob(
      makeJob({ module: ATTACHMENTS_MODULE_ID }),
      {
        jobId: 'job-disabled',
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        resolve: resolve as <T = unknown>(name: string) => T,
      },
      { env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '0' }, continuationQueue: null, logReport: false },
    )

    expect(result?.results[0]?.disabled).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('catches and isolates unexpected errors in the default handler so other modules on the queue are unaffected', async () => {
    await expect(
      handle(makeJob({ module: ATTACHMENTS_MODULE_ID }), {
        jobId: 'job-fail',
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        resolve: () => {
          throw new Error('database unavailable')
        },
      }),
    ).resolves.toBeUndefined()
  })
})
