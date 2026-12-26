import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityByPathIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

export const integrationMeta = { dependsOnModules: ['staff', 'customers', 'auth'] }

/**
 * TC-TT-038 — Time-project list, export, cache, and edit screen gate rate, currency,
 * and budget fields on `staff.timesheets.rates.view` (#13890).
 *
 * Self-contained: creates a customer, two rated/budgeted projects, narrow roles/users,
 * and a team-member assignment; cleans every fixture up in `finally`.
 */

const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const MEMBERS_PATH = '/api/staff/team-members'

const VIEW_FEATURE = 'staff.timesheets.projects.view'
const MANAGE_FEATURE = 'staff.timesheets.projects.manage'
const RATES_FEATURE = 'staff.timesheets.rates.view'

const MEMBER_RATE = 345.5
const MEMBER_BUDGET = 18500
const MEMBER_WARN_AT = 75
const FOREIGN_RATE = 412.25
const FOREIGN_BUDGET = 120

const FORBIDDEN_TOP_LEVEL_KEYS = [
  'hourly_rate',
  'hourlyRate',
  'hourly_rate_exact',
  'hourlyRateExact',
  'currency_code',
  'currencyCode',
  'budget_kind',
  'budgetKind',
  'budget_value',
  'budgetValue',
] as const

const FORBIDDEN_ENRICHMENT_KEYS = [
  'budget',
  'hourlyRate',
  'hourlyRateExact',
  'cost',
  'costExact',
] as const

type ProjectRow = Record<string, unknown> & {
  id: string
  name?: string
  code?: string
  updated_at?: string | null
  updatedAt?: string | null
  _staff?: Record<string, unknown>
}
type ProjectListResponse = { items: ProjectRow[]; total: number }

async function listProjects(
  request: APIRequestContext,
  token: string,
  params: Record<string, string>,
): Promise<ProjectListResponse> {
  const response = await apiRequest(request, 'GET', `${PROJECTS_PATH}?${new URLSearchParams(params)}`, { token })
  expect(response.status(), `GET ${PROJECTS_PATH} should succeed`).toBe(200)
  const body = await readJsonSafe<ProjectListResponse>(response)
  if (!body) throw new Error('[internal] Expected a project list response')
  return body
}

async function expectGrants(
  request: APIRequestContext,
  token: string,
  checked: string[],
  expected: string[],
): Promise<void> {
  const response = await apiRequest(request, 'POST', '/api/auth/feature-check', {
    token,
    data: { features: checked },
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ granted: string[] }>(response)
  expect(body?.granted.slice().sort()).toEqual(expected.slice().sort())
}

function assertMoneyOmitted(item: ProjectRow, forbiddenSnippets: string[] = []): void {
  for (const key of FORBIDDEN_TOP_LEVEL_KEYS) {
    expect(item, `item must not expose ${key}`).not.toHaveProperty(key)
  }
  const staff = item._staff
  if (staff) {
    for (const key of FORBIDDEN_ENRICHMENT_KEYS) {
      expect(staff, `item._staff must not expose ${key}`).not.toHaveProperty(key)
    }
  }
  const serialized = JSON.stringify(item)
  for (const snippet of forbiddenSnippets) {
    expect(serialized, `serialized item must not leak ${snippet}`).not.toContain(snippet)
  }
}

function assertAuthorizedMoney(
  item: ProjectRow,
  expected: { name: string; rate: number; currency: string; budgetKind: string; budgetValue: number; warnAt: number },
): void {
  expect(item.name).toBe(expected.name)
  expect(Number(item.hourly_rate ?? item.hourlyRate)).toBe(expected.rate)
  expect(item.currency_code ?? item.currencyCode).toBe(expected.currency)
  expect(item.budget_kind ?? item.budgetKind).toBe(expected.budgetKind)
  expect(Number(item.budget_value ?? item.budgetValue)).toBe(expected.budgetValue)
  expect(Number(item.budget_warn_at_percent ?? item.budgetWarnAtPercent)).toBe(expected.warnAt)
  expect(item._staff).toMatchObject({
    hourlyRate: expected.rate,
    budget: {
      kind: expected.budgetKind,
      value: expected.budgetValue,
      warnAtPercent: expected.warnAt,
    },
  })
}

test('TC-TT-038: time-project API, exports, cache, and edit screen gate rate, currency, and budget on rates.view', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000)

  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const stamp = randomUUID().slice(0, 8)
  const password = `QA-${randomUUID()}!aA1`

  const memberProjectName = `QATT38 Member ${stamp}`
  const renamedProjectName = `QATT38 Renamed ${stamp}`
  const tamperedProjectName = `QATT38 Tampered ${stamp}`
  const foreignProjectName = `QATT38 Foreign ${stamp}`

  const fixtures: Array<{ path: string; id: string }> = []
  const userIds: string[] = []
  const roleIds: string[] = []
  let customer: TestCustomerFixture | null = null

  async function createRecord(path: string, data: Record<string, unknown>): Promise<string> {
    const response = await apiRequest(request, 'POST', path, { token: adminToken, data })
    expect(response.status(), `POST ${path} should create a fixture`).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `POST ${path} should return an id`)
    fixtures.push({ path, id })
    return id
  }

  await withCredentialIsolatedRequest(async (provisionRequest) => {
    const superadminToken = await getAuthToken(provisionRequest, 'superadmin')

    async function createScopedUser(
      label: string,
      features: string[],
    ): Promise<{ roleId: string; userId: string; email: string; token: string }> {
      const roleId = await createRoleFixture(provisionRequest, superadminToken, {
        name: `qa-tt-038-${label}-${stamp}`,
        tenantId,
      })
      roleIds.push(roleId)
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId,
        features,
        organizations: [organizationId],
      })
      const email = `qa-tt-038-${label}-${stamp}@example.com`
      const userId = await createUserFixture(provisionRequest, superadminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
        name: `QATT38 ${label} ${stamp}`,
      })
      userIds.push(userId)
      const token = await getAuthToken(provisionRequest, email, password)
      return { roleId, userId, email, token }
    }

    try {
      customer = await createTestCustomer(request, adminToken, { displayName: `QATT38 Customer ${stamp}` })

      const memberProjectId = await createRecord(PROJECTS_PATH, {
        name: memberProjectName,
        code: `Q38M-${stamp}`,
        customerId: customer.id,
        status: 'active',
        hourlyRate: MEMBER_RATE,
        currencyCode: 'EUR',
        billableByDefault: true,
        budgetKind: 'amount',
        budgetValue: MEMBER_BUDGET,
        budgetWarnAtPercent: MEMBER_WARN_AT,
      })

      const foreignProjectId = await createRecord(PROJECTS_PATH, {
        name: foreignProjectName,
        code: `Q38F-${stamp}`,
        customerId: customer.id,
        status: 'active',
        hourlyRate: FOREIGN_RATE,
        currencyCode: 'EUR',
        billableByDefault: true,
        budgetKind: 'hours',
        budgetValue: FOREIGN_BUDGET,
        budgetWarnAtPercent: 80,
      })

      const viewerNoRates = await createScopedUser('viewer-no-rates', [VIEW_FEATURE])
      const managerNoRates = await createScopedUser('manager-no-rates', [VIEW_FEATURE, MANAGE_FEATURE])
      const viewerWithRates = await createScopedUser('viewer-with-rates', [VIEW_FEATURE, MANAGE_FEATURE, RATES_FEATURE])

      const viewerStaffMemberId = await createRecord(MEMBERS_PATH, {
        displayName: `QATT38 Viewer Member ${stamp}`,
        userId: viewerNoRates.userId,
        isActive: true,
      })
      const assignmentResponse = await apiRequest(request, 'POST', `${PROJECTS_PATH}/${memberProjectId}/employees`, {
        token: adminToken,
        data: {
          staffMemberId: viewerStaffMemberId,
          status: 'active',
          assignedStartDate: '2020-01-01',
        },
      })
      expect(assignmentResponse.ok(), 'Viewer should be assigned to memberProject').toBe(true)
      const assignmentId = (await readJsonSafe<{ id?: string }>(assignmentResponse))?.id
      if (assignmentId) fixtures.push({ path: `${PROJECTS_PATH}/${memberProjectId}/employees`, id: assignmentId })

      const allCheckedFeatures = [VIEW_FEATURE, MANAGE_FEATURE, RATES_FEATURE]
      await expectGrants(request, viewerNoRates.token, allCheckedFeatures, [VIEW_FEATURE])
      await expectGrants(request, managerNoRates.token, allCheckedFeatures, [VIEW_FEATURE, MANAGE_FEATURE])
      await expectGrants(request, viewerWithRates.token, allCheckedFeatures, allCheckedFeatures)

      // 1. Authorized caller retains rates & budget and warms the list cache.
      const searchParams = { q: stamp, pageSize: '50' }
      const authorizedList = await listProjects(request, viewerWithRates.token, searchParams)
      const authorizedMember = authorizedList.items.find((item) => item.id === memberProjectId)
      expect(authorizedMember, 'Authorized caller should see memberProject in list').toBeTruthy()
      assertAuthorizedMoney(authorizedMember!, {
        name: memberProjectName,
        rate: MEMBER_RATE,
        currency: 'EUR',
        budgetKind: 'amount',
        budgetValue: MEMBER_BUDGET,
        warnAt: MEMBER_WARN_AT,
      })

      const authorizedById = await listProjects(request, viewerWithRates.token, { ids: memberProjectId, pageSize: '1' })
      expect(authorizedById.items).toHaveLength(1)
      assertAuthorizedMoney(authorizedById.items[0], {
        name: memberProjectName,
        rate: MEMBER_RATE,
        currency: 'EUR',
        budgetKind: 'amount',
        budgetValue: MEMBER_BUDGET,
        warnAt: MEMBER_WARN_AT,
      })

      // 2. Denied callers (both narrow member and shared projects:all manager) must miss the
      //    rates:visible cache entry and receive zero monetary values across list, ?ids=, and CSV exports.
      const forbiddenSnippets = [String(MEMBER_RATE), String(MEMBER_BUDGET), String(FOREIGN_RATE)]

      const managerWarmCacheList = await listProjects(request, managerNoRates.token, searchParams)
      expect(managerWarmCacheList.items.map((item) => item.id)).toEqual(
        expect.arrayContaining([memberProjectId, foreignProjectId]),
      )
      for (const item of managerWarmCacheList.items) {
        assertMoneyOmitted(item, forbiddenSnippets)
      }

      const viewerList = await listProjects(request, viewerNoRates.token, searchParams)
      expect(viewerList.items.map((item) => item.id)).toEqual([memberProjectId])
      assertMoneyOmitted(viewerList.items[0], forbiddenSnippets)

      const viewerById = await listProjects(request, viewerNoRates.token, { ids: memberProjectId, pageSize: '1' })
      expect(viewerById.items.map((item) => item.id)).toEqual([memberProjectId])
      assertMoneyOmitted(viewerById.items[0], forbiddenSnippets)

      const exportParamSets: Array<Record<string, string>> = [
        { q: stamp, format: 'csv' },
        { q: stamp, format: 'csv', exportScope: 'full' },
      ]
      for (const exportParams of exportParamSets) {
        const csvResponse = await apiRequest(
          request,
          'GET',
          `${PROJECTS_PATH}?${new URLSearchParams(exportParams)}`,
          { token: viewerNoRates.token },
        )
        expect(csvResponse.status(), `CSV export (${JSON.stringify(exportParams)}) should succeed`).toBe(200)
        const csv = await csvResponse.text()
        expect(csv).toContain(memberProjectName)
        expect(csv).not.toContain(foreignProjectName)
        const lowerCsv = csv.toLowerCase()
        for (const forbidden of [
          'hourly_rate',
          'hourly rate',
          'currency_code',
          'currency code',
          'budget_kind',
          'budget kind',
          'budget_value',
          'budget value',
          String(MEMBER_RATE),
          String(MEMBER_BUDGET),
          String(FOREIGN_RATE),
        ]) {
          expect(lowerCsv, `CSV export must not leak ${forbidden}`).not.toContain(forbidden)
        }
      }

      // Money sort is rejected with 403 and money advanced filter is stripped without acting as an oracle.
      const sortDenied = await apiRequest(
        request,
        'GET',
        `${PROJECTS_PATH}?${new URLSearchParams({ ...searchParams, sortField: 'hourly_rate', sortDir: 'desc' })}`,
        { token: viewerNoRates.token },
      )
      expect(sortDenied.status()).toBe(403)

      const filteredList = await listProjects(request, viewerNoRates.token, {
        ...searchParams,
        'filter[conditions][0][field]': 'hourly_rate',
        'filter[conditions][0][op]': 'equals',
        'filter[conditions][0][value]': '999999',
      })
      expect(filteredList.items.map((item) => item.id)).toEqual([memberProjectId])
      assertMoneyOmitted(filteredList.items[0], forbiddenSnippets)

      // 3. Foreign-scope read returns 404 with no_project_access and discloses neither name nor money.
      const foreignRead = await apiRequest(
        request,
        'GET',
        `${PROJECTS_PATH}?ids=${encodeURIComponent(foreignProjectId)}&pageSize=1`,
        { token: viewerNoRates.token },
      )
      expect(foreignRead.status()).toBe(404)
      const foreignText = await foreignRead.text()
      expect(JSON.parse(foreignText)).toMatchObject({ reason: 'no_project_access' })
      expect(foreignText).not.toContain(foreignProjectName)
      expect(foreignText).not.toContain(customer.displayName)
      expect(foreignText).not.toContain(String(FOREIGN_RATE))

      // 4. Live permission downgrade immediately partitions the warm cache for the same caller.
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId: viewerWithRates.roleId,
        features: [VIEW_FEATURE, MANAGE_FEATURE],
        organizations: [organizationId],
      })
      await expectGrants(request, viewerWithRates.token, allCheckedFeatures, [VIEW_FEATURE, MANAGE_FEATURE])
      const downgradedList = await listProjects(request, viewerWithRates.token, searchParams)
      const downgradedMember = downgradedList.items.find((item) => item.id === memberProjectId)
      expect(downgradedMember).toBeTruthy()
      assertMoneyOmitted(downgradedMember!, forbiddenSnippets)

      // 5. Real edit screen as manager without rates.view: rate/currency/budget controls are hidden,
      //    saving a name change omits money keys and preserves stored rate, currency, and budget.
      await setAuthSessionCookies(page, managerNoRates.token)
      await page.goto(`/backend/staff/time-tracking/projects/${memberProjectId}/edit`, {
        waitUntil: 'domcontentloaded',
      })

      await expect(page.getByRole('heading', { name: 'Edit project' })).toBeVisible({ timeout: 30_000 })
      const nameInput = page.locator('[data-crud-field-id="name"]').getByRole('textbox')
      await expect(nameInput).toHaveValue(memberProjectName, { timeout: 30_000 })

      await expect(page.locator('[data-crud-field-id="hourlyRate"]')).toHaveCount(0)
      await expect(page.locator('[data-crud-field-id="currencyCode"]')).toHaveCount(0)
      await expect(page.getByText('Track the limit')).toHaveCount(0)
      const bodyText = await page.locator('body').innerText()
      expect(bodyText).not.toContain(String(MEMBER_RATE))
      expect(bodyText).not.toContain(String(MEMBER_BUDGET))

      await nameInput.fill(renamedProjectName)
      const saveButton = page.locator('form').getByRole('button', { name: 'Save', exact: true })
      const [updateResponse] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url().includes(PROJECTS_PATH) && response.request().method() === 'PUT',
          { timeout: 30_000 },
        ),
        saveButton.click(),
      ])
      expect(updateResponse.status(), 'Edit form save should succeed').toBe(200)
      const submittedPayload = updateResponse.request().postDataJSON() as Record<string, unknown>
      for (const hiddenKey of ['hourlyRate', 'currencyCode', 'budgetKind', 'budgetValue', 'budgetWarnAtPercent']) {
        expect(submittedPayload, `Edit form PUT payload must omit ${hiddenKey}`).not.toHaveProperty(hiddenKey)
      }
      await page.waitForURL(new RegExp(`/backend/staff/time-tracking/projects/${memberProjectId}$`), {
        timeout: 30_000,
      })

      // Fresh authorized read confirms rename persisted while stored money fields are untouched.
      const afterUiSave = await listProjects(request, adminToken, { ids: memberProjectId, pageSize: '1' })
      expect(afterUiSave.items).toHaveLength(1)
      assertAuthorizedMoney(afterUiSave.items[0], {
        name: renamedProjectName,
        rate: MEMBER_RATE,
        currency: 'EUR',
        budgetKind: 'amount',
        budgetValue: MEMBER_BUDGET,
        warnAt: MEMBER_WARN_AT,
      })

      // 6. Direct PUT tampering without rates.view still preserves stored rate & budget values.
      const updatedAt = afterUiSave.items[0].updated_at ?? afterUiSave.items[0].updatedAt
      const tamperHeaders: Record<string, string> = {}
      if (typeof updatedAt === 'string' && updatedAt.length > 0) {
        tamperHeaders[OPTIMISTIC_LOCK_HEADER_NAME] = updatedAt
      }
      const tamperResponse = await apiRequest(request, 'PUT', PROJECTS_PATH, {
        token: managerNoRates.token,
        headers: tamperHeaders,
        data: {
          id: memberProjectId,
          name: tamperedProjectName,
          hourlyRate: null,
          budgetKind: 'none',
          budgetValue: null,
          budgetWarnAtPercent: 10,
        },
      })
      expect(tamperResponse.status(), 'Direct PUT without rates.view should succeed on non-money fields').toBe(200)

      const afterTamper = await listProjects(request, adminToken, { ids: memberProjectId, pageSize: '1' })
      expect(afterTamper.items).toHaveLength(1)
      assertAuthorizedMoney(afterTamper.items[0], {
        name: tamperedProjectName,
        rate: MEMBER_RATE,
        currency: 'EUR',
        budgetKind: 'amount',
        budgetValue: MEMBER_BUDGET,
        warnAt: MEMBER_WARN_AT,
      })
    } finally {
      for (const { path, id } of [...fixtures].reverse()) {
        await deleteEntityByPathIfExists(request, adminToken, `${path}?id=${encodeURIComponent(id)}`)
      }
      if (customer) await customer.cleanup()
      for (const id of userIds) await deleteUserIfExists(provisionRequest, superadminToken, id)
      for (const id of roleIds) await deleteRoleIfExists(provisionRequest, superadminToken, id)
    }
  })
})
