import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { isolatedAppInstanceUnavailableReason, startIsolatedAppInstance } from '@open-mercato/core/helpers/integration/appInstance'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createQueue } from '@open-mercato/queue'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import { waitForNotification } from './helpers/recordLocks'

export const integrationMeta = { dependsOnModules: ['record_locks', 'customers', 'notifications'] }

const event = 'record_locks.incoming_changes.available'

test('TC-LOCK-13499: incoming notifications show authorized CRM fields', async ({ request, page }, testInfo) => {
  const unavailable = isolatedAppInstanceUnavailableReason()
  test.skip(Boolean(unavailable), unavailable ?? undefined)
  test.setTimeout(120_000)

  const marker = randomUUID()
  const companyDescription = 'QA company description ' + marker
  const domain = `qa-${marker}.example.test`
  const personName = 'QA Profile'
  const personDescription = 'QA person description ' + marker
  const dealTitle = 'QA deal title ' + marker
  const fixtures = [
    {
      key: 'company', path: '/api/customers/companies', kind: 'customers.company', marker: companyDescription,
      data: { displayName: 'QA Company ' + marker, description: companyDescription, domain },
      fields: [
        { label: 'Description', key: 'entity.description', value: companyDescription },
        { label: 'Domain', key: 'profile.domain', value: domain },
      ],
    },
    {
      key: 'person', path: '/api/customers/people', kind: 'customers.person', marker: personDescription,
      data: { displayName: 'QA Person ' + marker, firstName: personName, lastName: 'Example', description: personDescription },
      fields: [
        { label: 'Description', key: 'entity.description', value: personDescription },
        { label: 'First Name', key: 'profile.firstName', value: personName },
      ],
    },
    {
      key: 'deal', path: '/api/customers/deals', kind: 'customers.deal', marker: dealTitle,
      data: { title: dealTitle, valueAmount: 500 },
      fields: [
        { label: 'Title', key: 'deal.title', value: dealTitle },
        { label: 'Value Amount', key: 'deal.valueAmount', value: '••••' },
      ],
    },
  ]

  const admin = await getAuthToken(request, 'admin')
  const superadmin = await getAuthToken(request, 'superadmin')
  const scope = getTokenContext(admin)
  const queueDir = testInfo.outputPath('events')
  const instance = await startIsolatedAppInstance({ env: { OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1', QUEUE_BASE_DIR: queueDir } })
  const queue = createQueue('events', 'local', { baseDir: queueDir })
  const appRoot = resolveAppRoot()
  const queueRunner = createRequire(path.join(appRoot, 'package.json')).resolve('@open-mercato/core/helpers/integration/queue-runner')
  let roleId: string | null = null
  let userId: string | null = null
  const created: Array<{ path: string; resourceId: string; actionLogId: string }> = []

  try {
    roleId = await createRoleFixture(request, superadmin, { tenantId: scope.tenantId, name: 'RAF-GOVERNED-lock-fields-' + marker })
    await setRoleAclFeatures(request, superadmin, {
      roleId,
      organizations: [scope.organizationId],
      features: ['record_locks.view', 'customers.companies.view', 'customers.people.view', 'customers.deals.view', 'notifications.view'],
    })
    const email = `qa-lock-fields-${marker}@example.test`
    const password = 'QaRecord1!' + marker
    userId = await createUserFixture(request, superadmin, { email, password, organizationId: scope.organizationId, roles: [roleId] })
    const reader = await getAuthToken(request, email, password)

    for (const fixture of fixtures) {
      const response = await apiRequest(request, 'POST', fixture.path, { token: admin, data: fixture.data })
      expect(response.status(), 'Create synthetic ' + fixture.key).toBe(201)
      const body = await readJsonSafe<{ id?: string; entityId?: string; dealId?: string }>(response)
      const resourceId = expectId(body?.id ?? body?.entityId ?? body?.dealId, 'Customer fixture ID')
      const actionLogId = randomUUID()
      created.push({ path: fixture.path, resourceId, actionLogId })
      await queue.enqueue({
        event,
        payload: {
          ...scope, resourceId, resourceKind: fixture.kind, recipientUserIds: [userId], incomingActionLogId: actionLogId,
          changedFields: fixture.fields.map(({ label }) => label).join(', '),
          changedRowsJson: JSON.stringify(fixture.fields.map(({ label, key }) => ({
            field: label, fieldKey: key, current: 'Previous value', incoming: 'Historical value',
          }))),
        },
        options: scope, scopeProvenance: eventScopeProvenanceVersion,
        targetSubscriberIds: ['record_locks:incoming-changes-notification'],
      })
    }

    execFileSync(process.execPath, [queueRunner], {
      timeout: 45_000, encoding: 'utf8', cwd: appRoot,
      env: {
        ...process.env, OM_INTEGRATION_APP_ROOT: appRoot, OM_INTEGRATION_QUEUE_NAME: 'events',
        OM_INTEGRATION_QUEUE_JOB_LIMIT: '100', QUEUE_BASE_DIR: queueDir, OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1',
        AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
      },
    })
    for (const [index, fixture] of fixtures.entries()) {
      const notification = await waitForNotification(request, reader, event, (item) => item.sourceEntityId === created[index].actionLogId)
      expect(notification.bodyVariables?.changedFields).toBe(fixture.fields.map(({ label }) => label).join(', '))
      expect(JSON.parse(notification.bodyVariables?.changedRowsJson ?? '[]')).toEqual(
        fixture.fields.map(({ label, value }) => ({ field: label, current: value, incoming: '-' })),
      )
    }

    await setAuthSessionCookies(page, reader, { baseUrl: instance.baseUrl })
    await page.goto(`${instance.baseUrl}/backend/customers/deals/${created[2].resourceId}`)
    await page.getByRole('button', { name: /notifications/i }).click()
    const panel = page.getByRole('dialog', { name: 'Notifications', exact: true })
    for (const fixture of fixtures) {
      const table = panel.getByRole('table').filter({ hasText: fixture.marker })
      await expect(table).toBeVisible()
      for (const { label, value } of fixture.fields) {
        const row = table.getByRole('row').filter({ has: page.getByRole('cell', { name: label, exact: true }) })
        await expect(row.getByRole('cell').nth(1)).toHaveText('-')
        await expect(row.getByRole('cell').nth(2)).toHaveText(value)
      }
      await table.screenshot({ path: testInfo.outputPath(fixture.key + '-notification-fields.png') })
    }
  } finally {
    try {
      await queue.close()
      await withClient((client) => client.query(
        'delete from notifications where tenant_id=$1 and source_entity_id=any($2::uuid[])',
        [scope.tenantId, created.map(({ actionLogId }) => actionLogId)],
      ))
      for (const { path: fixturePath, resourceId } of created.reverse()) {
        await deleteEntityIfExists(request, admin, fixturePath, resourceId)
      }
      await deleteUserIfExists(request, superadmin, userId)
      await deleteRoleIfExists(request, superadmin, roleId)
    } finally {
      await instance.stop()
    }
  }
})
