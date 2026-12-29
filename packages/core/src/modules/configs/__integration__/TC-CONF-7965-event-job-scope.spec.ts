import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createModuleQueue } from '@open-mercato/queue'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import { cleanupTestJobs, createInspectorUser, uniqueMarker } from './helpers/queueStatusFixtures'

export const integrationMeta = { dependsOnModules: ['audit_logs', 'events'] }

const INSPECTOR_PATH = '/api/configs/queues-status/jobs'

type InspectorResponse = { jobs: Array<{ id: string; tenantId: string | null; organizationId: string | null }> }

test('reads verified event scope and withholds inconsistent events in direct inspection (#7965)', async ({ request }) => {
  const inspector = await createInspectorUser(request, 'tc-conf-011-events')
  const queue = createModuleQueue<Record<string, unknown>>('events')
  const jobType = uniqueMarker('tc-conf-event')
  const scope = { tenantId: inspector.tenantId, organizationId: inspector.organizationId }
  const envelope = {
    event: 'fixture.record.updated', options: scope, scopeProvenance: eventScopeProvenanceVersion,
    tenantId: inspector.tenantId, jobType,
  }
  try {
    const own = await queue.enqueue({ ...envelope, payload: scope }, { delayMs: 600_000 })
    const conflicting = await queue.enqueue({ ...envelope, payload: { tenantId: randomUUID() } }, { delayMs: 600_000 })
    const read = async (id: string) => {
      const response = await apiRequest(request, 'GET', `${INSPECTOR_PATH}?queue=events&id=${encodeURIComponent(id)}`, { token: inspector.token })
      expect(response.status()).toBe(200)
      return (await readJsonSafe<InspectorResponse>(response))?.jobs
    }

    expect(await read(own)).toEqual([expect.objectContaining({ id: own, ...scope })])
    expect(await read(conflicting)).toEqual([])
  } finally {
    try {
      await cleanupTestJobs(queue, [inspector.tenantId], [jobType])
    } finally {
      await inspector.cleanup()
    }
  }
})
