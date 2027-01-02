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
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CODES_PATH,
  CODES_RELEASE_PATH,
  CODES_RESERVE_PATH,
  CODES_USE_PATH,
  CODES_VALIDATE_PATH,
  PROMOTIONS_FEATURES,
  PROMOTIONS_ORDER_PATH,
  PROMOTIONS_PATH,
  USAGE_REGISTER_PATH,
  USAGE_REVERT_PATH,
  codeGeneratePath,
  codeGeneratedPath,
  promotionDetailPath,
  promotionTreePath,
  uniqueStamp,
} from './helpers'

/**
 * TC-PROM-097 — Enforces authorized organization scope across promotions API routes
 * without falling back to raw home `auth.orgId`.
 *
 * Setup:
 * - Creates two sibling organizations in the same tenant: `orgA` (caller home org)
 *   and `orgB` (separate authorized org).
 * - Seeds a promotion, a static code, and a dynamic code in `orgA` as superadmin.
 * - Creates three non-superadmin users (all with home organization `orgA`):
 *   1. `orgBOnlyUser`: holds ONLY `roleB` (`organizations: [orgB]` with all promotions
 *      features). Under `om_selected_org=__all__`, the API dispatcher authorizes in
 *      `orgB`, so requests reach the route handlers and directly exercise single-org
 *      `__all__` rejection (400 `organization_scope_required`), rejected org selection
 *      (422 `organization_selection_invalid`), and cross-org isolation against `orgA`.
 *   2. `splitRoleUser`: holds `roleA` (`organizations: [orgA]`, `customers.people.view`)
 *      AND `roleB` (`organizations: [orgB]`, all promotions features). Exercises
 *      cross-role feature/org split (`orgA` -> 403, stale org -> 422, `orgB` -> 200/201).
 *   3. `emptyScopeUser`: holds `emptyRole` (`organizations: []`, all promotions
 *      features) -> 403 on writes and single-org routes.
 */

export const integrationMeta = {
  dependsOnModules: ['promotions'],
}

const ALL_ORGS = '__all__'
const SUMMARIES_PATH = '/api/promotions/summaries'
const EVALUATE_PATH = '/api/promotions/evaluate'
const PRODUCT_PAGE_PATH = '/api/promotions/product-page'
const DYNAMIC_LABELS_PATH = '/api/promotions/dynamic-labels'
const FREE_PRODUCTS_PATH = '/api/promotions/free-products'

const ALL_PROMOTIONS_FEATURES = [
  ...PROMOTIONS_FEATURES,
  'promotions.evaluate',
  'promotions.codes.manage',
  'promotions.codes.redeem',
  'promotions.usage.manage',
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

function buildEvaluatePayload(): Record<string, unknown> {
  return {
    items: [
      {
        lineId: randomUUID(),
        productId: randomUUID(),
        variantId: null,
        quantity: '1',
        unitPriceNet: '20.00',
        unitPriceGross: '24.60',
        priceIsPromotional: false,
      },
    ],
    currency: 'USD',
    evaluatedAt: new Date().toISOString(),
    buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
    customerOrderCount: null,
    cartWeight: null,
    codes: [],
  }
}

test('TC-PROM-097: promotions API routes enforce authorized organization scope without home-org fallback', async () => {
  test.setTimeout(120_000)

  const stamp = uniqueStamp()
  const password = `QaPromOrgScope1!${stamp.slice(-8)}`
  const createdPromotionIds: Array<{ id: string; orgId: string }> = []
  const createdCodeIds: Array<{ id: string; orgId: string }> = []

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

    try {
      orgA = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA Prom Scope Home A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(provisioning, superadmin, {
        name: `QA Prom Scope Authz B ${stamp}`,
        tenantId,
      })

      roleA = await createRoleFixture(provisioning, superadmin, {
        name: `qa-prom-scope-home-a-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleA,
        features: ['customers.people.view'],
        organizations: [orgA],
      })

      roleB = await createRoleFixture(provisioning, superadmin, {
        name: `qa-prom-scope-authz-b-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: roleB,
        features: ALL_PROMOTIONS_FEATURES,
        organizations: [orgB],
      })

      emptyRole = await createRoleFixture(provisioning, superadmin, {
        name: `qa-prom-scope-empty-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId: emptyRole,
        features: ALL_PROMOTIONS_FEATURES,
        organizations: [],
      })

      const orgBOnlyEmail = `qa-prom-orgb-${stamp}@test.invalid`
      orgBOnlyUserId = await createUserFixture(provisioning, superadmin, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [roleB],
      })
      const orgBOnlyToken = await withCredentialIsolatedRequest((authCtx) =>
        getAuthToken(authCtx, orgBOnlyEmail, password),
      )

      const splitEmail = `qa-prom-split-${stamp}@test.invalid`
      splitRoleUserId = await createUserFixture(provisioning, superadmin, {
        email: splitEmail,
        password,
        organizationId: orgA,
        roles: [roleA, roleB],
      })
      const splitToken = await withCredentialIsolatedRequest((authCtx) =>
        getAuthToken(authCtx, splitEmail, password),
      )

      const emptyEmail = `qa-prom-empty-${stamp}@test.invalid`
      emptyScopeUserId = await createUserFixture(provisioning, superadmin, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRole],
      })
      const emptyToken = await withCredentialIsolatedRequest((authCtx) =>
        getAuthToken(authCtx, emptyEmail, password),
      )

      // Seed fixtures in Org A as superadmin explicitly scoped to Org A.
      const createPromoARes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', PROMOTIONS_PATH, {
          token: superadmin,
          selectedOrgId: orgA!,
          data: { name: `QA OrgA Promo ${stamp}`, order: 1, active: true },
        }),
      )
      expect(createPromoARes.status, 'superadmin should create Org A promotion').toBe(201)
      const promoAId = expectId(createPromoARes.body?.id, 'orgA promotion id')
      createdPromotionIds.push({ id: promoAId, orgId: orgA })

      const promoADetailRes = await isolatedCall<{
        updatedAt?: string
        ruleGroupTree?: { id?: string } | null
      }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', promotionDetailPath(promoAId), {
          token: superadmin,
          selectedOrgId: orgA!,
        }),
      )
      expect(promoADetailRes.status).toBe(200)
      const promoAUpdatedAt = String(promoADetailRes.body?.updatedAt ?? '')
      const promoARootGroupId = expectId(promoADetailRes.body?.ruleGroupTree?.id, 'orgA root group id')

      const staticCodeAStr = `ORGA${stamp.replace(/[^A-Z0-9]/gi, '').slice(-8).toUpperCase()}`
      const createStaticCodeARes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', CODES_PATH, {
          token: superadmin,
          selectedOrgId: orgA!,
          data: {
            name: `QA OrgA Static ${stamp}`,
            type: 'static',
            code: staticCodeAStr,
            usage: 'unlimited',
            active: true,
          },
        }),
      )
      expect(createStaticCodeARes.status, 'superadmin should create Org A static code').toBe(201)
      const staticCodeAId = expectId(createStaticCodeARes.body?.id, 'orgA static code id')
      createdCodeIds.push({ id: staticCodeAId, orgId: orgA })

      const createDynCodeARes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', CODES_PATH, {
          token: superadmin,
          selectedOrgId: orgA!,
          data: {
            name: `QA OrgA Dynamic ${stamp}`,
            type: 'dynamic',
            amount: 3,
            usage: 'single',
            active: true,
          },
        }),
      )
      expect(createDynCodeARes.status, 'superadmin should create Org A dynamic code').toBe(201)
      const dynCodeAId = expectId(createDynCodeARes.body?.id, 'orgA dynamic code id')
      createdCodeIds.push({ id: dynCodeAId, orgId: orgA })

      const staleOrgId = randomUUID()
      const validTreePayload = {
        updatedAt: promoAUpdatedAt,
        root: { id: promoARootGroupId, operator: 'and', sortOrder: 0, rules: [], benefits: [], children: [] },
      }
      const validOrderPayload = { items: [{ id: promoAId, order: 5, updatedAt: promoAUpdatedAt }] }
      const validCodePayload = { codeString: staticCodeAStr, cartId: randomUUID(), customerId: null }
      const validUsePayload = {
        codeId: staticCodeAId,
        codeString: staticCodeAStr,
        cartId: randomUUID(),
        customerId: null,
        type: 'static',
      }
      const validUsageRegisterPayload = {
        orderId: `qa-org-scope-${stamp}`,
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [],
      }

      // 1. Empty scope (`organizations: []`) -> 403 across write & single-org routes.
      for (const probe of [
        { method: 'POST', path: PROMOTIONS_PATH, data: { name: `Empty ${stamp}`, order: 0, active: false } },
        { method: 'PUT', path: promotionTreePath(promoAId), data: validTreePayload },
        { method: 'PATCH', path: PROMOTIONS_ORDER_PATH, data: validOrderPayload },
        { method: 'POST', path: codeGeneratePath(dynCodeAId) },
        { method: 'POST', path: EVALUATE_PATH, data: buildEvaluatePayload() },
        { method: 'GET', path: DYNAMIC_LABELS_PATH },
        { method: 'POST', path: CODES_RESERVE_PATH, data: validCodePayload },
        { method: 'POST', path: USAGE_REGISTER_PATH, data: validUsageRegisterPayload },
      ]) {
        const res = await isolatedCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, probe.method, probe.path, {
            token: emptyToken,
            selectedOrgId: ALL_ORGS,
            ...(probe.data !== undefined ? { data: probe.data } : {}),
          }),
        )
        expect(res.status, `emptyScopeUser ${probe.method} ${probe.path} must return 403`).toBe(403)
      }

      // 2. Rejected organization selection -> 422 organization_selection_invalid (stale org) and 403/422 (unauthorized orgA).
      for (const probe of [
        { method: 'POST', path: PROMOTIONS_PATH, data: { name: `Stale ${stamp}`, order: 0, active: false } },
        { method: 'PUT', path: promotionTreePath(promoAId), data: validTreePayload },
        { method: 'PATCH', path: PROMOTIONS_ORDER_PATH, data: validOrderPayload },
        { method: 'POST', path: codeGeneratePath(dynCodeAId) },
        { method: 'GET', path: promotionDetailPath(promoAId) },
        { method: 'GET', path: codeGeneratedPath(dynCodeAId) },
        { method: 'GET', path: `${SUMMARIES_PATH}?ids=${encodeURIComponent(promoAId)}` },
        { method: 'GET', path: DYNAMIC_LABELS_PATH },
        { method: 'POST', path: EVALUATE_PATH, data: buildEvaluatePayload() },
        { method: 'POST', path: CODES_RESERVE_PATH, data: validCodePayload },
        { method: 'POST', path: USAGE_REGISTER_PATH, data: validUsageRegisterPayload },
      ]) {
        const staleRes = await isolatedCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, probe.method, probe.path, {
            token: orgBOnlyToken,
            selectedOrgId: staleOrgId,
            ...(probe.data !== undefined ? { data: probe.data } : {}),
          }),
        )
        expect(staleRes.status, `stale org ${probe.method} ${probe.path} must return 422`).toBe(422)
        expect(staleRes.body).toMatchObject({ code: 'organization_selection_invalid' })
        if (probe.method === 'GET') {
          expect(staleRes.headers['set-cookie'] ?? '', `GET 422 on ${probe.path} should expire stale org cookie`).toContain(
            'om_selected_org=;',
          )
        } else {
          expect(staleRes.headers['set-cookie'] ?? '', `${probe.method} 422 on ${probe.path} must not clear org cookie`).not.toContain(
            'om_selected_org=;',
          )
        }

        const splitOrgARes = await isolatedCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, probe.method, probe.path, {
            token: splitToken,
            selectedOrgId: orgA!,
            ...(probe.data !== undefined ? { data: probe.data } : {}),
          }),
        )
        expect([403, 422], `splitRoleUser on unauthorized orgA ${probe.method} ${probe.path} must fail closed`).toContain(
          splitOrgARes.status,
        )
      }

      // 3. Explicit `__all__` must fail closed with 400 organization_scope_required (no raw auth.orgId fallback).
      const blockedPromoName = `Blocked AllOrgs Promo ${stamp}`
      for (const probe of [
        { method: 'POST', path: PROMOTIONS_PATH, data: { name: blockedPromoName, order: 0, active: false } },
        { method: 'PUT', path: PROMOTIONS_PATH, data: { id: promoAId, name: 'Tampered AllOrgs' } },
        { method: 'DELETE', path: `${PROMOTIONS_PATH}?id=${encodeURIComponent(promoAId)}` },
        { method: 'PUT', path: promotionTreePath(promoAId), data: validTreePayload },
        { method: 'PATCH', path: PROMOTIONS_ORDER_PATH, data: validOrderPayload },
        {
          method: 'POST',
          path: CODES_PATH,
          data: { name: `Blocked AllOrgs Code ${stamp}`, type: 'static', code: `BLK${stamp.slice(-6).toUpperCase()}`, usage: 'unlimited', active: true },
        },
        {
          method: 'PUT',
          path: CODES_PATH,
          data: { id: staticCodeAId, name: 'Tampered AllOrgs Code' },
        },
        { method: 'DELETE', path: `${CODES_PATH}?id=${encodeURIComponent(staticCodeAId)}` },
        { method: 'POST', path: codeGeneratePath(dynCodeAId) },
        { method: 'POST', path: EVALUATE_PATH, data: buildEvaluatePayload() },
        { method: 'POST', path: PRODUCT_PAGE_PATH, data: { skus: ['UNKNOWN-SKU'] } },
        { method: 'GET', path: DYNAMIC_LABELS_PATH },
        { method: 'POST', path: FREE_PRODUCTS_PATH, data: buildEvaluatePayload() },
        { method: 'POST', path: CODES_RESERVE_PATH, data: validCodePayload },
        { method: 'POST', path: CODES_VALIDATE_PATH, data: validCodePayload },
        { method: 'POST', path: CODES_USE_PATH, data: validUsePayload },
        { method: 'POST', path: CODES_RELEASE_PATH, data: validCodePayload },
        { method: 'POST', path: USAGE_REGISTER_PATH, data: validUsageRegisterPayload },
        { method: 'POST', path: USAGE_REVERT_PATH, data: { orderId: `qa-org-scope-${stamp}` } },
      ]) {
        const allRes = await isolatedCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, probe.method, probe.path, {
            token: orgBOnlyToken,
            selectedOrgId: ALL_ORGS,
            ...(probe.data !== undefined ? { data: probe.data } : {}),
          }),
        )
        expect(allRes.status, `orgBOnlyUser under __all__ ${probe.method} ${probe.path} must return 400`).toBe(400)
        expect(allRes.body).toMatchObject({ code: 'organization_scope_required' })
      }

      // 4. Cross-org isolation when scoped to authorized Org B: Org A records are never visible or mutable.
      const detailAFromB = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', promotionDetailPath(promoAId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(detailAFromB.status, 'Org A promotion detail from Org B scope must 404').toBe(404)

      const treeAFromB = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', promotionTreePath(promoAId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: validTreePayload,
        }),
      )
      expect(treeAFromB.status, 'Org A tree PUT from Org B scope must 404').toBe(404)

      const orderAFromB = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PATCH', PROMOTIONS_ORDER_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: validOrderPayload,
        }),
      )
      expect(orderAFromB.status, 'Org A order PATCH from Org B scope must 404').toBe(404)

      const generateAFromB = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', codeGeneratePath(dynCodeAId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(generateAFromB.status, 'Org A dynamic code generate from Org B scope must 404').toBe(404)

      const generatedAFromB = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', codeGeneratedPath(dynCodeAId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(generatedAFromB.status, 'Org A generated codes list from Org B scope must 404').toBe(404)

      const summariesAFromB = await isolatedCall<{ items?: unknown[] }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${SUMMARIES_PATH}?ids=${encodeURIComponent(promoAId)}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(summariesAFromB.status).toBe(200)
      expect(summariesAFromB.body?.items ?? []).toHaveLength(0)

      const validateCodeAFromB = await isolatedCall<{ valid?: boolean; reason?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', CODES_VALIDATE_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: validCodePayload,
        }),
      )
      expect(validateCodeAFromB.status).toBe(200)
      expect(validateCodeAFromB.body).toEqual({ valid: false, reason: 'code_invalid' })

      // Forged body/query organizationId pointing to Org A must be rejected with 403.
      const forgedCreateRes = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', PROMOTIONS_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { name: `Forged Body OrgA ${stamp}`, order: 0, active: false, organizationId: orgA },
        }),
      )
      expect(forgedCreateRes.status, 'POST /api/promotions with foreign body organizationId must return 403').toBe(403)

      const forgedDeleteQueryRes = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          `${PROMOTIONS_PATH}?id=${encodeURIComponent(promoAId)}&organizationId=${encodeURIComponent(orgA!)}`,
          { token: orgBOnlyToken, selectedOrgId: orgB! },
        ),
      )
      expect(forgedDeleteQueryRes.status, 'DELETE /api/promotions with foreign query organizationId must return 403').toBe(403)

      const forgedCodeDeleteBodyRes = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'DELETE', `${CODES_PATH}?id=${encodeURIComponent(staticCodeAId)}`, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { organizationId: orgA },
        }),
      )
      expect(forgedCodeDeleteBodyRes.status, 'DELETE /api/promotions/codes with foreign body organizationId must return 403').toBe(403)

      // 5. Authorized Org B writes succeed and land strictly in Org B (invisible in Org A).
      const createPromoBRes = await isolatedCall<{ id?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', PROMOTIONS_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { name: `QA OrgB Promo ${stamp}`, order: 2, active: true },
        }),
      )
      expect(createPromoBRes.status, 'orgBOnlyUser should create promotion in authorized Org B').toBe(201)
      const promoBId = expectId(createPromoBRes.body?.id, 'orgB promotion id')
      createdPromotionIds.push({ id: promoBId, orgId: orgB })

      const promoBDetail = await isolatedCall<{
        organizationId?: string
        updatedAt?: string
        ruleGroupTree?: { id?: string } | null
      }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', promotionDetailPath(promoBId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(promoBDetail.status).toBe(200)
      expect(promoBDetail.body?.organizationId).toBe(orgB)
      const promoBRootGroupId = expectId(promoBDetail.body?.ruleGroupTree?.id, 'orgB root group id')

      const treeBRes = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', promotionTreePath(promoBId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: {
            updatedAt: promoBDetail.body?.updatedAt,
            root: { id: promoBRootGroupId, operator: 'and', sortOrder: 0, rules: [], benefits: [], children: [] },
          },
        }),
      )
      expect(treeBRes.status, 'orgBOnlyUser should reconcile tree in authorized Org B').toBe(200)

      const promoBAfterTree = await isolatedCall<{ updatedAt?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', promotionDetailPath(promoBId), {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(promoBAfterTree.status).toBe(200)

      const orderBRes = await isolatedCall<{ updated?: string[] }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PATCH', PROMOTIONS_ORDER_PATH, {
          token: orgBOnlyToken,
          selectedOrgId: orgB!,
          data: { items: [{ id: promoBId, order: 7, updatedAt: promoBAfterTree.body?.updatedAt }] },
        }),
      )
      expect(orderBRes.status, 'orgBOnlyUser should reorder promotion in authorized Org B').toBe(200)
      expect(orderBRes.body?.updated).toEqual([promoBId])

      const promoBInOrgA = await isolatedCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', promotionDetailPath(promoBId), {
          token: superadmin,
          selectedOrgId: orgA!,
        }),
      )
      expect(promoBInOrgA.status, 'Org B promotion must not be visible when scoped to Org A').toBe(404)

      // Confirm Org A has no leaked promotions from rejected __all__/stale writes.
      const orgAList = await isolatedCall<{ items?: Array<{ name?: string }> }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${PROMOTIONS_PATH}?search=${encodeURIComponent(blockedPromoName)}`, {
          token: superadmin,
          selectedOrgId: orgA!,
        }),
      )
      expect(orgAList.status).toBe(200)
      expect(orgAList.body?.items ?? []).toHaveLength(0)

      // Confirm Org A promotion survived untouched.
      const promoASurvivor = await isolatedCall<{ id?: string; order?: number }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', promotionDetailPath(promoAId), {
          token: superadmin,
          selectedOrgId: orgA!,
        }),
      )
      expect(promoASurvivor.status).toBe(200)
      expect(promoASurvivor.body?.order).toBe(1)
    } finally {
      for (const item of [...createdPromotionIds].reverse()) {
        await isolatedCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `${PROMOTIONS_PATH}?id=${encodeURIComponent(item.id)}`, {
            token: superadmin,
            selectedOrgId: item.orgId,
          }),
        ).catch(() => undefined)
      }
      for (const item of [...createdCodeIds].reverse()) {
        await isolatedCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `${CODES_PATH}?id=${encodeURIComponent(item.id)}`, {
            token: superadmin,
            selectedOrgId: item.orgId,
          }),
        ).catch(() => undefined)
      }
      await deleteUserIfExists(provisioning, superadmin, emptyScopeUserId)
      await deleteUserIfExists(provisioning, superadmin, splitRoleUserId)
      await deleteUserIfExists(provisioning, superadmin, orgBOnlyUserId)
      await deleteRoleIfExists(provisioning, superadmin, emptyRole)
      await deleteRoleIfExists(provisioning, superadmin, roleB)
      await deleteRoleIfExists(provisioning, superadmin, roleA)
      await deleteOrganizationIfExists(provisioning, superadmin, orgB)
      await deleteOrganizationIfExists(provisioning, superadmin, orgA)
    }
  })
})
