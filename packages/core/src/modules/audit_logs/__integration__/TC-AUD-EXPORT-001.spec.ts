import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Phase 4 value-free export audit evidence for CRUD people CSV exports',
  dependsOnModules: ['audit_logs', 'customers'],
}

type ActionLogItem = {
  id: string
  commandId: string
  actionLabel: string | null
  actorUserId: string | null
  tenantId: string | null
  organizationId: string | null
  resourceKind: string | null
  resourceId: string | null
  undoToken: string | null
  snapshotBefore: unknown | null
  snapshotAfter: unknown | null
  changes: Record<string, unknown> | null
  context: Record<string, unknown> | null
  createdAt: string
}

type ActionLogListResponse = {
  items?: ActionLogItem[]
}

function countCsvDataRows(csv: string): number {
  const rows: string[] = []
  let current = ''
  let inQuotes = false
  for (let index = 0; index < csv.length; index += 1) {
    const ch = csv[index]
    if (ch === '"') {
      if (inQuotes && csv[index + 1] === '"') {
        current += '"'
        index += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && csv[index + 1] === '\n') index += 1
      if (current.length > 0) rows.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.length > 0) rows.push(current)
  return Math.max(0, rows.length - 1)
}

async function listExportActionLogs(
  request: APIRequestContext,
  token: string,
  afterIso: string,
): Promise<ActionLogItem[]> {
  const query = new URLSearchParams({
    resourceKind: 'customers:customer_entity',
    after: afterIso,
    pageSize: '50',
  })
  const response = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${query.toString()}`, { token })
  expect(response.status(), 'GET /api/audit_logs/audit-logs/actions should succeed').toBe(200)
  const payload = await readJsonSafe<ActionLogListResponse>(response)
  return (payload?.items ?? []).filter((item) => item.commandId === 'data.export')
}

/**
 * TC-AUD-EXPORT-001: Value-free export audit evidence
 * Spec: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md (§7, Phase 4)
 */
test.describe('TC-AUD-EXPORT-001: Value-free export audit evidence', () => {
  test('records one data.export entry with exact actor, scope, metadata, and no PII', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(token)
    const stamp = `audexp${Date.now()}`
    const personA = {
      firstName: `Alice${stamp}`,
      lastName: `Exporter${stamp}`,
      displayName: `Alice${stamp} Exporter${stamp}`,
      primaryEmail: `alice.${stamp}@example.test`,
    }
    const personB = {
      firstName: `Bruno${stamp}`,
      lastName: `BreachScope${stamp}`,
      displayName: `Bruno${stamp} BreachScope${stamp}`,
      primaryEmail: `bruno.${stamp}@example.test`,
    }
    const createdPersonIds: string[] = []
    const testStartedAt = new Date(Date.now() - 1_000).toISOString()

    try {
      createdPersonIds.push(await createPersonFixture(request, token, personA))
      createdPersonIds.push(await createPersonFixture(request, token, personB))

      const fullExportStartedAt = new Date(Date.now() - 1_000).toISOString()
      const fullExportResponse = await apiRequest(
        request,
        'GET',
        '/api/customers/people?format=csv&exportScope=full',
        { token },
      )
      expect(fullExportResponse.status(), 'Full CSV export should return 200').toBe(200)
      expect(fullExportResponse.headers()['content-type'] ?? '').toContain('text/csv')
      const fullCsv = await fullExportResponse.text()
      expect(fullCsv).toContain(personA.primaryEmail)
      expect(fullCsv).toContain(personB.primaryEmail)
      const fullCsvRowCount = countCsvDataRows(fullCsv)
      expect(fullCsvRowCount).toBeGreaterThanOrEqual(2)

      const fullEntries = await listExportActionLogs(request, token, fullExportStartedAt)
      expect(fullEntries, 'Full CSV export should write exactly one data.export entry').toHaveLength(1)
      const fullEntry = fullEntries[0]
      expect(fullEntry.commandId).toBe('data.export')
      expect(fullEntry.actorUserId).toBe(userId)
      expect(fullEntry.tenantId).toBe(tenantId)
      expect(fullEntry.organizationId).toBe(organizationId)
      expect(fullEntry.resourceKind).toBe('customers:customer_entity')
      expect(fullEntry.resourceId).toBeNull()
      expect(fullEntry.actionLabel).toBeTruthy()
      expect(fullEntry.undoToken).toBeNull()
      expect(fullEntry.snapshotBefore ?? null).toBeNull()
      expect(fullEntry.snapshotAfter ?? null).toBeNull()
      expect(fullEntry.changes ?? null).toBeNull()
      expect(fullEntry.context).toMatchObject({
        format: 'csv',
        scope: 'full',
        rowCount: fullCsvRowCount,
        filtered: false,
      })

      const fullEntrySerialized = JSON.stringify(fullEntry)
      for (const secret of [
        personA.firstName,
        personA.lastName,
        personA.displayName,
        personA.primaryEmail,
        personB.firstName,
        personB.lastName,
        personB.displayName,
        personB.primaryEmail,
        ...createdPersonIds,
      ]) {
        expect(fullEntrySerialized).not.toContain(secret)
      }

      const filteredExportStartedAt = new Date().toISOString()
      const filteredResponse = await apiRequest(
        request,
        'GET',
        `/api/customers/people?format=csv&search=${encodeURIComponent(personA.primaryEmail)}`,
        { token },
      )
      expect(filteredResponse.status(), 'Filtered CSV export should return 200').toBe(200)
      const filteredCsv = await filteredResponse.text()
      expect(filteredCsv).toContain(personA.primaryEmail)
      expect(filteredCsv).not.toContain(personB.primaryEmail)
      const filteredRowCount = countCsvDataRows(filteredCsv)
      expect(filteredRowCount).toBe(1)

      const allEntries = await listExportActionLogs(request, token, fullExportStartedAt)
      const filteredEntries = allEntries.filter(
        (item) => item.id !== fullEntry.id && Date.parse(item.createdAt) >= Date.parse(filteredExportStartedAt) - 1_000,
      )
      expect(filteredEntries, 'Filtered CSV export should write exactly one additional data.export entry').toHaveLength(1)
      const filteredEntry = filteredEntries[0]
      expect(filteredEntry.actorUserId).toBe(userId)
      expect(filteredEntry.resourceKind).toBe('customers:customer_entity')
      expect(filteredEntry.resourceId).toBeNull()
      expect(filteredEntry.context).toMatchObject({
        format: 'csv',
        scope: 'page',
        rowCount: 1,
        filtered: true,
      })
      const filteredEntrySerialized = JSON.stringify(filteredEntry)
      expect(filteredEntrySerialized).not.toContain(personA.primaryEmail)
      expect(filteredEntrySerialized).not.toContain(personA.displayName)
      expect(filteredEntrySerialized).not.toContain(createdPersonIds[0])
    } finally {
      for (const personId of createdPersonIds) {
        await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      }
      await withClient(async (client) => {
        await client.query(
          "delete from action_logs where tenant_id = $1 and actor_user_id = $2 and command_id = 'data.export' and resource_kind = 'customers:customer_entity' and created_at >= $3",
          [tenantId, userId, testStartedAt],
        )
        if (createdPersonIds.length > 0) {
          await client.query(
            'delete from action_logs where tenant_id = $1 and resource_id = any($2::text[]) and created_at >= $3',
            [tenantId, createdPersonIds, testStartedAt],
          )
        }
      })
    }
  })
})
