import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'

export const integrationMeta = {
  dependsOnModules: ['eudr'],
}

const STATEMENTS_PATH = '/api/eudr/statements'
const RISK_PATH = '/api/eudr/risk-assessments'

type StatementListItem = {
  id: string
  title?: string | null
  latestRisk?: {
    conclusion?: string
    overallTier?: string
    reviewDueAt?: string | null
  } | null
}

async function createScopedRecord(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', path, {
    token,
    selectedOrgId,
    data,
  })
  expect(response.status(), `POST ${path} in org ${selectedOrgId} failed`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `POST ${path} should return id`)
}

test.describe('TC-API-EUDR-14961: statement list per-organization eudr.risk.view scoping', () => {
  test('attaches latestRisk only for organizations where the caller holds eudr.risk.view under All organizations', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const searchMarker = `TC14961-${stamp}`

    let orgA: string | null = null
    let orgB: string | null = null
    let statementsRoleId: string | null = null
    let riskRoleId: string | null = null
    let globalVisibilityRoleId: string | null = null
    let userId: string | null = null
    const createdRecords: Array<{ path: string; id: string; orgId: string }> = []

    const listStatementsAllOrgs = async (token: string): Promise<Map<string, StatementListItem>> => {
      const response = await apiRequest(
        request,
        'GET',
        `${STATEMENTS_PATH}?search=${encodeURIComponent(searchMarker)}&pageSize=20`,
        {
          token,
          headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}` },
        },
      )
      expect(response.status(), 'GET /api/eudr/statements under All organizations should return 200').toBe(200)
      const body = await readJsonSafe<{ items?: StatementListItem[] }>(response)
      return new Map((body?.items ?? []).map((item) => [item.id, item]))
    }

    try {
      orgA = await createOrganizationFixture(request, superadminToken, {
        name: `EUDR 14961 Org A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `EUDR 14961 Org B ${stamp}`,
        tenantId,
      })

      const stmtA = await createScopedRecord(request, superadminToken, orgA, STATEMENTS_PATH, {
        title: `${searchMarker} Org A Statement`,
        commodity: 'cocoa',
        quantityKg: 10,
      })
      createdRecords.unshift({ path: STATEMENTS_PATH, id: stmtA, orgId: orgA })

      const stmtANoRisk = await createScopedRecord(request, superadminToken, orgA, STATEMENTS_PATH, {
        title: `${searchMarker} Org A Without Risk`,
        commodity: 'cocoa',
        quantityKg: 5,
      })
      createdRecords.unshift({ path: STATEMENTS_PATH, id: stmtANoRisk, orgId: orgA })

      const stmtB = await createScopedRecord(request, superadminToken, orgB, STATEMENTS_PATH, {
        title: `${searchMarker} Org B Statement`,
        commodity: 'coffee',
        quantityKg: 20,
      })
      createdRecords.unshift({ path: STATEMENTS_PATH, id: stmtB, orgId: orgB })

      const riskA = await createScopedRecord(request, superadminToken, orgA, RISK_PATH, {
        statementId: stmtA,
        criteria: {},
        conclusion: 'non_negligible',
      })
      createdRecords.unshift({ path: RISK_PATH, id: riskA, orgId: orgA })

      const riskB = await createScopedRecord(request, superadminToken, orgB, RISK_PATH, {
        statementId: stmtB,
        criteria: {},
        conclusion: 'non_negligible',
      })
      createdRecords.unshift({ path: RISK_PATH, id: riskB, orgId: orgB })

      statementsRoleId = await createRoleFixture(request, superadminToken, {
        name: `eudr-14961-statements-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: statementsRoleId,
        features: ['eudr.statements.view'],
        organizations: [orgA, orgB],
      })

      riskRoleId = await createRoleFixture(request, superadminToken, {
        name: `eudr-14961-risk-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: riskRoleId,
        features: ['eudr.risk.view'],
        organizations: [orgA],
      })

      globalVisibilityRoleId = await createRoleFixture(request, superadminToken, {
        name: `eudr-14961-global-vis-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: globalVisibilityRoleId,
        features: [],
        organizations: null,
      })

      const email = `qa-eudr-14961-${stamp}@acme.com`
      const password = `QaPass!14961-${stamp}`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgA,
        roles: [statementsRoleId, riskRoleId, globalVisibilityRoleId],
        name: `QA EUDR 14961 ${stamp}`,
      })
      const actorToken = await getAuthToken(request, email, password)

      // 1. Permitted org is orgA (home org); orgB lacks eudr.risk.view.
      const firstPass = await listStatementsAllOrgs(actorToken)
      expect(firstPass.size).toBe(3)
      expect(firstPass.get(stmtA)?.latestRisk).toMatchObject({ conclusion: 'non_negligible' })
      expect(firstPass.get(stmtANoRisk)).toHaveProperty('latestRisk', null)
      expect(firstPass.get(stmtB)).not.toHaveProperty('latestRisk')

      // Control: direct risk-assessments read only returns orgA's risk, never orgB's.
      const controlB = await apiRequest(request, 'GET', `${RISK_PATH}?statementId=${encodeURIComponent(stmtB)}`, {
        token: actorToken,
        headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}` },
      })
      expect(controlB.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(controlB))?.items ?? []).toHaveLength(0)

      // 2. Flip risk grant to orgB only (non-home org); orgA now lacks eudr.risk.view.
      await setRoleAclFeatures(request, superadminToken, {
        roleId: riskRoleId,
        features: ['eudr.risk.view'],
        organizations: [orgB],
      })

      const secondPass = await listStatementsAllOrgs(actorToken)
      expect(secondPass.size).toBe(3)
      expect(secondPass.get(stmtB)?.latestRisk).toMatchObject({ conclusion: 'non_negligible' })
      expect(secondPass.get(stmtA)).not.toHaveProperty('latestRisk')
      expect(secondPass.get(stmtANoRisk)).not.toHaveProperty('latestRisk')

      // Control: direct risk-assessments read denies orgA and allows orgB.
      const controlAAll = await apiRequest(request, 'GET', `${RISK_PATH}?statementId=${encodeURIComponent(stmtA)}`, {
        token: actorToken,
        headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}` },
      })
      expect([200, 403]).toContain(controlAAll.status())
      if (controlAAll.status() === 200) {
        expect((await readJsonSafe<{ items?: unknown[] }>(controlAAll))?.items ?? []).toHaveLength(0)
      }

      const controlADirect = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${RISK_PATH}?statementId=${encodeURIComponent(stmtA)}`,
        { token: actorToken, selectedOrgId: orgA },
      )
      expect(controlADirect.status()).toBe(403)

      const controlBDirect = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${RISK_PATH}?statementId=${encodeURIComponent(stmtB)}`,
        { token: actorToken, selectedOrgId: orgB },
      )
      expect(controlBDirect.status()).toBe(200)
      expect((await readJsonSafe<{ items?: Array<{ id?: string }> }>(controlBDirect))?.items?.map((item) => item.id)).toEqual([riskB])

      // 3. Control: revoking eudr.risk.view completely omits latestRisk on every row.
      await setRoleAclFeatures(request, superadminToken, {
        roleId: riskRoleId,
        features: [],
        organizations: [],
      })

      const thirdPass = await listStatementsAllOrgs(actorToken)
      expect(thirdPass.size).toBe(3)
      expect(thirdPass.get(stmtA)).not.toHaveProperty('latestRisk')
      expect(thirdPass.get(stmtANoRisk)).not.toHaveProperty('latestRisk')
      expect(thirdPass.get(stmtB)).not.toHaveProperty('latestRisk')
    } finally {
      for (const record of createdRecords) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `${record.path}?id=${encodeURIComponent(record.id)}`,
          { token: superadminToken, selectedOrgId: record.orgId },
        ).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, globalVisibilityRoleId)
      await deleteRoleIfExists(request, superadminToken, riskRoleId)
      await deleteRoleIfExists(request, superadminToken, statementsRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
    }
  })
})
