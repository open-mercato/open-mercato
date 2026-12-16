import { randomUUID } from 'node:crypto'
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type Request,
} from '@playwright/test'
import { z } from 'zod'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  acknowledgeGlobalNotices,
  login,
} from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

const apiKeyCreateResponseSchema = z.object({
  id: z.string().uuid(),
  secret: z.string().min(1),
}).passthrough()

const dealCreateResponseSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  dealId: z.string().uuid().nullable().optional(),
  entityId: z.string().uuid().nullable().optional(),
}).passthrough()

const loginResponseSchema = z.object({
  token: z.string().min(1),
}).passthrough()

async function createCustomerApiKey(
  request: APIRequestContext,
  token: string,
  input: { name: string; organizationId: string; roleId: string },
): Promise<z.infer<typeof apiKeyCreateResponseSchema>> {
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token,
    data: {
      name: input.name,
      organizationId: input.organizationId,
      roles: [input.roleId],
    },
  })
  expect(response.status(), 'API key creation should return 201').toBe(201)
  return apiKeyCreateResponseSchema.parse(await readJsonSafe<unknown>(response))
}

async function createDealWithApiKey(
  apiKey: string,
  title: string,
): Promise<string> {
  return withCredentialIsolatedRequest(async (keyRequest) => {
    const response = await keyRequest.post('/api/customers/deals', {
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
      data: { title, status: 'open' },
    })
    expect(response.status(), 'API-key deal creation should return 201').toBe(201)
    const body = dealCreateResponseSchema.parse(await readJsonSafe<unknown>(response))
    return expectId(body.id ?? body.entityId ?? body.dealId, 'API-key deal response should include an id')
  })
}

async function deleteApiKeyIfExists(
  request: APIRequestContext,
  token: string,
  id: string | null,
): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(id)}`, { token })
    .catch(() => undefined)
}

async function loginWithCredentials(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await page.context().clearCookies()
  await acknowledgeGlobalNotices(page)
  const response = await page.request.post('/api/auth/login', {
    form: { email, password },
  })
  expect(response.status(), 'Custom viewer login should return 200').toBe(200)
  const body = loginResponseSchema.parse(await readJsonSafe<unknown>(response))
  const scope = getTokenScope(body.token)
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    {
      name: 'om_selected_tenant',
      value: scope.tenantId,
      url: baseUrl,
      sameSite: 'Lax',
    },
    {
      name: 'om_selected_org',
      value: scope.organizationId,
      url: baseUrl,
      sameSite: 'Lax',
    },
  ])
}

function creatorFact(page: Page) {
  return page.getByText('Created by', { exact: true }).locator('..')
}

async function expectCreatorFact(
  page: Page,
  path: string,
  expectedValue: string,
  forbiddenValues: string[] = [],
  expectCrudForm = false,
): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded' })
  const fact = creatorFact(page)
  await expect(fact).toBeVisible({ timeout: 20_000 })
  await expect(fact).toContainText(expectedValue)
  for (const forbidden of forbiddenValues) {
    await expect(fact).not.toContainText(forbidden)
  }
  await expect(page.locator('[data-crud-field-id="createdByUserId"]')).toHaveCount(0)
  await expect(page.locator('[data-crud-field-id="created_by_user_id"]')).toHaveCount(0)
  await expect(page.locator('form').getByText('Created by', { exact: true })).toHaveCount(0)
  await expect(page.locator('form').getByLabel('Created by', { exact: true })).toHaveCount(0)
  if (expectCrudForm) {
    await expect(page.locator('[data-crud-field-id*="created_by" i], [data-crud-field-id*="createdBy" i]')).toHaveCount(0)
  }
}

function isAuthUsersRequest(request: Request): boolean {
  const url = new URL(request.url())
  return request.method() === 'GET' && url.pathname === '/api/auth/users'
}

test.describe('TC-CRM-7700: CRM record creation provenance UI', () => {
  test.describe.configure({ timeout: 180_000 })

  test('shows the named creator on v2, deal and legacy details and null creator as unknown with zero /api/auth/users calls', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const adminScope = getTokenScope(adminToken)
    const marker = randomUUID()
    const creatorName = `CRM 7700 Creator ${marker}`
    const creatorEmail = `crm-7700-creator-${marker}@example.test`
    const creatorPassword = `Qa1!${randomUUID()}`
    let creatorRoleId: string | null = null
    let creatorId: string | null = null
    let personId: string | null = null
    let companyId: string | null = null
    let dealId: string | null = null
    let keyDealId: string | null = null
    let keyRoleId: string | null = null
    let apiKeyId: string | null = null

    try {
      creatorRoleId = await createRoleFixture(request, adminToken, {
        name: `crm-7700-creator-ui-${marker}`,
        tenantId: adminScope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: creatorRoleId,
        features: ['customers.*'],
        organizations: [adminScope.organizationId],
      })
      creatorId = await createUserFixture(request, adminToken, {
        email: creatorEmail,
        password: creatorPassword,
        organizationId: adminScope.organizationId,
        roles: [creatorRoleId],
        name: creatorName,
      })
      const creatorToken = await getAuthToken(request, creatorEmail, creatorPassword)

      personId = await createPersonFixture(request, creatorToken, {
        firstName: 'Creator',
        lastName: marker,
        displayName: `Creator Person ${marker}`,
      })
      companyId = await createCompanyFixture(request, creatorToken, `Creator Company ${marker}`)
      dealId = await createDealFixture(request, creatorToken, { title: `Creator Deal ${marker}` })

      keyRoleId = await createRoleFixture(request, adminToken, {
        name: `crm-7700-key-ui-${marker}`,
        tenantId: adminScope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: keyRoleId,
        features: ['customers.*'],
        organizations: [adminScope.organizationId],
      })
      const apiKey = await createCustomerApiKey(request, adminToken, {
        name: `crm-7700-key-ui-${marker}`,
        organizationId: adminScope.organizationId,
        roleId: keyRoleId,
      })
      apiKeyId = apiKey.id
      keyDealId = await createDealWithApiKey(apiKey.secret, `API Key Deal ${marker}`)

      await login(page, 'admin')
      const hydrationErrors: string[] = []
      const authUsersRequests: Request[] = []
      const recordHydrationError = (message: string) => {
        if (/hydrat(?:ion|ing)|(?:Minified React error #|react\.dev\/errors\/)(?:418|419|421|422|423|425)\b/i.test(message)) {
          hydrationErrors.push(message)
        }
      }
      const onRequest = (browserRequest: Request) => {
        if (isAuthUsersRequest(browserRequest)) {
          authUsersRequests.push(browserRequest)
        }
      }
      page.on('pageerror', (error) => recordHydrationError(error.message))
      page.on('console', (message) => {
        if (message.type() === 'error') recordHydrationError(message.text())
      })
      page.on('request', onRequest)
      try {
        const creatorRoutes = [
          { path: `/backend/customers/people-v2/${personId}`, expectCrudForm: true },
          { path: `/backend/customers/companies-v2/${companyId}`, expectCrudForm: true },
          { path: `/backend/customers/deals/${dealId}`, expectCrudForm: false },
          { path: `/backend/customers/people/${personId}`, expectCrudForm: false },
          { path: `/backend/customers/companies/${companyId}`, expectCrudForm: false },
        ]
        for (const route of creatorRoutes) {
          await expectCreatorFact(
            page,
            route.path,
            creatorName,
            [creatorId, creatorEmail],
            route.expectCrudForm,
          )
        }
        expect(hydrationErrors, 'Five CRM detail routes hydrated successfully').toEqual([])
        await expectCreatorFact(
          page,
          `/backend/customers/deals/${keyDealId}`,
          'Unknown creator',
        )
        expect(authUsersRequests, 'CRM detail pages should resolve createdByName server-side without /api/auth/users calls').toHaveLength(0)
      } finally {
        page.off('request', onRequest)
      }
    } finally {
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', keyDealId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await deleteApiKeyIfExists(request, adminToken, apiKeyId)
      await deleteRoleIfExists(request, adminToken, keyRoleId)
      await deleteUserIfExists(request, adminToken, creatorId)
      await deleteRoleIfExists(request, adminToken, creatorRoleId)
    }
  })

  test('shows creator name to restricted CRM viewers without auth.users.list and never leaks email or calls /api/auth/users', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const adminScope = getTokenScope(adminToken)
    const marker = randomUUID()
    const creatorName = `CRM 7700 Named Creator ${marker}`
    const creatorEmail = `crm-7700-named-${marker}@example.test`
    const creatorPassword = `Qa1!${randomUUID()}`
    const namelessEmail = `crm-7700-nameless-${marker}@example.test`
    const namelessPassword = `Qa1!${randomUUID()}`
    const viewerName = `CRM 7700 Viewer ${marker}`
    const viewerEmail = `crm-7700-viewer-${marker}@example.test`
    const viewerPassword = `Qa1!${randomUUID()}`
    let creatorRoleId: string | null = null
    let viewerRoleId: string | null = null
    let creatorId: string | null = null
    let namelessCreatorId: string | null = null
    let viewerId: string | null = null
    let personId: string | null = null
    let companyId: string | null = null
    let differentOwnerDealId: string | null = null
    let namelessPersonId: string | null = null
    let namelessOwnDealId: string | null = null

    try {
      creatorRoleId = await createRoleFixture(request, adminToken, {
        name: `crm-7700-restricted-creators-${marker}`,
        tenantId: adminScope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: creatorRoleId,
        features: ['customers.*'],
        organizations: [adminScope.organizationId],
      })
      creatorId = await createUserFixture(request, adminToken, {
        email: creatorEmail,
        password: creatorPassword,
        organizationId: adminScope.organizationId,
        roles: [creatorRoleId],
        name: creatorName,
      })
      namelessCreatorId = await createUserFixture(request, adminToken, {
        email: namelessEmail,
        password: namelessPassword,
        organizationId: adminScope.organizationId,
        roles: [creatorRoleId],
      })

      viewerRoleId = await createRoleFixture(request, adminToken, {
        name: `crm-7700-viewer-${marker}`,
        tenantId: adminScope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: viewerRoleId,
        features: [
          'customers.people.view',
          'customers.companies.view',
          'customers.deals.view',
          'customers.interactions.view',
          'customers.activities.view',
        ],
        organizations: [adminScope.organizationId],
      })
      viewerId = await createUserFixture(request, adminToken, {
        email: viewerEmail,
        password: viewerPassword,
        organizationId: adminScope.organizationId,
        roles: [viewerRoleId],
        name: viewerName,
      })

      const creatorToken = await getAuthToken(request, creatorEmail, creatorPassword)
      personId = await createPersonFixture(request, creatorToken, {
        firstName: 'Visible',
        lastName: marker,
        displayName: `Visible Creator Person ${marker}`,
      })
      companyId = await createCompanyFixture(request, creatorToken, `Visible Creator Company ${marker}`)
      differentOwnerDealId = await createDealFixture(request, creatorToken, {
        title: `Visible Creator Deal ${marker}`,
        ownerUserId: viewerId,
      })

      const namelessToken = await getAuthToken(request, namelessEmail, namelessPassword)
      namelessPersonId = await createPersonFixture(request, namelessToken, {
        firstName: 'Nameless',
        lastName: marker,
        displayName: `Nameless Creator Person ${marker}`,
      })
      namelessOwnDealId = await createDealFixture(request, namelessToken, {
        title: `Nameless Creator Deal ${marker}`,
        ownerUserId: namelessCreatorId,
      })

      await loginWithCredentials(page, viewerEmail, viewerPassword)
      const authUsersRequests: Request[] = []
      const onRequest = (browserRequest: Request) => {
        if (isAuthUsersRequest(browserRequest)) {
          authUsersRequests.push(browserRequest)
        }
      }
      page.on('request', onRequest)
      try {
        const namedRoutes = [
          `/backend/customers/people-v2/${personId}`,
          `/backend/customers/companies-v2/${companyId}`,
          `/backend/customers/deals/${differentOwnerDealId}`,
          `/backend/customers/people/${personId}`,
          `/backend/customers/companies/${companyId}`,
        ]
        for (const path of namedRoutes) {
          await expectCreatorFact(page, path, creatorName, [creatorId, creatorEmail])
        }

        // Email-only creator (empty name) must render "Unknown creator" with no email leak,
        // including on deals where createdByUserId === ownerUserId.
        await expectCreatorFact(
          page,
          `/backend/customers/people-v2/${namelessPersonId}`,
          'Unknown creator',
          [namelessCreatorId, namelessEmail],
        )
        await expectCreatorFact(
          page,
          `/backend/customers/deals/${namelessOwnDealId}`,
          'Unknown creator',
          [namelessCreatorId, namelessEmail],
        )
        expect(authUsersRequests, 'Restricted CRM viewer must issue zero GET /api/auth/users requests').toHaveLength(0)
      } finally {
        page.off('request', onRequest)
      }
    } finally {
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', namelessOwnDealId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', differentOwnerDealId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', namelessPersonId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await deleteUserIfExists(request, adminToken, viewerId)
      await deleteUserIfExists(request, adminToken, namelessCreatorId)
      await deleteUserIfExists(request, adminToken, creatorId)
      await deleteRoleIfExists(request, adminToken, viewerRoleId)
      await deleteRoleIfExists(request, adminToken, creatorRoleId)
    }
  })

  test('shows an unknown creator after the creator is deleted with zero /api/auth/users calls', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const adminScope = getTokenScope(adminToken)
    const marker = randomUUID()
    const creatorEmail = `crm-7700-deleted-${marker}@example.test`
    const creatorPassword = `Qa1!${randomUUID()}`
    let roleId: string | null = null
    let creatorId: string | null = null
    let personId: string | null = null

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `crm-7700-deleted-${marker}`,
        tenantId: adminScope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['customers.people.manage'],
        organizations: [adminScope.organizationId],
      })
      const disposableCreatorId = await createUserFixture(request, adminToken, {
        email: creatorEmail,
        password: creatorPassword,
        organizationId: adminScope.organizationId,
        roles: [roleId],
        name: `CRM 7700 Deleted Creator ${marker}`,
      })
      creatorId = disposableCreatorId
      const creatorToken = await getAuthToken(request, creatorEmail, creatorPassword)
      personId = await createPersonFixture(request, creatorToken, {
        firstName: 'Historical',
        lastName: marker,
        displayName: `Historical Creator Person ${marker}`,
      })
      const deletion = await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(disposableCreatorId)}`, {
        token: adminToken,
      })
      expect(deletion.status(), 'Deleting the creator should return 200').toBe(200)
      creatorId = null

      const detail = await apiRequest(request, 'GET', `/api/customers/people/${personId}`, { token: adminToken })
      expect(detail.status(), 'The person should remain readable after creator deletion').toBe(200)
      const detailBody = await readJsonSafe<{ person?: { createdByUserId?: string | null; createdByName?: string | null } }>(detail)
      expect(detailBody?.person?.createdByUserId).toBe(disposableCreatorId)
      expect(detailBody?.person?.createdByName).toBeNull()

      await login(page, 'admin')
      const authUsersRequests: Request[] = []
      const onRequest = (browserRequest: Request) => {
        if (isAuthUsersRequest(browserRequest)) {
          authUsersRequests.push(browserRequest)
        }
      }
      page.on('request', onRequest)
      try {
        await expectCreatorFact(
          page,
          `/backend/customers/people-v2/${personId}`,
          'Unknown creator',
          [disposableCreatorId, creatorEmail],
        )
        expect(authUsersRequests, 'Deleted creator should render Unknown creator with zero /api/auth/users calls').toHaveLength(0)
      } finally {
        page.off('request', onRequest)
      }
    } finally {
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteUserIfExists(request, adminToken, creatorId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
