/**
 * TC-CRM-8869: Optimistic locking on CRM entity role reassignment
 * Issue: https://github.com/open-mercato/open-mercato/issues/8869
 *
 * Self-contained coverage for:
 * - API PUT with stale x-om-ext-optimistic-lock-expected-updated-at returns 409
 *   `optimistic_lock_conflict` without overwriting (both company and person)
 * - API PUT with fresh version succeeds and advances updatedAt
 * - API PUT without the header stays backward compatible
 * - DELETE with an outdated assignment version preserves the newer assignee
 * - Undo/redo safety: fresh undo/redo succeed and advance updatedAt; stale undo
 *   after a later reassignment returns 409 and preserves the newer assignee
 * - Browser UI (two admin contexts) on both company and person detail pages:
 *   stale open dialog sends the initial version, gets 409, surfaces the
 *   unified conflict banner, closes, refreshes the card to show the winner,
 *   and a subsequent edit from the refreshed card succeeds
 */
import { test, expect, type APIRequestContext, type Browser } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createUserFixture,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import {
  expectOperation,
  redoOk,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'staff'] }

const ROLE_TYPES_PATH = '/api/customers/dictionaries/person-company-roles'
const FIXTURE_PASSWORD = 'QaValid1!Pass'

type RoleListItem = {
  id: string
  roleType: string
  userId: string
  updatedAt: string
}

type RoleFixtures = {
  stamp: number
  roleValue: string
  roleLabel: string
  priyaName: string
  martaName: string
  alexName: string
  priyaId: string
  martaId: string
  alexId: string
  adminAToken: string
  adminBToken: string
  adminBUserId: string
  companyId: string
  personId: string
  roleTypeId: string
  userIds: string[]
  staffMemberIds: string[]
}

async function listRoles(request: APIRequestContext, token: string, entityPath: string): Promise<RoleListItem[]> {
  const res = await apiRequest(request, 'GET', entityPath, { token })
  expect(res.status(), await res.text()).toBe(200)
  return ((await readJsonSafe<{ items?: RoleListItem[] }>(res))?.items) ?? []
}

async function createFixtures(request: APIRequestContext): Promise<RoleFixtures> {
  const stamp = Date.now() + Math.floor(Math.random() * 1000)
  const roleValue = `qa_8869_${stamp}`
  const roleLabel = `QA 8869 Role ${stamp}`
  const priyaName = `Priya Nair ${stamp}`
  const martaName = `Marta Lopez ${stamp}`
  const alexName = `Alex Chen ${stamp}`
  const adminBEmail = `qa-8869-adminb-${stamp}@example.com`

  const adminAToken = await getAuthToken(request, 'admin')
  const { organizationId } = getTokenScope(adminAToken)

  const adminBUserId = await createUserFixture(request, adminAToken, {
    email: adminBEmail,
    name: `QA 8869 Admin B ${stamp}`,
    password: FIXTURE_PASSWORD,
    organizationId,
    roles: ['admin'],
  })
  const adminBToken = await getAuthToken(request, adminBEmail, FIXTURE_PASSWORD)

  const roleTypeRes = await apiRequest(request, 'POST', ROLE_TYPES_PATH, {
    token: adminAToken,
    data: { value: roleValue, label: roleLabel },
  })
  expect(roleTypeRes.status(), await roleTypeRes.text()).toBe(201)
  const roleTypeId = expectId((await readJsonSafe<{ id?: string }>(roleTypeRes))?.id, 'role type id')

  const userIds: string[] = []
  const staffMemberIds: string[] = []
  for (const [idx, displayName] of [[0, priyaName], [1, martaName], [2, alexName]] as const) {
    const userId = await createUserFixture(request, adminAToken, {
      email: `qa-8869-member-${stamp}-${idx}@example.com`,
      name: displayName,
      password: FIXTURE_PASSWORD,
      organizationId,
      roles: [],
    })
    userIds.push(userId)
    const staffRes = await apiRequest(request, 'POST', '/api/staff/team-members', {
      token: adminAToken,
      data: { displayName, userId, isActive: true },
    })
    expect(staffRes.status(), await staffRes.text()).toBe(201)
    staffMemberIds.push(expectId((await readJsonSafe<{ id?: string }>(staffRes))?.id, 'staff member id'))
  }
  const [priyaId, martaId, alexId] = userIds

  const companyId = await createCompanyFixture(request, adminAToken, `QA 8869 Co ${stamp}`)
  const personId = await createPersonFixture(request, adminAToken, {
    firstName: 'QA',
    lastName: `8869 Person ${stamp}`,
    displayName: `QA 8869 Person ${stamp}`,
  })

  return {
    stamp,
    roleValue,
    roleLabel,
    priyaName,
    martaName,
    alexName,
    priyaId,
    martaId,
    alexId,
    adminAToken,
    adminBToken,
    adminBUserId,
    companyId,
    personId,
    roleTypeId,
    userIds,
    staffMemberIds,
  }
}

async function cleanupFixtures(request: APIRequestContext, fixtures: Partial<RoleFixtures>): Promise<void> {
  const token = fixtures.adminAToken ?? null
  if (token && fixtures.companyId) {
    const items = await listRoles(request, token, `/api/customers/companies/${fixtures.companyId}/roles`).catch(() => [])
    for (const item of items) {
      await apiRequest(request, 'DELETE', `/api/customers/companies/${fixtures.companyId}/roles?roleId=${item.id}`, { token }).catch(() => {})
    }
  }
  if (token && fixtures.personId) {
    const items = await listRoles(request, token, `/api/customers/people/${fixtures.personId}/roles`).catch(() => [])
    for (const item of items) {
      await apiRequest(request, 'DELETE', `/api/customers/people/${fixtures.personId}/roles?roleId=${item.id}`, { token }).catch(() => {})
    }
  }
  await deleteEntityIfExists(request, token, '/api/customers/people', fixtures.personId ?? null)
  await deleteEntityIfExists(request, token, '/api/customers/companies', fixtures.companyId ?? null)
  for (const staffMemberId of fixtures.staffMemberIds ?? []) {
    await deleteStaffEntityIfExists(request, token, '/api/staff/team-members', staffMemberId)
  }
  for (const userId of fixtures.userIds ?? []) {
    await deleteUserIfExists(request, token, userId)
  }
  await deleteUserIfExists(request, token, fixtures.adminBUserId ?? null)
  if (token && fixtures.roleTypeId) {
    await apiRequest(request, 'DELETE', `${ROLE_TYPES_PATH}/${encodeURIComponent(fixtures.roleTypeId)}`, { token }).catch(() => {})
  }
}

async function assertStaleUiReassign(
  request: APIRequestContext,
  browser: Browser,
  fixtures: RoleFixtures,
  url: string,
  rolesPath: string,
  openRolesButtonName?: RegExp,
): Promise<void> {
  const createRes = await apiRequest(request, 'POST', rolesPath, {
    token: fixtures.adminAToken,
    data: { roleType: fixtures.roleValue, userId: fixtures.priyaId },
  })
  expect(createRes.status(), await createRes.text()).toBe(201)
  const roleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'role id')
  const baseline = (await listRoles(request, fixtures.adminAToken, rolesPath)).find((item) => item.id === roleId)!

  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  try {
    const pageA = await contextA.newPage()
    const pageB = await contextB.newPage()
    await setAuthSessionCookies(pageA, fixtures.adminAToken, { locale: 'en' })
    await setAuthSessionCookies(pageB, fixtures.adminBToken, { locale: 'en' })

    await pageA.goto(url, { waitUntil: 'domcontentloaded' })
    await pageB.goto(url, { waitUntil: 'domcontentloaded' })

    if (openRolesButtonName) {
      const btnA = pageA.getByRole('button', { name: openRolesButtonName })
      const btnB = pageB.getByRole('button', { name: openRolesButtonName })
      await expect(btnA).toBeVisible({ timeout: 30_000 })
      await expect(btnB).toBeVisible({ timeout: 30_000 })
      await btnA.click()
      await btnB.click()
    }

    const cardA = pageA.locator(`[data-role-card="${fixtures.roleValue}"]`)
    const cardB = pageB.locator(`[data-role-card="${fixtures.roleValue}"]`)
    await expect(cardA.getByText(fixtures.priyaName, { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(cardB.getByText(fixtures.priyaName, { exact: true })).toBeVisible({ timeout: 30_000 })

    // Both admins open Change user while Priya holds the role.
    await cardA.getByRole('button', { name: /^Change user$/ }).click()
    const dialogA = pageA.getByRole('dialog', { name: /^Change assignee$/ })
    await expect(dialogA).toBeVisible()

    await cardB.getByRole('button', { name: /^Change user$/ }).click()
    const dialogB = pageB.getByRole('dialog', { name: /^Change assignee$/ })
    await expect(dialogB).toBeVisible()

    // Admin A reassigns Priya -> Marta and saves first.
    await dialogA.getByPlaceholder(/Search by name, e-mail or team/i).fill(fixtures.martaName)
    await dialogA.getByRole('button', { name: new RegExp(fixtures.martaName) }).click()
    await dialogA.getByRole('button', { name: 'Next' }).click()
    await dialogA.getByRole('button', { name: 'Save change' }).click()
    await expect(dialogA).toBeHidden({ timeout: 15_000 })
    await expect(cardA.getByText(fixtures.martaName, { exact: true })).toBeVisible({ timeout: 15_000 })

    // Admin B's stale dialog picks Alex and submits with the initial updatedAt.
    await dialogB.getByPlaceholder(/Search by name, e-mail or team/i).fill(fixtures.alexName)
    await dialogB.getByRole('button', { name: new RegExp(fixtures.alexName) }).click()
    await dialogB.getByRole('button', { name: 'Next' }).click()

    const stalePutResponse = pageB.waitForResponse((res) =>
      res.request().method() === 'PUT' && res.url().includes(rolesPath),
    )
    await dialogB.getByRole('button', { name: 'Save change' }).click()
    const res = await stalePutResponse
    expect(res.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(baseline.updatedAt)
    expect(res.status()).toBe(409)
    expect(await res.json()).toMatchObject({
      error: 'record_modified',
      code: 'optimistic_lock_conflict',
      expectedUpdatedAt: baseline.updatedAt,
    })

    // Unified conflict banner appears, dialog closes, card refreshes to Marta (no overwrite).
    await expect(pageB.getByTestId('record-conflict-banner')).toBeVisible({ timeout: 15_000 })
    await expect(dialogB).toBeHidden({ timeout: 15_000 })
    await expect(cardB.getByText(fixtures.martaName, { exact: true })).toBeVisible({ timeout: 15_000 })
    expect((await listRoles(request, fixtures.adminAToken, rolesPath)).find((item) => item.id === roleId)?.userId).toBe(fixtures.martaId)

    // Reopening Change user on the refreshed card sends the new version and succeeds.
    await cardB.getByRole('button', { name: /^Change user$/ }).click()
    const refreshedDialog = pageB.getByRole('dialog', { name: /^Change assignee$/ })
    await expect(refreshedDialog).toBeVisible()
    await refreshedDialog.getByPlaceholder(/Search by name, e-mail or team/i).fill(fixtures.alexName)
    await refreshedDialog.getByRole('button', { name: new RegExp(fixtures.alexName) }).click()
    await refreshedDialog.getByRole('button', { name: 'Next' }).click()
    const freshPutResponse = pageB.waitForResponse((r) =>
      r.request().method() === 'PUT' && r.url().includes(rolesPath),
    )
    await refreshedDialog.getByRole('button', { name: 'Save change' }).click()
    const freshRes = await freshPutResponse
    expect(freshRes.status()).toBe(200)
    await expect(refreshedDialog).toBeHidden({ timeout: 15_000 })
    await expect(cardB.getByText(fixtures.alexName, { exact: true })).toBeVisible({ timeout: 15_000 })
    expect((await listRoles(request, fixtures.adminAToken, rolesPath)).find((item) => item.id === roleId)?.userId).toBe(fixtures.alexId)
  } finally {
    await contextA.close()
    await contextB.close()
  }
}

test.describe('TC-CRM-8869: Role reassignment optimistic locking', () => {
  test('rejects stale API PUTs, stays backward compatible without header, and protects undo/redo', async ({ request }) => {
    test.slow()
    let fixtures: Partial<RoleFixtures> = {}
    try {
      const f = await createFixtures(request)
      fixtures = f
      const companyRolesPath = `/api/customers/companies/${f.companyId}/roles`
      const personRolesPath = `/api/customers/people/${f.personId}/roles`

      for (const rolesPath of [companyRolesPath, personRolesPath]) {
        const createRes = await apiRequest(request, 'POST', rolesPath, {
          token: f.adminAToken,
          data: { roleType: f.roleValue, userId: f.priyaId },
        })
        expect(createRes.status(), await createRes.text()).toBe(201)
        const roleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'role id')

        const t0 = (await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)!.updatedAt

        const freshRes = await apiRequest(request, 'PUT', `${rolesPath}?roleId=${roleId}`, {
          token: f.adminAToken,
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: t0 },
          data: { userId: f.martaId },
        })
        expect(freshRes.status(), await freshRes.text()).toBe(200)
        const firstOp = expectOperation(freshRes, 'entityRoles.update')
        const afterFirst = (await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)!
        expect(afterFirst.userId).toBe(f.martaId)
        expect(Date.parse(afterFirst.updatedAt)).toBeGreaterThan(Date.parse(t0))

        const staleRes = await apiRequest(request, 'PUT', `${rolesPath}?roleId=${roleId}`, {
          token: f.adminBToken,
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: t0 },
          data: { userId: f.alexId },
        })
        expect(staleRes.status(), await staleRes.text()).toBe(409)
        expect(await staleRes.json()).toEqual({
          error: 'record_modified',
          code: 'optimistic_lock_conflict',
          currentUpdatedAt: afterFirst.updatedAt,
          expectedUpdatedAt: t0,
        })
        expect((await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)?.userId).toBe(f.martaId)

        // Undo restores Priya and advances updatedAt; stale Marta header gets 409.
        const undoLogId = await undoOk(request, f.adminAToken, firstOp.undoToken, 'undo role update')
        const afterUndo = (await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)!
        expect(afterUndo.userId).toBe(f.priyaId)
        expect(Date.parse(afterUndo.updatedAt)).toBeGreaterThan(Date.parse(afterFirst.updatedAt))

        const staleAfterUndo = await apiRequest(request, 'PUT', `${rolesPath}?roleId=${roleId}`, {
          token: f.adminBToken,
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: afterFirst.updatedAt },
          data: { userId: f.alexId },
        })
        expect(staleAfterUndo.status(), await staleAfterUndo.text()).toBe(409)

        // Redo restores Marta and advances updatedAt.
        const redoResult = await redoOk(request, f.adminAToken, undoLogId, 'redo role update')
        const afterRedo = (await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)!
        expect(afterRedo.userId).toBe(f.martaId)
        expect(Date.parse(afterRedo.updatedAt)).toBeGreaterThan(Date.parse(afterUndo.updatedAt))

        // Intervening update blocks stale undo with 409 and preserves the newer assignee.
        const overrideRes = await apiRequest(request, 'PUT', `${rolesPath}?roleId=${roleId}`, {
          token: f.adminBToken,
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: afterRedo.updatedAt },
          data: { userId: f.alexId },
        })
        expect(overrideRes.status(), await overrideRes.text()).toBe(200)
        expect(redoResult.undoToken, 'redo returned undoToken').toBeTruthy()
        const refusedUndo = await undoByToken(request, f.adminAToken, redoResult.undoToken!)
        expect(refusedUndo.status(), await refusedUndo.text()).toBe(409)
        expect((await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)?.userId).toBe(f.alexId)

        // Headerless PUT stays backward compatible.
        const headerlessRes = await apiRequest(request, 'PUT', `${rolesPath}?roleId=${roleId}`, {
          token: f.adminAToken,
          data: { userId: f.priyaId },
        })
        expect(headerlessRes.status(), await headerlessRes.text()).toBe(200)
        const latest = (await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)!
        expect(latest.userId).toBe(f.priyaId)

        const remove = (version: string) => apiRequest(request, 'DELETE',
          `${rolesPath}?roleId=${roleId}&expectedRoleUpdatedAt=${encodeURIComponent(version)}`, { token: f.adminAToken })
        const staleRemove = await remove(afterRedo.updatedAt)
        expect(staleRemove.status(), await staleRemove.text()).toBe(409)
        expect(await staleRemove.json()).toMatchObject({
          code: 'optimistic_lock_conflict', currentUpdatedAt: latest.updatedAt, expectedUpdatedAt: afterRedo.updatedAt,
        })
        expect((await listRoles(request, f.adminAToken, rolesPath)).find((item) => item.id === roleId)?.userId).toBe(f.priyaId)
        const freshRemove = await remove(latest.updatedAt)
        expect(freshRemove.status(), await freshRemove.text()).toBe(200)
        expect((await listRoles(request, f.adminAToken, rolesPath)).some((item) => item.id === roleId)).toBe(false)
      }
    } finally {
      await cleanupFixtures(request, fixtures)
    }
  })

  test('company detail: stale Change assignee dialog gets 409, refreshes card, and retry succeeds', async ({ request, browser }) => {
    test.slow()
    let fixtures: Partial<RoleFixtures> = {}
    try {
      const f = await createFixtures(request)
      fixtures = f
      await assertStaleUiReassign(
        request,
        browser,
        f,
        `/backend/customers/companies-v2/${f.companyId}?tab=people`,
        `/api/customers/companies/${f.companyId}/roles`,
      )
    } finally {
      await cleanupFixtures(request, fixtures)
    }
  })

  test('person detail: stale Change assignee dialog gets 409, refreshes card, and retry succeeds', async ({ request, browser }) => {
    test.slow()
    let fixtures: Partial<RoleFixtures> = {}
    try {
      const f = await createFixtures(request)
      fixtures = f
      await assertStaleUiReassign(
        request,
        browser,
        f,
        `/backend/customers/people-v2/${f.personId}`,
        `/api/customers/people/${f.personId}/roles`,
        /^My roles$/i,
      )
    } finally {
      await cleanupFixtures(request, fixtures)
    }
  })
})
