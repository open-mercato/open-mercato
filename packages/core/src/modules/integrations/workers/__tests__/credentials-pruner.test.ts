/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { IntegrationCredentials } from '../../data/entities'
import { createCredentialsService } from '../../lib/credentials-service'
import {
  INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
  INTEGRATION_CREDENTIALS_PRUNER_WORKER_ID,
  INTEGRATION_CREDENTIALS_TABLE,
  type IntegrationCredentialsPrunerPayload,
} from '../../lib/retention'
import credentialsPrunerHandle, {
  handleIntegrationCredentialsPrunerJob,
  metadata,
} from '../credentials-pruner'

function makeJob(payload: IntegrationCredentialsPrunerPayload = {}): QueuedJob<IntegrationCredentialsPrunerPayload> {
  return {
    id: 'job-cred-prune-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<IntegrationCredentialsPrunerPayload>
}

describe('integrations credentials-pruner worker & credentialsService.deleteById', () => {
  it('exports canonical worker metadata', () => {
    expect(metadata).toEqual({
      queue: INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
      id: INTEGRATION_CREDENTIALS_PRUNER_WORKER_ID,
      concurrency: 1,
    })
  })

  it('runs cleanly even when communication_channels purger is not registered in DI', async () => {
    const execute = jest.fn(async () => ({ affectedRows: 1 }))
    const txEm = { execute } as unknown as EntityManager
    const em = {
      fork: () => em,
      transactional: jest.fn(async <T>(cb: (tx: EntityManager) => Promise<T>) => cb(txEm)),
    } as unknown as EntityManager

    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        return undefined
      }),
    }

    const result = await handleIntegrationCredentialsPrunerJob(makeJob(), ctx, {
      batchSize: 10,
      continuationQueue: null,
      logReport: false,
    })

    expect(result).toMatchObject({
      table: INTEGRATION_CREDENTIALS_TABLE,
      affected: 1,
      batches: 1,
    })
    await expect(credentialsPrunerHandle(makeJob(), ctx)).resolves.toBeUndefined()
  })

  it('delegates to communicationChannelsPurgeOrphanedCredentials when registered in DI', async () => {
    const execute = jest.fn(async () => ({ affectedRows: 0 }))
    const txEm = { execute } as unknown as EntityManager
    const em = {
      fork: () => em,
      transactional: jest.fn(async <T>(cb: (tx: EntityManager) => Promise<T>) => cb(txEm)),
    } as unknown as EntityManager
    const purger = jest.fn(async () => 2)
    const credentialsService = { deleteById: jest.fn() }

    const ctx = {
      jobId: 'job-2',
      attemptNumber: 1,
      queueName: INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'integrationCredentialsService') return credentialsService
        if (name === 'communicationChannelsPurgeOrphanedCredentials') return purger
        return undefined
      }),
    }

    const result = await handleIntegrationCredentialsPrunerJob(makeJob(), ctx, {
      batchSize: 10,
      continuationQueue: null,
      logReport: false,
    })

    expect(result.affected).toBe(2)
    expect(purger).toHaveBeenCalledWith(
      expect.objectContaining({
        em,
        batchSize: 10,
        credentialsService,
      }),
    )
  })

  it('credentialsService.deleteById hard-deletes exact row under lock and refuses __oauth_grant', async () => {
    const nativeDelete = jest.fn(async () => 1)
    const tx = {
      execute: jest.fn(async () => []),
      nativeDelete,
    }
    const em = {
      isInTransaction: () => false,
      transactional: jest.fn(async <T>(cb: (t: unknown) => Promise<T>) => cb(tx)),
    } as unknown as EntityManager

    const service = createCredentialsService(em)
    const scope = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      userId: '33333333-3333-4333-8333-333333333333',
    }

    expect(await service.deleteById('row-1', 'foo__oauth_grant', scope)).toBe(false)
    expect(nativeDelete).not.toHaveBeenCalled()

    expect(await service.deleteById('row-1', 'channel_gmail', scope)).toBe(true)
    expect(nativeDelete).toHaveBeenCalledWith(IntegrationCredentials, {
      id: 'row-1',
      integrationId: 'channel_gmail',
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      userId: scope.userId,
    })
  })
})
