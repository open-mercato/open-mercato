import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
import {
  createCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { deleteGeneralEntityIfExists, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  mintLedgerIdempotencyKey,
  seedAccountGroupInDb,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

/**
 * TC-GL-019: Enforces fail-closed authorized organization scope across `ledger`
 * API routes without falling back to raw home `auth.orgId`.
 *
 * Covers:
 * - Cross-organization isolation: Org B-only user (whose home org is Org A)
 *   cannot read, update, delete, lock, unlock, or report on Org A records.
 * - Stale/unauthorized `om_selected_org`: returns 422 `organization_selection_invalid`
 *   and clears `om_selected_org` on GET (never clearing cookie on writes).
 * - "All organizations" (`om_selected_org=__all__`): returns 400
 *   `organization_scope_required` on single-org routes (422 on chart import),
 *   never silently falling back to home Org A.
 * - Explicitly empty organization scope (`organizations: []`): returns empty
 *   list on multi-org GETs and 403 on single-org/write routes.
 * - Valid Org B selection: full read/write/lock/unlock/report success on Org B.
 */

const ALL_ORGS = '__all__'

const ALL_LEDGER_FEATURES = [
  'ledger.accounts.view',
  'ledger.accounts.manage',
  'ledger.entries.view',
  'ledger.entries.post',
  'ledger.periods.view',
  'ledger.periods.manage',
  'ledger.reports.view',
]

type IsolatedResult<T = Record<string, unknown>> = {
  status: number
  headers: Record<string, string>
  body: T | null
}

async function isolatedCall<T = Record<string, unknown>>(
  fn: (isolated: APIRequestContext) => Promise<APIResponse>,
): Promise<IsolatedResult<T>> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const res = await fn(isolated)
    const body = await readJsonSafe<T>(res)
    return {
      status: res.status(),
      headers: res.headers(),
      body,
    }
  })
}

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  expect(typeof body?.id === 'string' && body.id.length > 0).toBeTruthy()
  return body!.id as string
}

function scopedHeaders(tenantId: string, organizationId: string): Record<string, string> {
  return {
    Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
  }
}

test('TC-GL-019: ledger API routes enforce fail-closed authorized organization scope without home auth.orgId fallback', async () => {
  test.setTimeout(120_000)

  const stamp = randomUUID().slice(0, 8)
  const password = `QaGlScope1!${stamp}`

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')

    let tenantId: string | null = null
    let orgA: string | null = null
    let orgB: string | null = null
    let roleA: string | null = null
    let roleB: string | null = null
    let emptyRole: string | null = null
    let orgBOnlyUserId: string | null = null
    let splitRoleUserId: string | null = null
    let emptyScopeUserId: string | null = null
    let currencyAId: string | null = null
    let currencyBId: string | null = null
    let accountTypeAId: string | null = null
    let accountTypeBId: string | null = null
    let accountAId: string | null = null
    let accountBId: string | null = null
    let deletableAccountAId: string | null = null
    let periodAId: string | null = null
    let periodBId: string | null = null
    let entryAId: string | null = null
    let entryBId: string | null = null
    const groupIds: string[] = []
    let createdOrgBAccountId: string | null = null
    let createdOrgBTypeId: string | null = null
    let headersA: Record<string, string> | undefined
    let headersB: Record<string, string> | undefined

    try {
      tenantId = await createTenant(provisioning, superadmin, `QA GL-019 Tenant ${stamp}`)
      orgA = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA GL-019 Org A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA GL-019 Org B ${stamp}`,
        tenantId,
      })
      headersA = scopedHeaders(tenantId, orgA)
      headersB = scopedHeaders(tenantId, orgB)

      currencyAId = await createCurrencyFixture(provisioning, superadmin, {
        code: generateUniqueCurrencyCode(),
        name: `QA GL-019 Cur A ${stamp}`,
        organizationId: orgA,
        tenantId,
        headers: headersA,
      })
      currencyBId = await createCurrencyFixture(provisioning, superadmin, {
        code: generateUniqueCurrencyCode(),
        name: `QA GL-019 Cur B ${stamp}`,
        organizationId: orgB,
        tenantId,
        headers: headersB,
      })

      const promoteA = await apiRequest(provisioning, 'PUT', '/api/currencies/currencies', {
        token: superadmin,
        headers: headersA,
        data: { id: currencyAId, isBase: true },
      })
      expect(promoteA.status()).toBe(200)
      const promoteB = await apiRequest(provisioning, 'PUT', '/api/currencies/currencies', {
        token: superadmin,
        headers: headersB,
        data: { id: currencyBId, isBase: true },
      })
      expect(promoteB.status()).toBe(200)

      await setLedgerScopeStateInDb({ tenantId, organizationId: orgA, idempotencyKeyRequired: true })
      await setLedgerScopeStateInDb({ tenantId, organizationId: orgB, idempotencyKeyRequired: true })

      groupIds.push(await seedAccountGroupInDb({ tenantId, organizationId: orgA, code: '4', name: `QA Group A ${stamp}` }))
      groupIds.push(await seedAccountGroupInDb({ tenantId, organizationId: orgB, code: '4', name: `QA Group B ${stamp}` }))

      accountTypeAId = await createAccountTypeFixture(
        provisioning,
        superadmin,
        { organizationId: orgA, tenantId, number: `101-${stamp}`, name: 'QA Type A', normalBalance: 'DEBIT' },
        { headers: headersA },
      )
      accountTypeBId = await createAccountTypeFixture(
        provisioning,
        superadmin,
        { organizationId: orgB, tenantId, number: `101-${stamp}`, name: 'QA Type B', normalBalance: 'DEBIT' },
        { headers: headersB },
      )

      accountAId = await createAccountFixture(
        provisioning,
        superadmin,
        { organizationId: orgA, tenantId, number: `101-1-${stamp}`, accountTypeId: accountTypeAId, description: 'Org A cash' },
        { headers: headersA },
      )
      deletableAccountAId = await createAccountFixture(
        provisioning,
        superadmin,
        { organizationId: orgA, tenantId, number: `101-2-${stamp}`, accountTypeId: accountTypeAId, description: 'Org A unused' },
        { headers: headersA },
      )
      accountBId = await createAccountFixture(
        provisioning,
        superadmin,
        { organizationId: orgB, tenantId, number: `101-1-${stamp}`, accountTypeId: accountTypeBId, description: 'Org B cash' },
        { headers: headersB },
      )

      await createFiscalPeriodFixture(
        provisioning,
        superadmin,
        { organizationId: orgA, tenantId, startDate: '2025-01-01', endDate: '2025-01-31' },
        { headers: headersA },
      )
      periodAId = await createFiscalPeriodFixture(
        provisioning,
        superadmin,
        { organizationId: orgA, tenantId, startDate: '2025-02-01', endDate: '2025-02-28' },
        { headers: headersA },
      )
      await createFiscalPeriodFixture(
        provisioning,
        superadmin,
        { organizationId: orgB, tenantId, startDate: '2025-01-01', endDate: '2025-01-31' },
        { headers: headersB },
      )
      periodBId = await createFiscalPeriodFixture(
        provisioning,
        superadmin,
        { organizationId: orgB, tenantId, startDate: '2025-02-01', endDate: '2025-02-28' },
        { headers: headersB },
      )

      entryAId = await seedJournalEntryInDb({
        organizationId: orgA,
        tenantId,
        currencyId: currencyAId,
        operationDate: '2025-01-10',
        sequenceNumber: 1,
        description: `Org A Entry ${stamp}`,
        lines: [
          { accountId: accountAId, debit: '100.0000', credit: '0' },
          { accountId: accountAId, debit: '0', credit: '100.0000' },
        ],
      })
      entryBId = await seedJournalEntryInDb({
        organizationId: orgB,
        tenantId,
        currencyId: currencyBId,
        operationDate: '2025-01-10',
        sequenceNumber: 1,
        description: `Org B Entry ${stamp}`,
        lines: [
          { accountId: accountBId, debit: '250.0000', credit: '0' },
          { accountId: accountBId, debit: '0', credit: '250.0000' },
        ],
      })
      await setLedgerScopeStateInDb({ tenantId, organizationId: orgA, attestBaseCurrency: true })
      await setLedgerScopeStateInDb({ tenantId, organizationId: orgB, attestBaseCurrency: true })

      roleA = await createRoleFixture(provisioning, superadmin, { name: `QA-GL-019-RoleA-${stamp}`, tenantId })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleA,
        features: ['customers.people.view'],
        organizations: [orgA],
      })

      roleB = await createRoleFixture(provisioning, superadmin, { name: `QA-GL-019-RoleB-${stamp}`, tenantId })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleB,
        features: ALL_LEDGER_FEATURES,
        organizations: [orgB],
      })

      emptyRole = await createRoleFixture(provisioning, superadmin, { name: `QA-GL-019-Empty-${stamp}`, tenantId })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: emptyRole,
        features: ALL_LEDGER_FEATURES,
        organizations: [],
      })

      const orgBOnlyEmail = `qa-gl-019-orgb-${stamp}@example.com`
      orgBOnlyUserId = await createUserFixture(provisioning, superadmin, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [roleB],
      })
      const orgBOnlyToken = await getAuthToken(provisioning, orgBOnlyEmail, password)
      expect(getTokenContext(orgBOnlyToken)).toMatchObject({ tenantId, organizationId: orgA })

      const splitRoleEmail = `qa-gl-019-split-${stamp}@example.com`
      splitRoleUserId = await createUserFixture(provisioning, superadmin, {
        email: splitRoleEmail,
        password,
        organizationId: orgA,
        roles: [roleA, roleB],
      })
      const splitRoleToken = await getAuthToken(provisioning, splitRoleEmail, password)

      const emptyScopeEmail = `qa-gl-019-empty-${stamp}@example.com`
      emptyScopeUserId = await createUserFixture(provisioning, superadmin, {
        email: emptyScopeEmail,
        password,
        organizationId: orgA,
        roles: [emptyRole],
      })
      const emptyScopeToken = await getAuthToken(provisioning, emptyScopeEmail, password)

      // 1. Stale/non-existent selected organization -> 422 + Set-Cookie clear on GET, no cookie clear on POST/DELETE
      const staleOrgId = randomUUID()
      for (const path of [
        '/api/ledger/accounts',
        '/api/ledger/account-types',
        '/api/ledger/account-groups',
        '/api/ledger/fiscal-periods',
        '/api/ledger/journal-entries',
        '/api/ledger/idempotency',
        `/api/ledger/accounts/${accountBId}/balance?asOf=2025-02-28`,
        `/api/ledger/reports/trial-balance?periodId=${periodBId}`,
      ]) {
        const res = await isolatedCall((req) =>
          apiRequestWithSelectedOrg(req, 'GET', path, { token: orgBOnlyToken, selectedOrgId: staleOrgId }),
        )
        expect(res.status, `GET ${path} with stale org should be 422`).toBe(422)
        expect(res.body?.code, `GET ${path} 422 code`).toBe('organization_selection_invalid')
        expect(res.headers['set-cookie'], `GET ${path} should clear stale om_selected_org cookie`).toContain('om_selected_org=;')
      }

      const staleDelete = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'DELETE', `/api/ledger/accounts?id=${deletableAccountAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(staleDelete.status).toBe(422)
      expect(staleDelete.body?.code).toBe('organization_selection_invalid')
      expect(staleDelete.headers['set-cookie']).toBeUndefined()

      const staleLock = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', `/api/ledger/fiscal-periods/${periodAId}/lock`, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(staleLock.status).toBe(422)
      expect(staleLock.body?.code).toBe('organization_selection_invalid')
      expect(staleLock.headers['set-cookie']).toBeUndefined()

      const staleImport = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', '/api/ledger/accounts/import-default-chart-of-accounts', {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(staleImport.status).toBe(422)
      expect(staleImport.body?.code).toBe('organization_selection_invalid')
      expect(staleImport.headers['set-cookie']).toBeUndefined()

      // 2. "All organizations" (__all__) on single-org routes -> 400 organization_scope_required (never falls back to home orgA!)
      const allDelete = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'DELETE', `/api/ledger/accounts?id=${deletableAccountAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allDelete.status).toBe(400)
      expect(allDelete.body?.code).toBe('organization_scope_required')

      const allDeleteType = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'DELETE', `/api/ledger/account-types?id=${accountTypeAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allDeleteType.status).toBe(400)
      expect(allDeleteType.body?.code).toBe('organization_scope_required')

      const allLock = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', `/api/ledger/fiscal-periods/${periodAId}/lock`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allLock.status).toBe(400)
      expect(allLock.body?.code).toBe('organization_scope_required')

      const allGenerate = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', '/api/ledger/fiscal-periods/generate', {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
          data: { startDate: '2030-01-01' },
        }),
      )
      expect(allGenerate.status).toBe(400)
      expect(allGenerate.body?.code).toBe('organization_scope_required')

      const allIdempotency = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', '/api/ledger/idempotency', {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allIdempotency.status).toBe(400)
      expect(allIdempotency.body?.code).toBe('organization_scope_required')

      const allBalance = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', `/api/ledger/accounts/${accountAId}/balance?asOf=2025-02-28`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allBalance.status).toBe(400)
      expect(allBalance.body?.code).toBe('organization_scope_required')

      const allTrial = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', `/api/ledger/reports/trial-balance?periodId=${periodAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allTrial.status).toBe(400)
      expect(allTrial.body?.code).toBe('organization_scope_required')

      const allPutAccount = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'PUT', '/api/ledger/accounts', {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
          data: { id: deletableAccountAId, description: 'Should fail' },
        }),
      )
      expect(allPutAccount.status).toBe(400)
      expect(allPutAccount.body?.code).toBe('organization_scope_required')

      const allImport = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', '/api/ledger/accounts/import-default-chart-of-accounts', {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(allImport.status).toBe(422)
      expect(allImport.body?.code).toBe('organization_scope_required')

      // Verify Org A's deletable account was NOT deleted by the __all__ attempt
      const verifyOrgAAccount = await apiRequest(provisioning, 'GET', `/api/ledger/accounts?id=${deletableAccountAId}`, {
        token: superadmin,
        headers: headersA,
      })
      expect(verifyOrgAAccount.status()).toBe(200)
      const verifyOrgABody = (await readJsonSafe<{ items?: Array<{ id: string }> }>(verifyOrgAAccount)) ?? {}
      expect(verifyOrgABody.items?.map((item) => item.id)).toEqual([deletableAccountAId])

      // 3. Cross-org isolation: Org B-only user selecting Org B cannot mutate or inspect Org A's records
      const crossOrgUpdate = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'PUT', '/api/ledger/accounts', {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { id: deletableAccountAId, description: 'Cross-org update' },
        }),
      )
      expect([403, 404]).toContain(crossOrgUpdate.status)

      const crossOrgDelete = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'DELETE', `/api/ledger/accounts?id=${deletableAccountAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect([403, 404]).toContain(crossOrgDelete.status)

      const crossOrgLock = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', `/api/ledger/fiscal-periods/${periodAId}/lock`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(crossOrgLock.status).toBe(404)

      const crossOrgBalance = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', `/api/ledger/accounts/${accountAId}/balance?asOf=2025-02-28`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(crossOrgBalance.status).toBe(404)

      const crossOrgTrial = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', `/api/ledger/reports/trial-balance?periodId=${periodAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(crossOrgTrial.status).toBe(404)

      const crossOrgBodyTamper = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', '/api/ledger/account-types', {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: {
            organizationId: orgA,
            tenantId,
            number: `999-${stamp}`,
            name: 'Tampered',
            normalBalance: 'DEBIT',
          },
        }),
      )
      expect(crossOrgBodyTamper.status).toBe(403)

      // 4. Split-role user: selecting Org A (no ledger features) -> 403; selecting Org B -> 200
      const splitOrgA = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', '/api/ledger/accounts', {
          token: splitRoleToken,
          selectedOrgId: orgA!,
        }),
      )
      expect(splitOrgA.status).toBe(403)

      const splitOrgB = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', '/api/ledger/accounts', {
          token: splitRoleToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(splitOrgB.status).toBe(200)
      const splitOrgBItems = (splitOrgB.body?.items as Array<{ id: string }> | undefined) ?? []
      expect(splitOrgBItems.map((item) => item.id)).toContain(accountBId)
      expect(splitOrgBItems.map((item) => item.id)).not.toContain(accountAId)

      // 5. Explicitly empty scope user -> denied on protected writes & reports
      const emptyLock = await isolatedCall((req) =>
        apiRequest(req, 'POST', `/api/ledger/fiscal-periods/${periodBId}/lock`, { token: emptyScopeToken }),
      )
      expect(emptyLock.status).toBe(403)

      const emptyBalance = await isolatedCall((req) =>
        apiRequest(req, 'GET', `/api/ledger/accounts/${accountBId}/balance?asOf=2025-02-28`, { token: emptyScopeToken }),
      )
      expect(emptyBalance.status).toBe(403)

      // 6. Valid Org B success: read, create, update, delete, lock/unlock, idempotency, balance, trial-balance
      const orgBIdempotency = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', '/api/ledger/idempotency', {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(orgBIdempotency.status).toBe(200)

      const orgBEntries = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', '/api/ledger/journal-entries', {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(orgBEntries.status).toBe(200)
      const entryIds = ((orgBEntries.body?.items as Array<{ id: string }>) ?? []).map((item) => item.id)
      expect(entryIds).toContain(entryBId)
      expect(entryIds).not.toContain(entryAId)

      const orgBBalance = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', `/api/ledger/accounts/${accountBId}/balance?asOf=2025-02-28`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(orgBBalance.status).toBe(200)

      const orgBTrial = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'GET', `/api/ledger/reports/trial-balance?periodId=${periodBId}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(orgBTrial.status).toBe(200)

      const createTypeRes = await isolatedCall<{ id?: string }>((req) =>
        apiRequestWithSelectedOrg(req, 'POST', '/api/ledger/account-types', {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: {
            number: `202-${stamp}`,
            name: 'Org B Created Type',
            normalBalance: 'DEBIT',
          },
        }),
      )
      expect(createTypeRes.status).toBe(201)
      createdOrgBTypeId = createTypeRes.body?.id ?? null
      expect(createdOrgBTypeId).toBeTruthy()

      const orgBCookieHeader = `om_selected_org=${encodeURIComponent(orgB!)}`
      const idempotencyKey = await withCredentialIsolatedRequest((isolated) =>
        mintLedgerIdempotencyKey(isolated, orgBOnlyToken, {
          Cookie: orgBCookieHeader,
        }),
      )
      const createAccountRes = await isolatedCall<{ id?: string }>((req) =>
        apiRequest(req, 'POST', '/api/ledger/accounts', {
          token: orgBOnlyToken,
          headers: {
            Cookie: orgBCookieHeader,
            'Idempotency-Key': idempotencyKey,
          },
          data: {
            number: `202-1-${stamp}`,
            accountTypeId: createdOrgBTypeId,
            description: 'Org B Created Account',
          },
        }),
      )
      expect(createAccountRes.status).toBe(201)
      createdOrgBAccountId = createAccountRes.body?.id ?? null
      expect(createdOrgBAccountId).toBeTruthy()

      const updateAccountRes = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'PUT', '/api/ledger/accounts', {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: {
            id: createdOrgBAccountId,
            description: 'Org B Updated Account',
          },
        }),
      )
      expect(updateAccountRes.status).toBe(200)

      const deleteAccountRes = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'DELETE', `/api/ledger/accounts?id=${createdOrgBAccountId}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(deleteAccountRes.status).toBe(200)
      createdOrgBAccountId = null

      const deleteTypeRes = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'DELETE', `/api/ledger/account-types?id=${createdOrgBTypeId}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(deleteTypeRes.status).toBe(200)
      createdOrgBTypeId = null

      const lockOrgB = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', `/api/ledger/fiscal-periods/${periodBId}/lock`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(lockOrgB.status).toBe(200)
      expect(lockOrgB.body?.isLocked).toBe(true)

      const unlockOrgB = await isolatedCall((req) =>
        apiRequestWithSelectedOrg(req, 'POST', `/api/ledger/fiscal-periods/${periodBId}/unlock`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(unlockOrgB.status).toBe(200)
      expect(unlockOrgB.body?.isLocked).toBe(false)
    } finally {
      if (groupIds.length) {
        await withClient((client) =>
          client.query('delete from ledger_account_groups where id = any($1::uuid[])', [groupIds]),
        ).catch(() => undefined)
      }
      await deleteUserIfExists(provisioning, superadmin, orgBOnlyUserId).catch(() => undefined)
      await deleteUserIfExists(provisioning, superadmin, splitRoleUserId).catch(() => undefined)
      await deleteUserIfExists(provisioning, superadmin, emptyScopeUserId).catch(() => undefined)
      await deleteRoleIfExists(provisioning, superadmin, roleA).catch(() => undefined)
      await deleteRoleIfExists(provisioning, superadmin, roleB).catch(() => undefined)
      await deleteRoleIfExists(provisioning, superadmin, emptyRole).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/accounts', createdOrgBAccountId, { headers: headersB }).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/account-types', createdOrgBTypeId, { headers: headersB }).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/accounts', deletableAccountAId, { headers: headersA }).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/accounts', accountAId, { headers: headersA }).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/accounts', accountBId, { headers: headersB }).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/account-types', accountTypeAId, { headers: headersA }).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/ledger/account-types', accountTypeBId, { headers: headersB }).catch(() => undefined)
      await deleteCurrenciesEntityIfExists(provisioning, superadmin, '/api/currencies/currencies', currencyAId, { headers: headersA }).catch(() => undefined)
      await deleteCurrenciesEntityIfExists(provisioning, superadmin, '/api/currencies/currencies', currencyBId, { headers: headersB }).catch(() => undefined)
      await deleteOrganizationIfExists(provisioning, superadmin, orgA).catch(() => undefined)
      await deleteOrganizationIfExists(provisioning, superadmin, orgB).catch(() => undefined)
      await deleteGeneralEntityIfExists(provisioning, superadmin, '/api/directory/tenants', tenantId).catch(() => undefined)
    }
  })
})
