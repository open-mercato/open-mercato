import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { Migration20261210121000_privacy } from '../migrations/Migration20261210121000_privacy'
import { Migration20261212120000_privacy_subject_indexes } from '../migrations/Migration20261212120000_privacy_subject_indexes'
import { cleanupRun } from '../../data_exit/__integration__/helpers/dataExit'
import type { PrivacyRequestService } from '../lib/requestService'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'data_exit', 'customers'],
}

test.describe.configure({ timeout: 90_000 })

async function withContainer<T>(run: (container: AwilixContainer) => Promise<T>): Promise<T> {
  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const { createRequestContainer } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/di/container')
    >('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()
    try {
      return await run(container)
    } finally {
      await container.dispose()
    }
  })
}

test('TC-PRIVACY-005: retention scrubs expired links while keeping the case and ledger', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const intake = await apiRequest(request, 'POST', '/api/privacy/requests', {
    token,
    headers: { 'Idempotency-Key': randomUUID() },
    data: { requestedRight: 'access_export', controllerReference: randomUUID() },
  })
  expect(intake.status()).toBe(201)
  const { id } = await intake.json() as { id: string }
  const actionId = randomUUID()
  try {
    await withClient(async (client) => {
      await client.query(
        "update privacy_requests set state = 'closed', retention_expires_at = '1999-12-31', source_ip_expires_at = '1999-12-31' where id = $1", [id],
      )
      await client.query(`
        insert into privacy_request_actions
          (id, request_id, attempt_id, tenant_id, organization_id, action, request_version, plan_reference,
           plan_digest, review_token_hash, confirmation_phrase, confirmation_state, expires_at)
        select $1, id, $2, tenant_id, organization_id, 'export', 'seed-version', 'seed-plan',
          'seed-digest', 'seed-token', 'seed-phrase', 'reviewed', '1999-12-31'
        from privacy_requests where id = $3
      `, [actionId, randomUUID(), id])
    })
    await withContainer((container) => {
      const service = container.resolve<PrivacyRequestService>('privacyRequestService')
      return service.runRetentionSweep(new Date('2000-01-01T00:00:00Z'))
    })
    await withClient(async (client) => {
      const retained = await client.query(
        'select state, controller_reference, source_ip_scrubbed_at, evidence_scrubbed_at from privacy_requests where id = $1', [id],
      )
      expect(retained.rows[0]).toMatchObject({
        state: 'closed', controller_reference: null, source_ip_scrubbed_at: expect.any(Date), evidence_scrubbed_at: expect.any(Date),
      })
      const action = await client.query(
        'select confirmation_state, plan_reference, review_token_hash, confirmation_phrase from privacy_request_actions where id = $1', [actionId],
      )
      expect(action.rows[0]).toEqual({
        confirmation_state: 'expired', plan_reference: null, review_token_hash: null, confirmation_phrase: null,
      })
      const events = await client.query('select decision_code from privacy_request_events where request_id = $1', [id])
      expect(events.rows).toEqual(expect.arrayContaining([
        { decision_code: 'request_received' }, { decision_code: 'evidence_scrubbed' },
      ]))
    })
  } finally {
    await withClient(async (client) => {
      await client.query('delete from privacy_request_events where request_id = $1', [id])
      await client.query('delete from privacy_request_actions where id = $1', [actionId])
      await client.query('delete from privacy_requests where id = $1', [id])
    })
  }
})

test('TC-PRIVACY-005: privacy migrations apply and roll back in an isolated schema', async () => {
  await withContainer(async (container) => {
    const em = container.resolve<EntityManager>('em')
    const ledger = new Migration20261210121000_privacy(em.getDriver(), em.config)
    const indexes = new Migration20261212120000_privacy_subject_indexes(em.getDriver(), em.config)
    await withClient(async (client) => {
      const schema = `qa_privacy_${randomUUID().replaceAll('-', '')}`
      await client.query('begin')
      try {
        await client.query(`create schema "${schema}"`)
        await client.query(`set local search_path to "${schema}"`)
        for (const migration of [ledger, indexes]) {
          await migration.up()
          for (const sql of migration.getQueries()) {
            if (typeof sql !== 'string') throw new Error('[internal] Expected SQL migration statement')
            await client.query(sql)
          }
          migration.reset()
        }
        const { rows } = await client.query<{ count: number }>(
          "select count(*)::int as count from pg_indexes where schemaname = $1 and tablename = 'privacy_requests'", [schema],
        )
        expect(rows[0]?.count).toBeGreaterThan(6)
        for (const migration of [indexes, ledger]) {
          await migration.down()
          for (const sql of migration.getQueries()) {
            if (typeof sql !== 'string') throw new Error('[internal] Expected SQL migration statement')
            await client.query(sql)
          }
        }
        const remaining = await client.query('select tablename from pg_tables where schemaname = $1', [schema])
        expect(remaining.rows).toEqual([])
      } finally {
        await client.query('rollback')
      }
    })
  })
})

test('TC-PRIVACY-005: dispatch resumes before and after runner admission and refuses a revoked actor', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenScope(token)
  const ids: string[] = []
  const origins: string[] = []
  let personId: string | null = null
  let revokedRoleId: string | null = null
  let revokedUserId: string | null = null
  try {
    const suffix = randomUUID()
    personId = await createPersonFixture(request, token, {
      firstName: 'Privacy', lastName: suffix, displayName: `Privacy ${suffix}`,
    })
    revokedRoleId = await createRoleFixture(request, token, { name: `qa_privacy_dispatch_${suffix}`, tenantId })
    await setRoleAclFeatures(request, token, {
      roleId: revokedRoleId,
      features: [
        'privacy.requests.view', 'privacy.requests.intake', 'privacy.requests.review',
        'privacy.requests.execute', 'data_exit.subject_export',
      ],
      organizations: [organizationId],
    })
    const email = `qa-privacy-dispatch-${suffix}@example.com`
    const password = `${randomUUID()}Aa1!`
    revokedUserId = await createUserFixture(request, token, {
      email,
      password,
      organizationId,
      roles: [revokedRoleId],
    })
    const operator = await getAuthToken(request, email, password)
    const prepareIntent = async () => {
      const intake = await apiRequest(request, 'POST', '/api/privacy/requests', {
        token: operator, headers: { 'Idempotency-Key': randomUUID() },
        data: { requestedRight: 'access_export', controllerReference: randomUUID() },
      })
      expect(intake.status()).toBe(201)
      const row = await intake.json() as { id: string; updatedAt: string }
      ids.push(row.id)
      const endpoint = `/api/privacy/requests/${row.id}`
      const verified = await apiRequest(request, 'POST', `${endpoint}/verify`, {
        token: operator, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: row.updatedAt },
        data: { subjectRef: { kind: 'customers:person', id: personId }, verificationMethod: 'controller_attestation' },
      })
      expect(verified.status()).toBe(200)
      const { updatedAt } = await verified.json() as { updatedAt: string }
      const preview = await apiRequest(request, 'POST', `${endpoint}/actions/preview`, { token: operator, data: { action: 'export' } })
      expect(preview.status()).toBe(200)
      const { planReference } = await preview.json() as { planReference: string }
      const review = await apiRequest(request, 'POST', `${endpoint}/actions/review`, {
        token: operator, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt }, data: { action: 'export', planReference },
      })
      expect(review.status()).toBe(200)
      const { attemptId } = await review.json() as { attemptId: string }
      const origin = `privacy:${row.id}:${attemptId}`
      origins.push(origin)
      const actionId = await withClient(async (client) => {
        const { rows } = await client.query<{ id: string }>(`
          update privacy_request_actions set confirmation_state = 'dispatching',
            confirmed_at = now(), consumed_at = now(), dispatch_origin_key = $1
          where attempt_id = $2 returning id
        `, [origin, attemptId])
        const id = rows[0].id
        await client.query("update privacy_requests set state = 'dispatching', active_action_id = $1 where id = $2", [id, row.id])
        return id
      })
      return { requestId: row.id, actionId, origin }
    }

    const intent = await prepareIntent()
    await withContainer(async (container) => {
      const service = container.resolve<PrivacyRequestService>('privacyRequestService')
      const first = await service.dispatchActionById(intent.actionId)
      expect(first).toMatchObject({ runId: expect.any(String) })

      const revoked = await prepareIntent()

      await setRoleAclFeatures(request, token, {
        roleId: revokedRoleId!, features: ['privacy.requests.view'], organizations: [organizationId],
      })
      const denied = await apiRequest(request, 'POST', `/api/privacy/requests/${revoked.requestId}/actions/preview`, {
        token: operator, data: { action: 'export' },
      })
      expect(denied.status()).toBe(403)

      await withClient(async (client) => {
        await client.query('begin')
        try {
          await client.query(`
            update privacy_request_actions set confirmation_state = 'dispatching',
              linked_run_id = null, linked_run_status = null, lease_id = null, lease_expires_at = null
            where id = $1
          `, [intent.actionId])
          await client.query(`
            update privacy_requests set state = 'dispatching', active_action_id = $1, linked_run_id = null, linked_run_status = null
            where id = $2
          `, [intent.actionId, intent.requestId])
          await client.query(
            "delete from privacy_request_events where request_id = $1 and decision_code = 'action_admitted'",
            [intent.requestId],
          )
          await client.query('commit')
        } catch (error) {
          await client.query('rollback')
          throw error
        }
      })

      const recovered = await service.dispatchActionById(intent.actionId)
      expect(recovered.runId).toBe(first.runId)
      const runs = await withClient((client) => client.query('select id from data_exit_runs where origin_key = $1', [intent.origin]))
      expect(runs.rows).toEqual([{ id: first.runId }])
      const admissionEvents = await withClient((client) => client.query(
        "select id from privacy_request_events where request_id = $1 and decision_code = 'action_admitted'",
        [intent.requestId],
      ))
      expect(admissionEvents.rowCount).toBe(1)

      const refused = await service.dispatchActionById(revoked.actionId)
      expect(refused).toMatchObject({ runId: null, terminalErrorCode: 'forbidden' })
      const missing = await withClient((client) => client.query('select id from data_exit_runs where origin_key = $1', [revoked.origin]))
      expect(missing.rows).toEqual([])
    })
  } finally {
    const runs = await withClient((client) => client.query<{ id: string }>(
      'select id from data_exit_runs where origin_key = any($1)', [origins],
    ))
    for (const { id } of runs.rows) await cleanupRun(request, token, id)
    await withClient(async (client) => {
      await client.query('delete from privacy_request_events where request_id = any($1::uuid[])', [ids])
      await client.query('delete from privacy_request_actions where request_id = any($1::uuid[])', [ids])
      await client.query('delete from privacy_requests where id = any($1::uuid[])', [ids])
    })
    await deletePersonIfExists(request, token, personId)
    await deleteUserIfExists(request, token, revokedUserId)
    await deleteRoleIfExists(request, token, revokedRoleId)
  }
})
