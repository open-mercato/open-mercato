import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { isolatedAppInstanceUnavailableReason, startIsolatedAppInstance, type IsolatedAppInstance } from '@open-mercato/core/helpers/integration/appInstance'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { createQueue } from '@open-mercato/queue'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture, createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getRecordLockSettings, saveRecordLockSettings } from './helpers/recordLocks'

export const integrationMeta = { dependsOnModules: ['record_locks', 'customers', 'notifications'] }

const unavailableReason = isolatedAppInstanceUnavailableReason()
test.skip(Boolean(unavailableReason), unavailableReason ?? '')
test.describe.configure({ mode: 'serial' })

let instance: IsolatedAppInstance
let queueDir: string

test.beforeAll(async ({}, testInfo) => {
  queueDir = testInfo.outputPath(`isolated-events-${randomUUID()}`)
  instance = await startIsolatedAppInstance({ env: { OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1', QUEUE_BASE_DIR: queueDir } })
})

test.afterAll(async () => { await instance?.stop() })

test('canonical row policy gates lock APIs and reauthorizes an already queued delivery after revocation', async ({ request, page }, testInfo) => {
  expect(process.env.DATABASE_URL, 'Use only the managed native environment').toBeTruthy()
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId, userId: adminId } = getTokenScope(adminToken)
  const previousSettings = await getRecordLockSettings(request, superToken)
  const marker = randomUUID()
  const password = `QaLock!${randomUUID()}`
  const email = `qa-lock-raf-${marker}@example.test`
  let roleId: string | null = null
  let userId: string | null = null
  let visibleId: string | null = null
  let hiddenId: string | null = null
  let token: string | null = null
  let lockToken: string | null = null
  const fieldMarker = randomUUID()
  const queue = createQueue('events', 'local', { baseDir: queueDir })
  const fixtureRequest = (method: string, route: string, data?: unknown) => request.fetch(`${instance.baseUrl}${route}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, data,
  })
  const runner = createRequire(path.join(resolveAppRoot(), 'package.json')).resolve('@open-mercato/core/helpers/integration/queue-runner')
  const drain = () => execFileSync(process.execPath, [runner], {
    timeout: 30_000, encoding: 'utf8', cwd: resolveAppRoot(),
    env: { ...process.env, OM_INTEGRATION_APP_ROOT: resolveAppRoot(), OM_INTEGRATION_QUEUE_NAME: 'events',
      OM_INTEGRATION_QUEUE_JOB_LIMIT: '100', QUEUE_BASE_DIR: queueDir, OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1',
      AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false' },
  })
  try {
    await saveRecordLockSettings(request, superToken, { ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['*'] })
    roleId = await createRoleFixture(request, superToken, { tenantId, name: `RAF-GOVERNED-lock-${marker}` })
    await setRoleAclFeatures(request, superToken, {
      roleId, organizations: [organizationId],
      features: ['record_locks.view', 'customers.deals.view', 'notifications.view'],
    })
    userId = await createUserFixture(request, superToken, { email, password, organizationId, roles: [roleId] })
    token = await getAuthToken(request, email, password)
    visibleId = await createDealFixture(request, adminToken, { title: `Lock RAF visible ${marker}`, valueAmount: 500 })
    hiddenId = await createDealFixture(request, adminToken, { title: `Lock RAF hidden ${marker}`, ownerUserId: adminId })
    for (const [resourceId, expected] of [[visibleId, 200], [hiddenId, 404]] as const) {
      const detail = await fixtureRequest('GET', `/api/customers/deals/${resourceId}`)
      expect(detail.status(), 'Canonical target read policy').toBe(expected)
      for (const operation of ['acquire', 'validate']) {
        const response = await fixtureRequest('POST', `/api/record_locks/${operation}`, { resourceKind: 'customers.deal', resourceId })
        const body = await readJsonSafe<{ code?: string; lock?: { token?: string } }>(response)
        expect(response.status(), `${operation} ${JSON.stringify(body)}`).toBe(expected)
        if (operation === 'acquire' && expected === 200) lockToken = body?.lock?.token ?? null
        if (expected === 404) expect(body?.code).toBe('record_not_found')
      }
    }
    await setAuthSessionCookies(page, token, { baseUrl: instance.baseUrl })
    await page.goto(`${instance.baseUrl}/backend/customers/deals/${visibleId}`)
    await expect(page.getByText(`Lock RAF visible ${marker}`, { exact: true }).first()).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('row-provider-readable.png'), fullPage: true })
    await withClient((client) => client.query('update roles set name=$2, updated_at=now() where id=$1 and tenant_id=$3', [roleId, `QA-before-field-revocation-${marker}`, tenantId]))
    const beforeFieldRevocation = await fixtureRequest('GET', `/api/customers/deals/${visibleId}`)
    expect(beforeFieldRevocation.status()).toBe(200)
    const beforeFieldBody = await readJsonSafe<{ deal?: { valueAmount?: string } }>(beforeFieldRevocation)
    const allowedCurrentAmount = beforeFieldBody?.deal?.valueAmount
    expect(Number(allowedCurrentAmount), 'Actual field read is allowed before revocation').toBe(500)
    const fieldQueuedAt = Date.now()
    await queue.enqueue({
      event: 'record_locks.incoming_changes.available',
      payload: {
        tenantId, organizationId, resourceKind: 'customers.deal', resourceId: visibleId,
        recipientUserIds: [userId, adminId], incomingActionLogId: fieldMarker, changedFields: 'Value Amount',
        changedRowsJson: JSON.stringify([{ field: 'Value Amount', fieldKey: 'valueAmount', current: '400', incoming: '500' }]),
      },
      options: { tenantId, organizationId }, scopeProvenance: eventScopeProvenanceVersion,
      targetSubscriberIds: ['record_locks:incoming-changes-notification'],
    }, { delayMs: 2_000 })
    await withClient((client) => client.query('update roles set name=$2, updated_at=now() where id=$1 and tenant_id=$3', [roleId, `RAF-GOVERNED-lock-${marker}`, tenantId]))
    expect(Date.now() - fieldQueuedAt, 'Revoke field visibility before queued delivery').toBeLessThan(2_000)
    await expect.poll(async () => {
      drain()
      return withClient(async (client) => {
        const result = await client.query<{ recipient_user_id: string; body_variables: { changedRowsJson: string } }>(
          'select recipient_user_id, body_variables from notifications where tenant_id=$1 and source_entity_id=$2 order by recipient_user_id', [tenantId, fieldMarker])
        return result.rows.map((row) => ({ recipient: row.recipient_user_id, changes: JSON.parse(row.body_variables.changedRowsJson) }))
      })
    }, { timeout: 45_000, message: 'Actual isolated worker projects each recipient using current field policy' }).toEqual([
      { recipient: adminId, changes: [{ field: 'Value Amount', current: allowedCurrentAmount, incoming: '-' }] },
      { recipient: userId, changes: [{ field: 'Value Amount', current: '••••', incoming: '-' }] },
    ].sort((left, right) => left.recipient.localeCompare(right.recipient)))
    const queuedAt = Date.now()
    await queue.enqueue({
      event: 'record_locks.incoming_changes.available',
      payload: {
        tenantId, organizationId, resourceKind: 'customers.deal', resourceId: visibleId,
        recipientUserIds: [userId, adminId], incomingActionLogId: marker, changedFields: 'Title',
      },
      options: { tenantId, organizationId }, scopeProvenance: eventScopeProvenanceVersion,
      targetSubscriberIds: ['record_locks:incoming-changes-notification'],
    }, { delayMs: 2_000 })
    await withClient(async (client) => {
      const changed = await client.query('update customer_deals set owner_user_id = $2, updated_at = now() where id = $1 and tenant_id = $3 and organization_id = $4',
        [visibleId, adminId, tenantId, organizationId])
      expect(changed.rowCount).toBe(1)
    })
    expect(Date.now() - queuedAt, 'Revoke before the queued job becomes eligible').toBeLessThan(2_000)
    const heartbeat = await fixtureRequest('POST', '/api/record_locks/heartbeat', { resourceKind: 'customers.deal', resourceId: visibleId, token: lockToken })
    expect(heartbeat.status()).toBe(200)
    expect(await readJsonSafe(heartbeat)).toMatchObject({ expiresAt: null })
    const denied = await fixtureRequest('POST', '/api/record_locks/validate', { resourceKind: 'customers.deal', resourceId: visibleId })
    expect(denied.status()).toBe(404)
    await expect.poll(async () => {
      drain()
      return withClient(async (client) => {
        const result = await client.query<{ recipient_user_id: string }>('select recipient_user_id from notifications where tenant_id=$1 and source_entity_id=$2', [tenantId, marker])
        return result.rows.map((row) => row.recipient_user_id).sort()
      })
    }, { timeout: 45_000, message: 'Actual queued worker delivers only to a currently readable recipient' }).toEqual([adminId])
    drain()
    await page.goto(`${instance.baseUrl}/backend/customers/deals/${visibleId}`)
    await expect(page.getByText('Deal not found.', { exact: true })).toBeVisible()
    await expect(page.getByText(`Lock RAF visible ${marker}`, { exact: true })).not.toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('row-provider-revoked.png'), fullPage: true })
  } finally {
    try {
      await queue.close()
      if (instance && token && visibleId && lockToken) await fixtureRequest('POST', '/api/record_locks/release', { resourceKind: 'customers.deal', resourceId: visibleId, token: lockToken, reason: 'cancelled' })
      await withClient((client) => client.query('delete from notifications where tenant_id=$1 and source_entity_id=any($2::uuid[])', [tenantId, [marker, fieldMarker]]))
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', hiddenId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', visibleId)
      await deleteUserIfExists(request, superToken, userId)
      await deleteRoleIfExists(request, superToken, roleId)
    } finally {
      await saveRecordLockSettings(request, superToken, previousSettings)
    }
  }
})

test('conflict and incoming-changes notifications project dotted changesJson keys when a field hook is registered', async ({ request }) => {
  expect(process.env.DATABASE_URL, 'Use only the managed native environment').toBeTruthy()
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenScope(adminToken)
  const previousSettings = await getRecordLockSettings(request, superToken)
  const marker = randomUUID()
  const password = `QaLock!${randomUUID()}`
  const email = `qa-lock-dotted-${marker}@example.test`
  let roleId: string | null = null
  let userId: string | null = null
  let token: string | null = null
  let companyId: string | null = null
  let dealId: string | null = null
  let companyLockToken: string | null = null
  let dealLockToken: string | null = null
  const notificationSourceIds: string[] = []
  const fixtureRequest = (authToken: string, method: string, route: string, data?: unknown) => request.fetch(`${instance.baseUrl}${route}`, {
    method, headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' }, data,
  })
  const runner = createRequire(path.join(resolveAppRoot(), 'package.json')).resolve('@open-mercato/core/helpers/integration/queue-runner')
  const drain = () => execFileSync(process.execPath, [runner], {
    timeout: 30_000, encoding: 'utf8', cwd: resolveAppRoot(),
    env: { ...process.env, OM_INTEGRATION_APP_ROOT: resolveAppRoot(), OM_INTEGRATION_QUEUE_NAME: 'events',
      OM_INTEGRATION_QUEUE_JOB_LIMIT: '100', QUEUE_BASE_DIR: queueDir, OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1',
      AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false' },
  })
  try {
    await saveRecordLockSettings(request, superToken, {
      ...previousSettings,
      enabled: true,
      strategy: 'optimistic',
      notifyOnConflict: true,
      enabledResources: ['*'],
    })
    roleId = await createRoleFixture(request, superToken, { tenantId, name: `RAF-GOVERNED-lock-dotted-${marker}` })
    await setRoleAclFeatures(request, superToken, {
      roleId,
      organizations: [organizationId],
      features: ['record_locks.view', 'customers.companies.view', 'customers.deals.view', 'notifications.view'],
    })
    userId = await createUserFixture(request, superToken, { email, password, organizationId, roles: [roleId] })
    token = await getAuthToken(request, email, password)
    companyId = await createCompanyFixture(request, adminToken, `Lock Dotted Company ${marker}`)
    dealId = await createDealFixture(request, adminToken, { title: `Lock Dotted Deal ${marker}`, valueAmount: 500 })

    // 1. Company conflict: action_logs.changesJson uses dotted `entity.description` and `profile.domain`
    const companyAcquire = await fixtureRequest(token, 'POST', '/api/record_locks/acquire', {
      resourceKind: 'customers.company',
      resourceId: companyId,
    })
    expect(companyAcquire.status()).toBe(200)
    const companyAcquireBody = await readJsonSafe<{ lock?: { token?: string }; latestActionLogId?: string }>(companyAcquire)
    companyLockToken = companyAcquireBody?.lock?.token ?? null
    const companyBaseLogId = companyAcquireBody?.latestActionLogId ?? null
    expect(companyLockToken).toBeTruthy()
    expect(companyBaseLogId).toBeTruthy()

    const companyUpdate = await fixtureRequest(adminToken, 'PUT', '/api/customers/companies', {
      id: companyId,
      description: `Updated description ${marker}`,
      domain: `dotted-${marker.slice(0, 8)}.example.test`,
    })
    expect(companyUpdate.status()).toBe(200)

    const companyValidate = await fixtureRequest(token, 'POST', '/api/record_locks/validate', {
      resourceKind: 'customers.company',
      resourceId: companyId,
      token: companyLockToken,
      baseLogId: companyBaseLogId,
    })
    expect(companyValidate.status()).toBe(200)
    const companyConflict = await readJsonSafe<{ ok?: boolean; code?: string; conflict?: { id?: string; incomingActionLogId?: string } }>(companyValidate)
    expect(companyConflict?.ok).toBe(false)
    expect(companyConflict?.code).toBe('record_lock_conflict')
    const companyConflictId = companyConflict?.conflict?.id ?? null
    expect(companyConflictId).toBeTruthy()
    notificationSourceIds.push(companyConflictId!)
    if (companyConflict?.conflict?.incomingActionLogId) notificationSourceIds.push(companyConflict.conflict.incomingActionLogId)

    await expect.poll(async () => {
      drain()
      return withClient(async (client) => {
        const result = await client.query<{ body_variables: { changedFields?: string } }>(
          'select body_variables from notifications where tenant_id=$1 and source_entity_id=$2 and recipient_user_id=$3',
          [tenantId, companyConflictId, userId],
        )
        return result.rows[0]?.body_variables?.changedFields ?? null
      })
    }, { timeout: 45_000, message: 'Company conflict notification lists dotted entity + profile fields' }).toEqual(
      expect.stringMatching(/(?=.*Description)(?=.*Domain)/),
    )

    // 2. Deal conflict + incoming changes: action_logs.changesJson uses dotted `deal.title` and `deal.valueAmount`
    const dealAcquire = await fixtureRequest(token, 'POST', '/api/record_locks/acquire', {
      resourceKind: 'customers.deal',
      resourceId: dealId,
    })
    expect(dealAcquire.status()).toBe(200)
    const dealAcquireBody = await readJsonSafe<{ lock?: { token?: string }; latestActionLogId?: string }>(dealAcquire)
    dealLockToken = dealAcquireBody?.lock?.token ?? null
    const dealBaseLogId = dealAcquireBody?.latestActionLogId ?? null
    expect(dealLockToken).toBeTruthy()
    expect(dealBaseLogId).toBeTruthy()

    const updatedDealTitle = `Lock Dotted Deal Updated ${marker}`
    const dealUpdate = await fixtureRequest(adminToken, 'PUT', '/api/customers/deals', {
      id: dealId,
      title: updatedDealTitle,
      valueAmount: 750,
    })
    expect(dealUpdate.status()).toBe(200)

    const dealValidate = await fixtureRequest(token, 'POST', '/api/record_locks/validate', {
      resourceKind: 'customers.deal',
      resourceId: dealId,
      token: dealLockToken,
      baseLogId: dealBaseLogId,
    })
    expect(dealValidate.status()).toBe(200)
    const dealConflict = await readJsonSafe<{ ok?: boolean; code?: string; conflict?: { id?: string; incomingActionLogId?: string } }>(dealValidate)
    expect(dealConflict?.ok).toBe(false)
    expect(dealConflict?.code).toBe('record_lock_conflict')
    const dealConflictId = dealConflict?.conflict?.id ?? null
    const dealIncomingActionLogId = dealConflict?.conflict?.incomingActionLogId ?? null
    expect(dealConflictId).toBeTruthy()
    expect(dealIncomingActionLogId).toBeTruthy()
    notificationSourceIds.push(dealConflictId!, dealIncomingActionLogId!)

    await expect.poll(async () => {
      drain()
      return withClient(async (client) => {
        const result = await client.query<{ body_variables: { changedFields?: string } }>(
          'select body_variables from notifications where tenant_id=$1 and source_entity_id=$2 and recipient_user_id=$3',
          [tenantId, dealConflictId, userId],
        )
        return result.rows[0]?.body_variables?.changedFields ?? null
      })
    }, { timeout: 45_000, message: 'Deal conflict notification projects dotted deal.* fields' }).toEqual(
      expect.stringMatching(/(?=.*Title)(?=.*Value Amount)/),
    )

    await expect.poll(async () => {
      drain()
      return withClient(async (client) => {
        const result = await client.query<{ body_variables: { changedRowsJson?: string } }>(
          'select body_variables from notifications where tenant_id=$1 and source_entity_id=$2 and recipient_user_id=$3',
          [tenantId, dealIncomingActionLogId, userId],
        )
        const raw = result.rows[0]?.body_variables?.changedRowsJson
        return raw ? JSON.parse(raw) : null
      })
    }, { timeout: 45_000, message: 'Deal incoming-changes notification keeps Title and masks Value Amount for governed recipient' }).toEqual(
      expect.arrayContaining([
        { field: 'Title', current: updatedDealTitle, incoming: '-' },
        { field: 'Value Amount', current: '••••', incoming: '-' },
      ]),
    )
  } finally {
    try {
      if (instance && token && companyId && companyLockToken) {
        await fixtureRequest(token, 'POST', '/api/record_locks/release', {
          resourceKind: 'customers.company', resourceId: companyId, token: companyLockToken, reason: 'cancelled',
        })
      }
      if (instance && token && dealId && dealLockToken) {
        await fixtureRequest(token, 'POST', '/api/record_locks/release', {
          resourceKind: 'customers.deal', resourceId: dealId, token: dealLockToken, reason: 'cancelled',
        })
      }
      if (notificationSourceIds.length) {
        await withClient((client) => client.query(
          'delete from notifications where tenant_id=$1 and source_entity_id=any($2::uuid[])',
          [tenantId, notificationSourceIds],
        ))
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await deleteUserIfExists(request, superToken, userId)
      await deleteRoleIfExists(request, superToken, roleId)
    } finally {
      await saveRecordLockSettings(request, superToken, previousSettings)
    }
  }
})
