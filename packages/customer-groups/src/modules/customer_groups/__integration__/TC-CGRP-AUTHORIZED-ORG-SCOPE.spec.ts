import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import {
  createCustomerGroupFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CREDIT_ACCOUNTS_PATH,
  deleteCreditAccountsInDb,
  ledgerPath,
} from './creditAccountFixtures'
import { CUSTOMER_GROUPS_FEATURES, fixturePriority, uniqueStamp } from './helpers'

/**
 * TC-CGRP-AUTHORIZED-ORG-SCOPE — Enforces fail-closed authorized organization scope
 * across `customer_groups` API routes without falling back to raw home `auth.orgId`.
 *
 * Setup:
 * - Creates two sibling organizations in the same tenant: `orgA` (caller home org)
 *   and `orgB` (separate authorized org).
 * - Seeds a currency, companies in `orgA` and `orgB`, credit accounts in `orgA` and `orgB`,
 *   customer groups, and memberships.
 * - Creates three non-superadmin users (all with home organization `orgA`):
 *   1. `orgBOnlyUser`: holds ONLY `roleB` (`organizations: [orgB]` with all customer_groups
 *      features). Exercises `om_selected_org=__all__` rejection (400 `organization_scope_required`),
 *      stale org selection (422 `organization_selection_invalid`, clearing cookie on GET only),
 *      explicit body org/tenant mismatch (403), and cross-org isolation against `orgA`.
 *   2. `splitRoleUser`: holds `roleA` (`organizations: [orgA]`, `customers.people.view`)
 *      AND `roleB` (`organizations: [orgB]`, all customer_groups features). Exercises
 *      cross-role feature/org split (`orgA` -> 403, stale org -> 422, `orgB` -> 200).
 *   3. `emptyScopeUser`: holds `emptyRole` (`organizations: []`, all customer_groups features)
 *      -> 403 on write/protected routes.
 */

export const integrationMeta = {
  dependsOnModules: ['customer_groups', 'customers', 'currencies', 'directory', 'auth'],
}

const ALL_ORGS = '__all__'
const GROUPS_PATH = '/api/customer_groups/customer-groups'
const EXPLAIN_TERMS_PATH = `${GROUPS_PATH}/explain-terms`
const REORDER_PATH = `${GROUPS_PATH}/reorder`
const ADOPT_PATH = `${GROUPS_PATH}/reconcile/adopt`
const COMPANIES_PATH = '/api/customers/companies'
const CURRENCIES_PATH = '/api/currencies/currencies'

const ALL_CGRP_FEATURES = [
  ...CUSTOMER_GROUPS_FEATURES,
  'customer_groups.terms.view',
  'customer_groups.terms.manage',
  'customer_groups.credit.view',
  'customer_groups.credit.manage',
  'customer_groups.credit.adjust',
  'customer_groups.approvals.view',
  'customer_groups.approvals.decide',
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

test('TC-CGRP-AUTHORIZED-ORG-SCOPE: customer_groups routes enforce authorized org scope without raw auth.orgId fallback', async () => {
  test.setTimeout(120_000)

  const stamp = uniqueStamp()
  const password = `QaCgrpOrgScope1!${stamp.slice(-8)}`

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    const { tenantId } = getTokenContext(superadmin)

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
    let companyAId: string | null = null
    let companyBId: string | null = null
    let creditAccountAId: string | null = null
    let creditAccountBId: string | null = null
    let groupAId: string | null = null
    let groupBId: string | null = null
    let membershipAId: string | null = null
    let membershipBId: string | null = null

    try {
      orgA = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA Cgrp Scope Home A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA Cgrp Scope Authz B ${stamp}`,
        tenantId,
      })

      roleA = await createRoleFixture(provisioning, superadmin, {
        name: `qa-cgrp-scope-home-a-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleA,
        features: ['customers.people.view'],
        organizations: [orgA],
      })

      roleB = await createRoleFixture(provisioning, superadmin, {
        name: `qa-cgrp-scope-authz-b-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleB,
        features: ALL_CGRP_FEATURES,
        organizations: [orgB],
      })

      emptyRole = await createRoleFixture(provisioning, superadmin, {
        name: `qa-cgrp-scope-empty-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: emptyRole,
        features: ALL_CGRP_FEATURES,
        organizations: [],
      })

      const orgBOnlyEmail = `qa-cgrp-orgb-${stamp}@test.invalid`
      orgBOnlyUserId = await createUserFixture(provisioning, superadmin, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [roleB],
      })
      const orgBOnlyToken = await withCredentialIsolatedRequest((authCtx) =>
        getAuthToken(authCtx, orgBOnlyEmail, password),
      )

      const splitEmail = `qa-cgrp-split-${stamp}@test.invalid`
      splitRoleUserId = await createUserFixture(provisioning, superadmin, {
        email: splitEmail,
        password,
        organizationId: orgA,
        roles: [roleA, roleB],
      })
      const splitToken = await withCredentialIsolatedRequest((authCtx) =>
        getAuthToken(authCtx, splitEmail, password),
      )

      const emptyEmail = `qa-cgrp-empty-${stamp}@test.invalid`
      emptyScopeUserId = await createUserFixture(provisioning, superadmin, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRole],
      })
      const emptyToken = await withCredentialIsolatedRequest((authCtx) =>
        getAuthToken(authCtx, emptyEmail, password),
      )

      // Seed currencies, companies, credit accounts, groups, and memberships in Org A and Org B.
      let currencyCode = ''
      for (let attempt = 0; attempt < 5 && !currencyAId; attempt += 1) {
        const candidate = generateUniqueCurrencyCode()
        const res = await isolatedCall<{ id?: string }>((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', CURRENCIES_PATH, {
            token: superadmin,
            selectedOrgId: orgA!,
            data: {
              organizationId: orgA,
              tenantId,
              code: candidate,
              name: `QA Cgrp Scope Cur A ${stamp}`,
              symbol: null,
              decimalPlaces: 2,
            },
          }),
        )
        if (res.status === 201 && res.body?.id) {
          currencyAId = res.body.id
          currencyCode = candidate
        }
      }
      expect(currencyAId, 'currencyA should be created in Org A').toBeTruthy()

      const curBRes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', CURRENCIES_PATH, {
          token: superadmin,
          selectedOrgId: orgB!,
          data: {
            organizationId: orgB,
            tenantId,
            code: currencyCode,
            name: `QA Cgrp Scope Cur B ${stamp}`,
            symbol: null,
            decimalPlaces: 2,
          },
        }),
      )
      expect(curBRes.status, 'currencyB should be created in Org B').toBe(201)
      currencyBId = expectId(curBRes.body?.id, 'currencyB id')
      const currencyA = { id: currencyAId!, code: currencyCode }
      const currencyB = { id: currencyBId, code: currencyCode }

      const compARes = await isolatedCall<{ id?: string; entityId?: string; companyId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', COMPANIES_PATH, {
          token: superadmin,
          selectedOrgId: orgA!,
          data: { displayName: `QA Cgrp OrgA Co ${stamp}` },
        }),
      )
      expect(compARes.status).toBe(201)
      companyAId = expectId(compARes.body?.id ?? compARes.body?.entityId ?? compARes.body?.companyId, 'companyAId')

      const compBRes = await isolatedCall<{ id?: string; entityId?: string; companyId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', COMPANIES_PATH, {
          token: superadmin,
          selectedOrgId: orgB!,
          data: { displayName: `QA Cgrp OrgB Co ${stamp}` },
        }),
      )
      expect(compBRes.status).toBe(201)
      companyBId = expectId(compBRes.body?.id ?? compBRes.body?.entityId ?? compBRes.body?.companyId, 'companyBId')

      const acctARes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', CREDIT_ACCOUNTS_PATH, {
          token: superadmin,
          selectedOrgId: orgA!,
          data: { customerId: companyAId, creditLimit: { amount: '1000.00', currencyCode: currencyA.code } },
        }),
      )
      expect(acctARes.status).toBe(201)
      creditAccountAId = expectId(acctARes.body?.id, 'creditAccountAId')

      const acctBRes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', CREDIT_ACCOUNTS_PATH, {
          token: superadmin,
          selectedOrgId: orgB!,
          data: { customerId: companyBId, creditLimit: { amount: '1000.00', currencyCode: currencyB.code } },
        }),
      )
      expect(acctBRes.status).toBe(201)
      creditAccountBId = expectId(acctBRes.body?.id, 'creditAccountBId')

      groupAId = await createCustomerGroupFixture(provisioning, superadmin, {
        code: `qa-cgrp-scope-a-${stamp}`,
        name: `QA Cgrp Scope A ${stamp}`,
        kind: 'b2b',
        priority: fixturePriority(stamp, 1),
      })
      groupBId = await createCustomerGroupFixture(provisioning, superadmin, {
        code: `qa-cgrp-scope-b-${stamp}`,
        name: `QA Cgrp Scope B ${stamp}`,
        kind: 'b2b',
        priority: fixturePriority(stamp, 2),
      })

      const memARes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${GROUPS_PATH}/memberships`, {
          token: superadmin,
          selectedOrgId: orgA!,
          data: { groupId: groupAId, customerId: companyAId, source: 'manual' },
        }),
      )
      expect(memARes.status).toBe(201)
      membershipAId = expectId(memARes.body?.id, 'membershipAId')

      const memBRes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${GROUPS_PATH}/memberships`, {
          token: superadmin,
          selectedOrgId: orgB!,
          data: { groupId: groupBId, customerId: companyBId, source: 'manual' },
        }),
      )
      expect(memBRes.status).toBe(201)
      membershipBId = expectId(memBRes.body?.id, 'membershipBId')

      const staleOrgId = randomUUID()
      const adjustPayload = {
        amount: { amount: '25.00', currencyCode: currencyB.code },
        note: `QA scope adjust ${stamp}`,
      }

      // 1. Single-org __all__ rejection -> 400 organization_scope_required (no fallback to home org A).
      const adjustAllOrgs = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountBId}/adjust`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
          data: adjustPayload,
        }),
      )
      expect(adjustAllOrgs.status, 'POST adjust with __all__ must return 400').toBe(400)
      expect(adjustAllOrgs.body?.code).toBe('organization_scope_required')

      const putTermsAllOrgs = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: orgBOnlyToken,
          selectedOrgId: ALL_ORGS,
          data: { paymentTermsDays: 14 },
        }),
      )
      expect(putTermsAllOrgs.status, 'restricted user PUT terms with __all__ must return 400').toBe(400)
      expect(putTermsAllOrgs.body?.code).toBe('organization_scope_required')

      // 2. Stale org selection -> 422 organization_selection_invalid; clears cookie on GET only, never writes.
      const getTermsStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(getTermsStale.status, 'GET terms with stale org must return 422').toBe(422)
      expect(getTermsStale.body?.code).toBe('organization_selection_invalid')
      expect(getTermsStale.headers['set-cookie']).toContain('om_selected_org=;')

      const explainStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${EXPLAIN_TERMS_PATH}?customerId=${encodeURIComponent(companyBId!)}`, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(explainStale.status, 'GET explain-terms with stale org must return 422').toBe(422)
      expect(explainStale.body?.code).toBe('organization_selection_invalid')
      expect(explainStale.headers['set-cookie']).toContain('om_selected_org=;')

      const ledgerStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', ledgerPath(creditAccountBId!), {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
        }),
      )
      expect(ledgerStale.status, 'GET ledger with stale org must return 422').toBe(422)
      expect(ledgerStale.body?.code).toBe('organization_selection_invalid')
      expect(ledgerStale.headers['set-cookie']).toContain('om_selected_org=;')

      const putTermsStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
          data: { paymentTermsDays: 14 },
        }),
      )
      expect(putTermsStale.status, 'PUT terms with stale org must return 422').toBe(422)
      expect(putTermsStale.body?.code).toBe('organization_selection_invalid')
      expect(putTermsStale.headers['set-cookie']).toBeUndefined()

      const adjustStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountBId}/adjust`, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
          data: adjustPayload,
        }),
      )
      expect(adjustStale.status, 'POST adjust with stale org must return 422').toBe(422)
      expect(adjustStale.body?.code).toBe('organization_selection_invalid')
      expect(adjustStale.headers['set-cookie']).toBeUndefined()

      const reorderStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', REORDER_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
          data: { ids: [groupBId] },
        }),
      )
      expect(reorderStale.status, 'POST reorder with stale org must return 422').toBe(422)
      expect(reorderStale.body?.code).toBe('organization_selection_invalid')
      expect(reorderStale.headers['set-cookie']).toBeUndefined()

      const adoptStale = await isolatedCall<{ code?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', ADOPT_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: staleOrgId,
          data: {},
        }),
      )
      expect(adoptStale.status, 'POST reconcile/adopt with stale org must return 422').toBe(422)
      expect(adoptStale.body?.code).toBe('organization_selection_invalid')
      expect(adoptStale.headers['set-cookie']).toBeUndefined()

      // 3. Cross-role feature split: splitRoleUser holds features ONLY in Org B, NOT in home Org A -> 403.
      const splitTermsOrgA = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: splitToken,
          selectedOrgId: orgA!,
        }),
      )
      expect(splitTermsOrgA.status, 'split-role user selecting home Org A without feature must get 403').toBe(403)

      const splitExplainOrgA = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${EXPLAIN_TERMS_PATH}?customerId=${encodeURIComponent(companyAId!)}`, {
          token: splitToken,
          selectedOrgId: orgA!,
        }),
      )
      expect(splitExplainOrgA.status, 'split-role explain-terms selecting home Org A must get 403').toBe(403)

      const splitAdjustOrgA = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountAId}/adjust`, {
          token: splitToken,
          selectedOrgId: orgA!,
          data: adjustPayload,
        }),
      )
      expect(splitAdjustOrgA.status, 'split-role adjust selecting home Org A must get 403').toBe(403)

      // 4. Empty-scope user (organizations: []) -> 403 on write/protected routes.
      const emptyAdjust = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountAId}/adjust`, {
          token: emptyToken,
          selectedOrgId: orgA!,
          data: adjustPayload,
        }),
      )
      expect(emptyAdjust.status, 'empty-scope user adjust must get 403').toBe(403)

      const emptyPutTerms = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: emptyToken,
          selectedOrgId: orgA!,
          data: { paymentTermsDays: 14 },
        }),
      )
      expect(emptyPutTerms.status, 'empty-scope user PUT terms must get 403').toBe(403)

      // 5. Explicit body organizationId/tenantId mismatch -> 403.
      const putTermsBodyMismatch = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { paymentTermsDays: 14, organizationId: orgA },
        }),
      )
      expect(putTermsBodyMismatch.status, 'PUT terms with mismatched body organizationId must return 403').toBe(403)

      const adjustBodyMismatch = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountBId}/adjust`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { ...adjustPayload, organizationId: orgA },
        }),
      )
      expect(adjustBodyMismatch.status, 'POST adjust with mismatched body organizationId must return 403').toBe(403)

      const reorderBodyMismatch = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', REORDER_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { ids: [groupBId], organizationId: orgA },
        }),
      )
      expect(reorderBodyMismatch.status, 'POST reorder with mismatched body organizationId must return 403').toBe(403)

      // 6. Cross-org isolation + positive controls for authorized Org B.
      const explainOrgACross = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${EXPLAIN_TERMS_PATH}?customerId=${encodeURIComponent(companyAId!)}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(explainOrgACross.status, 'Org B user cannot explain terms for home Org A customer').toBe(404)

      const adjustOrgACross = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountAId}/adjust`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: adjustPayload,
        }),
      )
      expect(adjustOrgACross.status, 'Org B user cannot adjust home Org A credit account').toBe(404)

      const putTermsOk = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { paymentTermsDays: 21 },
        }),
      )
      expect(putTermsOk.status, 'Org B user PUT terms on Org B group should succeed').toBe(200)

      const getTermsOk = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${GROUPS_PATH}/${groupBId}/terms`, {
          token: splitToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(getTermsOk.status, 'split-role user GET terms with Org B selected should succeed').toBe(200)

      const explainOrgBOk = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${EXPLAIN_TERMS_PATH}?customerId=${encodeURIComponent(companyBId!)}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(explainOrgBOk.status, 'Org B user explain-terms for Org B customer should succeed').toBe(200)

      const adjustOrgBOk = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', `${CREDIT_ACCOUNTS_PATH}/${creditAccountBId}/adjust`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: adjustPayload,
        }),
      )
      expect(adjustOrgBOk.status, 'Org B user adjust for Org B credit account should succeed').toBe(200)
    } finally {
      await deleteCreditAccountsInDb([creditAccountAId, creditAccountBId])
      await deleteCustomerGroupMembershipIfExists(provisioning, superadmin, membershipAId)
      await deleteCustomerGroupMembershipIfExists(provisioning, superadmin, membershipBId)
      await deleteCustomerGroupIfExists(provisioning, superadmin, groupAId)
      await deleteCustomerGroupIfExists(provisioning, superadmin, groupBId)
      if (companyAId && orgA) {
        await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `${COMPANIES_PATH}?id=${encodeURIComponent(companyAId!)}`, {
            token: superadmin,
            selectedOrgId: orgA!,
          }),
        ).catch(() => undefined)
      }
      if (companyBId && orgB) {
        await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `${COMPANIES_PATH}?id=${encodeURIComponent(companyBId!)}`, {
            token: superadmin,
            selectedOrgId: orgB!,
          }),
        ).catch(() => undefined)
      }
      if (currencyAId && orgA) {
        await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `${CURRENCIES_PATH}?id=${encodeURIComponent(currencyAId!)}`, {
            token: superadmin,
            selectedOrgId: orgA!,
          }),
        ).catch(() => undefined)
      }
      if (currencyBId && orgB) {
        await withCredentialIsolatedRequest((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `${CURRENCIES_PATH}?id=${encodeURIComponent(currencyBId!)}`, {
            token: superadmin,
            selectedOrgId: orgB!,
          }),
        ).catch(() => undefined)
      }
      await deleteUserIfExists(provisioning, superadmin, orgBOnlyUserId)
      await deleteUserIfExists(provisioning, superadmin, splitRoleUserId)
      await deleteUserIfExists(provisioning, superadmin, emptyScopeUserId)
      await deleteRoleIfExists(provisioning, superadmin, roleA)
      await deleteRoleIfExists(provisioning, superadmin, roleB)
      await deleteRoleIfExists(provisioning, superadmin, emptyRole)
      await deleteOrganizationIfExists(provisioning, superadmin, orgA)
      await deleteOrganizationIfExists(provisioning, superadmin, orgB)
    }
  })
})
