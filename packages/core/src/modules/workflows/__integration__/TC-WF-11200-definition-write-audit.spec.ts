import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

test('TC-WF-11200 logs every successful definition write', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const payload = buildMinimalDefinitionPayload(Date.now(), `-audit-${randomUUID()}`)
  const id = await createWorkflowDefinitionFixture(request, token, payload)
  const path = `/api/workflows/definitions/${id}`
  let deleted = false

  try {
    const updated = await apiRequest(request, 'PUT', path, { token, data: { enabled: false } })
    expect(updated.status()).toBe(200)
    expect(await readJsonSafe(updated)).toMatchObject({ data: { id, enabled: false } })

    const removed = await apiRequest(request, 'DELETE', path, { token })
    expect(removed.status()).toBe(200)
    deleted = true

    const query = new URLSearchParams({ resourceKind: 'workflows.definition', resourceId: id })
    const auditPath = `/api/audit_logs/audit-logs/actions?${query}`
    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', auditPath, { token })
      const body = await readJsonSafe<{ items: Array<{ commandId: string }> }>(response)
      return body?.items.map((entry) => entry.commandId).sort()
    }).toEqual([
      'workflows.definitions.create',
      'workflows.definitions.delete',
      'workflows.definitions.update',
    ])
  } finally {
    if (!deleted) await deleteWorkflowDefinitionIfExists(request, token, id)
  }
})
