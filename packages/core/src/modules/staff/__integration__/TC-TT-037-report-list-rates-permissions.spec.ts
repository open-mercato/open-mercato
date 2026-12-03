import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityByPathIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth'] }

const REPORTS = '/api/staff/timesheets/reports'
const PROJECTS = '/api/staff/timesheets/time-projects'
const ENTRIES = '/api/staff/timesheets/time-entries'
const MEMBERS = '/api/staff/team-members'
const REPORT_FEATURES = ['staff.timesheets.reports.view', 'staff.timesheets.projects.manage']
const RATES_FEATURE = 'staff.timesheets.rates.view'

type ReportRow = { id: string; total_amount?: string | number; _staff?: Record<string, unknown> }
type ReportList = { items: ReportRow[]; total: number }

async function listReports(request: APIRequestContext, token: string, params: Record<string, string>): Promise<ReportList> {
  const response = await apiRequest(request, 'GET', `${REPORTS}?${new URLSearchParams(params)}`, { token })
  expect(response.status(), 'The report-list request should succeed').toBe(200)
  const body = await readJsonSafe<ReportList>(response)
  if (!body) throw new Error('[internal] Expected a report list response')
  return body
}

async function expectGrants(request: APIRequestContext, token: string, allowed: string[]) {
  const response = await apiRequest(request, 'POST', '/api/auth/feature-check', {
    token, data: { features: [...REPORT_FEATURES, RATES_FEATURE] },
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ granted: string[] }>(response)
  expect(body?.granted.slice().sort()).toEqual(allowed.slice().sort())
}

function expectMoneyOmitted(list: ReportList) {
  expect(list.items).toHaveLength(2)
  for (const item of list.items) {
    expect(item._staff?.billableMinutes).toBeGreaterThan(0)
    for (const field of ['total_amount', 'totalAmount', 'currency_code', 'currencyCode']) {
      expect(item).not.toHaveProperty(field)
    }
    expect(item._staff).not.toHaveProperty('totalAmount')
    expect(item._staff).not.toHaveProperty('currencyCode')
  }
}

test('TC-TT-037: report lists enforce the rates grant across filters, sort and cached reads', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const stamp = randomUUID().slice(0, 8)
  const password = `QA-${randomUUID()}!aA1`
  const fixtures: Array<{ path: string; id: string }> = []
  const users: string[] = []
  const roles: string[] = []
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
    try {
      customer = await createTestCustomer(request, adminToken, { displayName: `QATT37 customer ${stamp}` })
      const memberId = await createRecord(MEMBERS, { displayName: `QATT37 member ${stamp}` })
      const projectId = await createRecord(PROJECTS, {
        name: `QATT37 project ${stamp}`, code: `QT37-${stamp}`, customerId: customer.id,
        status: 'active', hourlyRate: 125, currencyCode: 'EUR', billableByDefault: true,
      })
      const assignment = await apiRequest(request, 'POST', `${PROJECTS}/${projectId}/employees`, {
        token: adminToken, data: { staffMemberId: memberId, status: 'active', assignedStartDate: '2028-01-01' },
      })
      expect(assignment.ok()).toBe(true)

      const reportIds: string[] = []
      for (const [month, durationMinutes] of [['02', 60], ['03', 120]] as const) {
        await createRecord(ENTRIES, {
          staffMemberId: memberId, timeProjectId: projectId, date: `2028-${month}-10`,
          durationMinutes, source: 'manual', isBillable: true,
        })
        const id = await createRecord(REPORTS, {
          customerId: customer.id, title: `QATT37 ${month} ${stamp}`,
          periodKind: 'custom', periodFrom: `2028-${month}-01`, periodTo: `2028-${month}-20`,
          timeProjectIds: [projectId], showRates: true,
        })
        reportIds.push(id)
        const close = await apiRequest(request, 'POST', `${REPORTS}/${id}/close`, { token: adminToken, data: {} })
        expect(close.status(), 'The report should freeze its rated entry').toBe(200)
      }

      const params = { ids: reportIds.join(','), status: 'closed', q: stamp }
      const amountSort = { ...params, sortField: 'totalAmount', sortDir: 'asc' }
      const amountFilter = {
        ...params,
        'filter[conditions][0][field]': 'total_amount',
        'filter[conditions][0][op]': 'is',
        'filter[conditions][0][value]': '250',
      }
      for (const hasRates of [false, true]) {
        const features = hasRates ? [...REPORT_FEATURES, RATES_FEATURE] : REPORT_FEATURES
        const roleId = await createRoleFixture(provisionRequest, superadminToken, { name: `qa-tt-037-${stamp}-${hasRates}`, tenantId })
        roles.push(roleId)
        await setRoleAclFeatures(provisionRequest, superadminToken, { roleId, features, organizations: [organizationId] })
        const email = `qa-tt-037-${stamp}-${hasRates}@example.com`
        users.push(await createUserFixture(provisionRequest, superadminToken, { email, password, organizationId, roles: [roleId] }))

        await withCredentialIsolatedRequest(async (viewerRequest) => {
          const token = await getAuthToken(viewerRequest, email, password)
          await expectGrants(viewerRequest, token, features)
          const baseline = await listReports(viewerRequest, token, params)
          expect(baseline.total).toBe(2)
          expect(baseline.items.map(({ id }) => id).sort()).toEqual([...reportIds].sort())

          const sorted = await listReports(viewerRequest, token, amountSort)
          const filtered = await listReports(viewerRequest, token, amountFilter)
          if (hasRates) {
            expect(sorted.items.map(({ id }) => id)).toEqual(reportIds)
            expect(sorted.items.map(({ total_amount }) => Number(total_amount))).toEqual([125, 250])
            expect(sorted.items[0]._staff).toMatchObject({ totalAmount: 125, currencyCode: 'EUR' })
            expect(filtered.items.map(({ id }) => id)).toEqual([reportIds[1]])

            await setRoleAclFeatures(provisionRequest, superadminToken, { roleId, features: REPORT_FEATURES, organizations: [organizationId] })
            await expectGrants(viewerRequest, token, REPORT_FEATURES)
            expectMoneyOmitted(await listReports(viewerRequest, token, params))
          } else {
            expectMoneyOmitted(baseline)
            expectMoneyOmitted(sorted)
            expectMoneyOmitted(filtered)
            expect(sorted.items.map(({ id }) => id)).toEqual(baseline.items.map(({ id }) => id))
            expect(filtered.items.map(({ id }) => id)).toEqual(baseline.items.map(({ id }) => id))
            for (const prefix of ['cf_', 'cf:']) {
              const sortedByAlias = await listReports(viewerRequest, token, {
                ...amountSort,
                sortField: `${prefix}total_amount`,
              })
              const filteredByAlias = await listReports(viewerRequest, token, {
                ...amountFilter,
                'filter[conditions][0][field]': `${prefix}total_amount`,
              })
              for (const list of [sortedByAlias, filteredByAlias]) {
                expectMoneyOmitted(list)
                expect(list.total).toBe(baseline.total)
                expect(list.items.map(({ id }) => id)).toEqual(baseline.items.map(({ id }) => id))
              }
            }
          }
        })
      }
    } finally {
      for (const { path, id } of fixtures.reverse()) {
        if (path === REPORTS) {
          await apiRequest(request, 'POST', `${REPORTS}/${id}/unlock`, { token: adminToken, data: { reason: 'QATT37 cleanup' } })
        }
        await deleteEntityByPathIfExists(request, adminToken, `${path}?id=${id}`)
      }
      if (customer) await customer.cleanup()
      for (const id of users) await deleteUserIfExists(provisionRequest, superadminToken, id)
      for (const id of roles) await deleteRoleIfExists(provisionRequest, superadminToken, id)
    }
  })
})
