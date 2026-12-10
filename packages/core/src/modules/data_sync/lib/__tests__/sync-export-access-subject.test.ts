import { resolveDataSyncExportAccessSubject } from '../sync-engine'
import handle from '../../workers/sync-export'
import { withAccessSubject } from '@open-mercato/shared/lib/access/job'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import type { QueuedJob, JobContext } from '@open-mercato/queue'

const scope = { organizationId: 'org-1', tenantId: 'ten-1' }

describe('data sync export access subject', () => {
  test('uses the run owner as principal when the scope carries a user', () => {
    expect(resolveDataSyncExportAccessSubject({ ...scope, userId: 'user-1' })).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'ten-1',
      apiKeyId: null,
      requiredFeatures: [],
      effectiveOrganizationId: 'org-1',
    })
  })

  test('falls back to the data-sync-export system subject without a user', () => {
    expect(resolveDataSyncExportAccessSubject({ ...scope, userId: null })).toEqual({
      kind: 'system',
      tenantId: 'ten-1',
      reason: 'data-sync-export',
    })
  })

  test('a subject carried on the job wins', () => {
    const carried = systemAccessSubject('ten-1', 'custom')
    expect(resolveDataSyncExportAccessSubject({ ...scope, userId: 'user-1' }, carried)).toBe(carried)
  })

  test('the worker forwards the carried subject to the engine', async () => {
    const runExport = jest.fn().mockResolvedValue(undefined)
    const carried = systemAccessSubject('ten-1', 'scheduled')
    const payload = withAccessSubject({ runId: 'run-1', batchSize: 10, scope }, carried)
    const job = { payload } as unknown as QueuedJob<typeof payload>
    const ctx = { resolve: () => ({ runExport }) } as unknown as JobContext & { resolve: <T>(name: string) => T }
    await handle(job, ctx)
    expect(runExport).toHaveBeenCalledWith('run-1', 10, scope, { accessSubject: carried })
  })

  test('the worker forwards null when the job carries no subject', async () => {
    const runExport = jest.fn().mockResolvedValue(undefined)
    const payload = { runId: 'run-1', batchSize: 10, scope }
    const job = { payload } as unknown as QueuedJob<typeof payload>
    const ctx = { resolve: () => ({ runExport }) } as unknown as JobContext & { resolve: <T>(name: string) => T }
    await handle(job, ctx)
    expect(runExport).toHaveBeenCalledWith('run-1', 10, scope, { accessSubject: null })
  })
})
