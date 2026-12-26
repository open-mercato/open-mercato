import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createPgCredentialHistoryExecutor,
  stripCredentialHistory,
} from '../lib/credentialHistoryCleanup'

export const integrationMeta = {
  description: 'Disposable-tenant credential history cleanup helper, strippedAt list field, and redo 410 refusal',
  dependsOnModules: ['audit_logs', 'auth', 'directory'],
}

type ActionLogListItem = {
  id: string
  commandId: string
  resourceKind: string | null
  resourceId: string | null
  executionState: string
  undoToken: string | null
  strippedAt: string | null
  snapshotBefore: unknown | null
  snapshotAfter: unknown | null
  changes: Record<string, unknown> | null
  context: Record<string, unknown> | null
}

/**
 * TC-AUD-CRED-004: Credential history cleanup helper on a disposable fixture tenant
 * Spec: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md (§4, Integration Coverage)
 *
 * Uses dedicated disposable fixture tenants and synthetic fixture rows only — never
 * touches shared tenants or real credentials.
 */
test.describe('TC-AUD-CRED-004: stripCredentialHistory on disposable fixture tenant', () => {
  test('strips affected kinds in fixture tenant, preserves snapshots, returns 410 on redo, and leaves unaffected kinds and control tenant intact', async ({ request }) => {
    test.setTimeout(90_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID().slice(0, 8)
    const fixturePassword = `FixtureCred004!${stamp}`
    const fixtureEmail = `qa-tc-aud-cred-004-${stamp}@example.test`

    let targetTenantId: string | null = null
    let controlTenantId: string | null = null
    let targetOrgId: string | null = null
    let targetRoleId: string | null = null
    let targetUserId: string | null = null
    const seededLogIds: string[] = []

    try {
      const targetTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA TC-AUD-CRED-004 Target ${stamp}` },
      })
      expect(targetTenantRes.status(), 'POST /api/directory/tenants (target) should return 201').toBe(201)
      targetTenantId = expectId((await readJsonSafe<{ id?: string }>(targetTenantRes))?.id, 'Target tenant id')

      const controlTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA TC-AUD-CRED-004 Control ${stamp}` },
      })
      expect(controlTenantRes.status(), 'POST /api/directory/tenants (control) should return 201').toBe(201)
      controlTenantId = expectId((await readJsonSafe<{ id?: string }>(controlTenantRes))?.id, 'Control tenant id')

      targetOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-AUD-CRED-004 Org ${stamp}`,
        tenantId: targetTenantId,
      })
      targetRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-aud-cred-004-role-${stamp}`,
        tenantId: targetTenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: targetRoleId,
        features: [
          'audit_logs.view_self',
          'audit_logs.view_tenant',
          'audit_logs.undo_self',
          'audit_logs.undo_tenant',
          'audit_logs.redo_self',
          'audit_logs.redo_tenant',
        ],
        organizations: [targetOrgId],
      })
      targetUserId = await createUserFixture(request, superadminToken, {
        email: fixtureEmail,
        password: fixturePassword,
        organizationId: targetOrgId,
        roles: [targetRoleId],
        name: 'QA TC-AUD-CRED-004 Actor',
      })
      const targetToken = await getAuthToken(request, fixtureEmail, fixturePassword)

      const affectedDoneId = randomUUID()
      const affectedUndoneId = randomUUID()
      const unaffectedDoneId = randomUUID()
      const controlTenantAffectedId = randomUUID()
      seededLogIds.push(affectedDoneId, affectedUndoneId, unaffectedDoneId, controlTenantAffectedId)

      const affectedDoneToken = `fixture-tok-done-${stamp}`
      const unaffectedToken = `fixture-tok-safe-${stamp}`
      const controlToken = `fixture-tok-ctrl-${stamp}`

      await withClient(async (client) => {
        const insertSql = `
          insert into action_logs (
            id, tenant_id, organization_id, actor_user_id,
            command_id, action_label, resource_kind, resource_id,
            execution_state, undo_token, command_payload,
            snapshot_before, snapshot_after, changes_json, context_json,
            stripped_at, created_at, updated_at
          ) values (
            $1, $2, $3, $4,
            $5, $6, $7, $8,
            $9, $10, $11::jsonb,
            $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb,
            null, now(), now()
          )
        `
        await client.query(insertSql, [
          affectedDoneId,
          targetTenantId,
          targetOrgId,
          targetUserId,
          'auth.users.update',
          'Fixture staff update',
          'auth.user',
          randomUUID(),
          'done',
          affectedDoneToken,
          JSON.stringify({ __redoInput: { fixtureField: 'synthetic-done' } }),
          JSON.stringify({ name: 'Before Staff' }),
          JSON.stringify({ name: 'After Staff' }),
          JSON.stringify({ name: { from: 'Before Staff', to: 'After Staff' } }),
          JSON.stringify({ source: 'fixture' }),
        ])
        await client.query(insertSql, [
          affectedUndoneId,
          targetTenantId,
          targetOrgId,
          targetUserId,
          'checkout.links.update',
          'Fixture link update',
          'checkout.link',
          randomUUID(),
          'undone',
          null,
          JSON.stringify({ __redoInput: { title: 'Fixture Link' } }),
          JSON.stringify({ title: 'Before Link' }),
          JSON.stringify({ title: 'After Link' }),
          JSON.stringify({ title: { from: 'Before Link', to: 'After Link' } }),
          JSON.stringify({ source: 'fixture' }),
        ])
        await client.query(insertSql, [
          unaffectedDoneId,
          targetTenantId,
          targetOrgId,
          targetUserId,
          'customers.people.update',
          'Fixture person update',
          'customers.person',
          randomUUID(),
          'done',
          unaffectedToken,
          JSON.stringify({ __redoInput: { displayName: 'Fixture Person' } }),
          JSON.stringify({ displayName: 'Before Person' }),
          JSON.stringify({ displayName: 'After Person' }),
          JSON.stringify({ displayName: { from: 'Before Person', to: 'After Person' } }),
          JSON.stringify({ source: 'fixture' }),
        ])
        await client.query(insertSql, [
          controlTenantAffectedId,
          controlTenantId,
          null,
          null,
          'checkout.links.update',
          'Control link update',
          'checkout.link',
          randomUUID(),
          'done',
          controlToken,
          JSON.stringify({ __redoInput: { title: 'Control Link' } }),
          JSON.stringify({ title: 'Control Before' }),
          JSON.stringify({ title: 'Control After' }),
          JSON.stringify({ title: { from: 'Control Before', to: 'Control After' } }),
          JSON.stringify({ source: 'fixture' }),
        ])

        const outcome = await stripCredentialHistory(createPgCredentialHistoryExecutor(client), {
          tenantId: targetTenantId!,
          batchSize: 100,
        })
        expect(outcome.stripped).toBeGreaterThanOrEqual(2)
      })

      const idsParam = [affectedDoneId, affectedUndoneId, unaffectedDoneId].join(',')
      const listRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?ids=${encodeURIComponent(idsParam)}`,
        { token: targetToken },
      )
      expect(listRes.status(), 'GET /api/audit_logs/audit-logs/actions should succeed').toBe(200)
      const listBody = await readJsonSafe<{ items?: ActionLogListItem[] }>(listRes)
      const byId = new Map((listBody?.items ?? []).map((item) => [item.id, item]))

      const affectedDone = byId.get(affectedDoneId)
      expect(affectedDone).toBeDefined()
      expect(affectedDone?.strippedAt).toBeTruthy()
      expect(affectedDone?.undoToken).toBeNull()
      expect(affectedDone?.snapshotBefore).toEqual({ name: 'Before Staff' })
      expect(affectedDone?.snapshotAfter).toEqual({ name: 'After Staff' })

      const affectedUndone = byId.get(affectedUndoneId)
      expect(affectedUndone).toBeDefined()
      expect(affectedUndone?.strippedAt).toBeTruthy()
      expect(affectedUndone?.undoToken).toBeNull()
      expect(affectedUndone?.snapshotBefore).toEqual({ title: 'Before Link' })
      expect(affectedUndone?.snapshotAfter).toEqual({ title: 'After Link' })

      const unaffectedDone = byId.get(unaffectedDoneId)
      expect(unaffectedDone).toBeDefined()
      expect(unaffectedDone?.strippedAt).toBeNull()
      expect(unaffectedDone?.undoToken).toBe(unaffectedToken)

      // Redo of the stripped undone row must return 410 audit_logs.history_stripped
      const redoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/redo', {
        token: targetToken,
        data: { logId: affectedUndoneId },
      })
      expect(redoRes.status(), 'POST /api/audit_logs/audit-logs/actions/redo should return 410 for stripped row').toBe(410)
      expect(await readJsonSafe<{ code?: string; error?: string }>(redoRes)).toMatchObject({
        code: 'audit_logs.history_stripped',
        error: expect.any(String),
      })

      // Undo of the stripped done row must fail
      const undoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: targetToken,
        data: { undoToken: affectedDoneToken },
      })
      expect(undoRes.status(), 'POST /api/audit_logs/audit-logs/actions/undo should refuse stripped row').toBe(400)

      // Control tenant row must be completely untouched
      await withClient(async (client) => {
        const res = await client.query<{
          stripped_at: Date | null
          undo_token: string | null
          command_payload: unknown
        }>(
          'select stripped_at, undo_token, command_payload from action_logs where id = $1',
          [controlTenantAffectedId],
        )
        expect(res.rows[0]?.stripped_at).toBeNull()
        expect(res.rows[0]?.undo_token).toBe(controlToken)
        expect(res.rows[0]?.command_payload).not.toBeNull()
      })
    } finally {
      await withClient(async (client) => {
        if (seededLogIds.length > 0) {
          await client.query('delete from action_logs where id = any($1::uuid[])', [seededLogIds])
        }
        if (targetTenantId) {
          await client.query('delete from action_logs where tenant_id = $1', [targetTenantId])
        }
        if (controlTenantId) {
          await client.query('delete from action_logs where tenant_id = $1', [controlTenantId])
        }
      }).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, targetUserId)
      await deleteRoleIfExists(request, superadminToken, targetRoleId)
      await deleteOrganizationIfExists(request, superadminToken, targetOrgId)
      await deleteEntityIfExists(request, superadminToken, '/api/directory/tenants', targetTenantId)
      await deleteEntityIfExists(request, superadminToken, '/api/directory/tenants', controlTenantId)
    }
  })
})
