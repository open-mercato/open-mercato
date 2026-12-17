import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { expect, test as base } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'

export const integrationMeta = {
  description: 'In-process ActionLogService.stripForResources strips person and child interaction history idempotently',
  dependsOnModules: ['audit_logs', 'customers'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [async ({}, use) => {
    await bootstrapFromAppRoot(runtimeAppRoot)
    await use(createRequestContainer)
  }, { scope: 'worker', timeout: 150_000 }],
})

type ActionLogListItem = {
  id: string
  commandId: string
  actorUserId: string | null
  tenantId: string | null
  organizationId: string | null
  resourceKind: string | null
  resourceId: string | null
  parentResourceId: string | null
  undoToken: string | null
  strippedAt: string | null
  createdAt: string
}

/**
 * TC-AUD-CRED-005: History strip for erasure (`stripForResources`)
 * Spec: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md (§5, Integration Coverage)
 */
test.describe('TC-AUD-CRED-005: stripForResources strips person and child interaction history', () => {
  test('strips target person and child interaction rows, preserves actor/time, leaves control rows intact, and is idempotent', async ({ request, appRuntime }) => {
    test.setTimeout(90_000)
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(token)
    const stamp = `audcred005${Date.now()}`
    const testStartedAt = new Date(Date.now() - 1_000).toISOString()

    let targetPersonId: string | null = null
    let controlPersonId: string | null = null
    let interactionId: string | null = null

    try {
      targetPersonId = await createPersonFixture(request, token, {
        firstName: `Target${stamp}`,
        lastName: `Person${stamp}`,
        displayName: `Target${stamp} Person${stamp}`,
        primaryEmail: `target.${stamp}@example.test`,
      })

      const interactionRes = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: targetPersonId,
          interactionType: 'note',
          title: `Fixture note ${stamp}`,
          body: `Personal note body ${stamp}`,
          status: 'done',
        },
      })
      expect(interactionRes.status(), 'POST /api/customers/interactions should succeed').toBe(201)
      const interactionBody = await readJsonSafe<{ id?: string; interactionId?: string }>(interactionRes)
      interactionId = expectId(interactionBody?.id ?? interactionBody?.interactionId, 'Interaction id')

      controlPersonId = await createPersonFixture(request, token, {
        firstName: `Control${stamp}`,
        lastName: `Person${stamp}`,
        displayName: `Control${stamp} Person${stamp}`,
        primaryEmail: `control.${stamp}@example.test`,
      })

      const fetchLogs = async (resourceId: string): Promise<ActionLogListItem[]> => {
        const res = await apiRequest(
          request,
          'GET',
          `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(resourceId)}&pageSize=20`,
          { token },
        )
        expect(res.status()).toBe(200)
        const body = await readJsonSafe<{ items?: ActionLogListItem[] }>(res)
        return body?.items ?? []
      }

      const personBefore = await fetchLogs(targetPersonId)
      const interactionBefore = await fetchLogs(interactionId)
      const controlBefore = await fetchLogs(controlPersonId)

      expect(personBefore.length).toBeGreaterThanOrEqual(1)
      expect(interactionBefore.length).toBeGreaterThanOrEqual(1)
      expect(controlBefore.length).toBeGreaterThanOrEqual(1)

      const personBeforeById = new Map(personBefore.map((item) => [item.id, item]))
      const interactionBeforeById = new Map(interactionBefore.map((item) => [item.id, item]))

      const container = await appRuntime()
      const actionLogService = container.resolve('actionLogService') as ActionLogService
      const scope = { tenantId, organizationId }
      const refs = [{ entityType: 'customers:customer_entity', recordId: targetPersonId, organizationId }]

      const firstStrip = await actionLogService.stripForResources(scope, refs)
      expect(firstStrip.pending).toBe(0)
      expect(firstStrip.stripped).toBeGreaterThanOrEqual(2)

      // Second call must be idempotent (strips 0)
      const secondStrip = await actionLogService.stripForResources(scope, refs)
      expect(secondStrip).toEqual({ stripped: 0, pending: 0, pendingRefs: [] })

      const personAfter = await fetchLogs(targetPersonId)
      const interactionAfter = await fetchLogs(interactionId)
      const controlAfter = await fetchLogs(controlPersonId)

      for (const item of personAfter) {
        const prev = personBeforeById.get(item.id)
        expect(item.strippedAt).toBeTruthy()
        expect(item.undoToken).toBeNull()
        expect(item.actorUserId).toBe(userId)
        if (prev) {
          expect(item.createdAt).toBe(prev.createdAt)
        }
      }

      for (const item of interactionAfter) {
        const prev = interactionBeforeById.get(item.id)
        expect(item.strippedAt).toBeTruthy()
        expect(item.undoToken).toBeNull()
        expect(item.actorUserId).toBe(userId)
        if (prev) {
          expect(item.createdAt).toBe(prev.createdAt)
        }
      }

      // Control person rows in the same tenant remain completely unstripped
      expect(controlAfter.length).toBeGreaterThanOrEqual(1)
      for (const item of controlAfter) {
        expect(item.strippedAt).toBeNull()
      }

      const targetIds = [...personBeforeById.keys(), ...interactionBeforeById.keys()]
      const controlIds = controlBefore.map((item) => item.id)
      await withClient(async (client) => {
        const { rows } = await client.query<{ id: string; snapshots_cleared: boolean; stripped: boolean }>(
          `select id, stripped_at is not null as stripped,
                  undo_token is null and command_payload is null and snapshot_before is null
                  and snapshot_after is null and changes_json is null and context_json is null as snapshots_cleared
             from action_logs
            where tenant_id = $1 and id = any($2::uuid[])`,
          [tenantId, [...targetIds, ...controlIds]],
        )
        const byId = new Map(rows.map((row) => [row.id, row]))
        for (const id of targetIds) {
          expect(byId.get(id)).toMatchObject({ stripped: true, snapshots_cleared: true })
        }
        for (const id of controlIds) {
          expect(byId.get(id)).toMatchObject({ stripped: false, snapshots_cleared: false })
        }
      })
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', interactionId)
      await deleteEntityIfExists(request, token, '/api/customers/people', targetPersonId)
      await deleteEntityIfExists(request, token, '/api/customers/people', controlPersonId)
      const cleanupIds = [targetPersonId, controlPersonId, interactionId].filter((id): id is string => Boolean(id))
      if (cleanupIds.length > 0) {
        await withClient(async (client) => {
          await client.query(
            `delete from action_logs
              where tenant_id = $1
                and created_at >= $2
                and (
                  resource_id = any($3::text[])
                  or parent_resource_id = any($3::text[])
                  or related_resource_id = any($3::text[])
                )`,
            [tenantId, testStartedAt, cleanupIds],
          )
        }).catch(() => undefined)
      }
    }
  })
})
