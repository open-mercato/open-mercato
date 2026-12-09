const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

import type { QueuedJob } from '@open-mercato/queue'
import handle, { metadata } from '../contacts-import-retention'
import { CONTACTS_IMPORT_RETENTION_QUEUE } from '../../lib/contacts-import-queue'
import { createFakeEm, normalizeSql } from '../../lib/__tests__/fake-kysely-em'
import { contactsImportErrorFallback } from '../../lib/contacts-import-messages'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_USER = '99999999-9999-4999-8999-999999999999'

function job(payload: unknown): QueuedJob<unknown> {
  return { id: 'job', payload, createdAt: new Date().toISOString() }
}

function createContext(services: Record<string, unknown>) {
  return {
    jobId: 'job',
    attemptNumber: 1,
    queueName: CONTACTS_IMPORT_RETENTION_QUEUE,
    resolve: <T,>(name: string): T => {
      if (name in services) return services[name] as T
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  }
}

describe('contacts-import-retention worker', () => {
  beforeEach(() => {
    reportErrorMock.mockReset()
  })

  it('runs on its own module queue', () => {
    expect(metadata).toEqual({
      queue: 'channel-ms365-contacts-import-retention',
      id: 'channel_ms365:contacts-import-retention',
      concurrency: 1,
    })
  })

  it('skips a payload without a valid organization scope', async () => {
    const { em, queries } = createFakeEm()
    await handle(job({ tenantId: TENANT_ID }), createContext({ em }))
    expect(queries).toHaveLength(0)
  })

  it('reconciles other users stale rows, closes their jobs, then purges, all scoped to the payload organization', async () => {
    const { em, queries } = createFakeEm((query) => {
      const text = normalizeSql(query.sql)
      if (text.includes('as stale')) {
        return [{
          id: 'stale',
          user_id: OTHER_USER,
          status: 'queued',
          progress_job_id: 'job-stale',
          cancel_requested_at: null,
          stale: true,
        }]
      }
      if (text.includes("'abandoned'")) return [{ status: 'failed', progress_job_id: 'job-stale' }]
      return []
    })
    const progressService = {
      getJob: jest.fn(async () => ({ status: 'pending', cancelRequestedAt: null })),
      failJob: jest.fn(async () => ({})),
      markCancelled: jest.fn(async () => ({})),
    }

    await handle(
      job({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, _idempotencyKey: 'scheduler-x-1' }),
      createContext({ em, progressService }),
    )

    expect(normalizeSql(queries[0].sql)).toContain('as stale')
    expect(normalizeSql(queries[1].sql)).toContain('request_items = null')
    expect(normalizeSql(queries[2].sql)).toContain('delete from channel_ms365_contact_imports')
    expect(normalizeSql(queries[3].sql)).toContain('delete from channel_ms365_contact_import_links')
    for (const query of queries) {
      expect(query.parameters).toContain(TENANT_ID)
      expect(query.parameters).toContain(ORGANIZATION_ID)
    }
    expect(progressService.failJob).toHaveBeenCalledWith('job-stale', { errorMessage: contactsImportErrorFallback('abandoned') }, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      userId: OTHER_USER,
    })
  })

  it('still purges when the progress service is not registered', async () => {
    const { em, queries } = createFakeEm(() => [])

    await handle(job({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }), createContext({ em }))

    expect(queries).toHaveLength(3)
  })

  it('reports and rethrows database failures so the queue records them', async () => {
    const { em } = createFakeEm(() => {
      throw new Error('database down')
    })

    await expect(handle(job({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }), createContext({ em })))
      .rejects.toThrow('database down')
    expect(reportErrorMock).toHaveBeenCalledWith(expect.any(Error), {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_retention_failed',
    })
  })
})
