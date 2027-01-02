import { randomInt, randomUUID } from 'node:crypto'
import { expect, test, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteIngestedPhoneCallFixture,
  ingestPhoneCallFixture,
  readRawTranscriptRows,
  recordTranscriptFixture,
} from './helpers/phoneCallsFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'phone_calls'],
}

const ALL_ORGS = '__all__'
const CALLS_PATH = '/api/phone_calls/calls'

type CallListBody = {
  items?: Array<{ id?: string; external_call_id?: string | null; organization_id?: string | null }>
}

type CallDetailBody = {
  call?: { id?: string; organizationId?: string }
  activeTranscript?: { version?: number } | null
}

type TranscriptBody = {
  phoneCallId?: string
  version?: number
  text?: string
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

/**
 * TC-PHONE-CALLS-AUTHORIZED-ORG-SCOPE — verifies fail-closed authorized organization scope
 * across all phone_calls API routes:
 * - GET /api/phone_calls/calls
 * - GET /api/phone_calls/calls/:id
 * - GET /api/phone_calls/calls/:id/transcript
 * - DELETE /api/phone_calls/calls/:id/transcripts
 */
test.describe('TC-PHONE-CALLS-AUTHORIZED-ORG-SCOPE: phone_calls authorized organization scope', () => {
  test('enforces authorized org scope, 404 non-oracle semantics, and fail-closed rejected selections', async ({ request }) => {
    test.slow()
    test.setTimeout(180_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = 'PhoneScope01!Pass'

    let superToken: string | null = null
    let tenantId: string | null = null
    let orgA: string | null = null
    let orgB: string | null = null
    let orgC: string | null = null
    let superUserId: string | null = null
    let callAId: string | null = null
    let callBId: string | null = null
    const userIds: string[] = []
    const roleIds: string[] = []

    try {
      superToken = await getAuthToken(request, 'superadmin')
      const superScope = getTokenScope(superToken)
      tenantId = superScope.tenantId
      orgA = superScope.organizationId
      superUserId = superScope.userId

      orgB = await createOrganizationFixture(request, superToken, {
        name: `qa-phone-scope-orgB-${stamp}`,
        tenantId,
      })
      orgC = await createOrganizationFixture(request, superToken, {
        name: `qa-phone-scope-orgC-${stamp}`,
        tenantId,
      })

      const scopeA = { tenantId, organizationId: orgA, userId: superUserId }
      const scopeB = { tenantId, organizationId: orgB, userId: superUserId }

      callAId = (await ingestPhoneCallFixture(scopeA, {
        providerKey: `qa-scope-${stamp}`,
        externalCallId: `qa-phone-scope-orgA-${stamp}`,
        direction: 'inbound',
        status: 'completed',
        participants: [{ role: 'caller', displayName: `Caller A ${stamp}` }],
        rawPayload: { source: 'TC-PHONE-CALLS-AUTHORIZED-ORG-SCOPE', org: 'A' },
      })).phoneCallId
      await recordTranscriptFixture(scopeA, {
        phoneCallId: callAId,
        providerKey: `qa-scope-${stamp}`,
        segments: [{ role: 'caller', startSec: 0, text: `OrgA secret transcript ${stamp}` }],
      })

      callBId = (await ingestPhoneCallFixture(scopeB, {
        providerKey: `qa-scope-${stamp}`,
        externalCallId: `qa-phone-scope-orgB-${stamp}`,
        direction: 'inbound',
        status: 'completed',
        participants: [{ role: 'caller', displayName: `Caller B ${stamp}` }],
        rawPayload: { source: 'TC-PHONE-CALLS-AUTHORIZED-ORG-SCOPE', org: 'B' },
      })).phoneCallId
      await recordTranscriptFixture(scopeB, {
        phoneCallId: callBId,
        providerKey: `qa-scope-${stamp}`,
        segments: [{ role: 'caller', startSec: 0, text: `OrgB authorized transcript ${stamp}` }],
      })

      // Role granting full phone_calls access ONLY in orgB.
      const roleOrgBId = await createRoleFixture(request, superToken, {
        name: `qa_phone_scope_orgB_${stamp}`,
        tenantId,
      })
      roleIds.push(roleOrgBId)
      await setRoleAclFeatures(request, superToken, {
        roleId: roleOrgBId,
        features: ['phone_calls.view', 'phone_calls.transcript.view', 'phone_calls.manage'],
        organizations: [orgB],
      })

      // Role in orgA WITHOUT phone_calls.* permissions (for feature-scoped rejection test).
      const roleOrgAEmptyId = await createRoleFixture(request, superToken, {
        name: `qa_phone_scope_orgA_no_calls_${stamp}`,
        tenantId,
      })
      roleIds.push(roleOrgAEmptyId)
      await setRoleAclFeatures(request, superToken, {
        roleId: roleOrgAEmptyId,
        features: ['dashboards.view'],
        organizations: [orgA],
      })

      // User 1: homed in orgA, authorized ONLY in orgB.
      const orgBOnlyEmail = `qa-phone-scope-orgb-${stamp}@acme.com`
      userIds.push(await createUserFixture(request, superToken, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgA,
        roles: [roleOrgBId],
      }))
      const orgBOnlyToken = await getAuthToken(request, orgBOnlyEmail, password)

      // User 2: homed in orgA, dual-role (orgA lacks phone_calls.*, orgB has phone_calls.*).
      const dualRoleEmail = `qa-phone-scope-dual-${stamp}@acme.com`
      userIds.push(await createUserFixture(request, superToken, {
        email: dualRoleEmail,
        password,
        organizationId: orgA,
        roles: [roleOrgAEmptyId, roleOrgBId],
      }))
      const dualRoleToken = await getAuthToken(request, dualRoleEmail, password)

      // Capture baseline 404 body for missing call to verify non-oracle parity.
      const missingRes = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${randomUUID()}`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(missingRes.status()).toBe(404)
      const missingBody = await readJsonSafe<Record<string, unknown>>(missingRes)

      // 1. Authorized orgB succeeds across list, detail, and transcript.
      const listOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${CALLS_PATH}?q=${encodeURIComponent(stamp)}&pageSize=100`,
        { token: orgBOnlyToken, selectedOrgId: orgB },
      )
      expect(listOrgB.status()).toBe(200)
      const listOrgBItems = (await readJsonSafe<CallListBody>(listOrgB))?.items ?? []
      expect(listOrgBItems.map((item) => item.id)).toContain(callBId)
      expect(listOrgBItems.map((item) => item.id)).not.toContain(callAId)

      const detailOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callBId}`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(detailOrgB.status()).toBe(200)
      expect((await readJsonSafe<CallDetailBody>(detailOrgB))?.call?.organizationId).toBe(orgB)

      const transcriptOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callBId}/transcript`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(transcriptOrgB.status()).toBe(200)
      expect((await readJsonSafe<TranscriptBody>(transcriptOrgB))?.text).toContain(`OrgB authorized transcript ${stamp}`)

      // 2. Cross-org access to orgA call while scoped to orgB returns 404 (no existence oracle).
      const crossDetail = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(crossDetail.status(), 'cross-org detail must return 404').toBe(404)
      expect(await readJsonSafe(crossDetail)).toEqual(missingBody)

      const crossTranscript = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(crossTranscript.status(), 'cross-org transcript must return 404').toBe(404)
      expect(await readJsonSafe(crossTranscript)).toEqual(missingBody)

      const crossErase = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(crossErase.status(), 'cross-org transcript erase must return 404').toBe(404)
      expect(await readJsonSafe(crossErase)).toEqual(missingBody)
      expect(await readRawTranscriptRows(callAId), 'orgA transcript must remain intact').toHaveLength(1)

      // 3. Selecting unauthorized home orgA or unrelated orgC fails closed (403/422) on all 4 routes.
      for (const forbiddenOrgId of [orgA, orgC]) {
        const listForbidden = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `${CALLS_PATH}?q=${encodeURIComponent(stamp)}`,
          { token: orgBOnlyToken, selectedOrgId: forbiddenOrgId },
        )
        expect([403, 422]).toContain(listForbidden.status())

        const detailForbidden = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}`, {
          token: orgBOnlyToken,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(detailForbidden.status())

        const transcriptForbidden = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
          token: orgBOnlyToken,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(transcriptForbidden.status())

        const eraseForbidden = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
          token: orgBOnlyToken,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(eraseForbidden.status())
      }
      expect(await readRawTranscriptRows(callAId), 'orgA transcript must remain intact after unauthorized selections').toHaveLength(1)

      // 3b. Unselected request (no om_selected_org cookie) for user homed in orgA with access only in orgB
      //     must NEVER fall back to home orgA.
      await withCredentialIsolatedRequest(async (isolated) => {
        const unselectedList = await apiRequest(
          isolated,
          'GET',
          `${CALLS_PATH}?q=${encodeURIComponent(stamp)}&pageSize=100`,
          { token: orgBOnlyToken },
        )
        if (unselectedList.status() === 200) {
          const items = (await readJsonSafe<CallListBody>(unselectedList))?.items ?? []
          expect(items.map((item) => item.id)).not.toContain(callAId)
        } else {
          expect(unselectedList.status()).toBe(403)
        }

        const unselectedDetailA = await apiRequest(isolated, 'GET', `${CALLS_PATH}/${callAId}`, {
          token: orgBOnlyToken,
        })
        expect([403, 404]).toContain(unselectedDetailA.status())

        const unselectedTranscriptA = await apiRequest(isolated, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
          token: orgBOnlyToken,
        })
        expect([403, 404]).toContain(unselectedTranscriptA.status())

        const unselectedEraseA = await apiRequest(isolated, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
          token: orgBOnlyToken,
        })
        expect([403, 404]).toContain(unselectedEraseA.status())
      })
      expect(await readRawTranscriptRows(callAId), 'orgA transcript must remain intact after unselected requests').toHaveLength(1)

      // 4. Dual-role user selecting orgA (valid org, lacks phone_calls.*) fails closed with 403 without clearing cookie.
      const dualListA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${CALLS_PATH}?q=${encodeURIComponent(stamp)}`,
        { token: dualRoleToken, selectedOrgId: orgA },
      )
      expect(dualListA.status(), 'dual-role user selecting orgA without phone_calls.view must get 403 on list').toBe(403)
      expect(hasExpiredSelectedOrgCookie(dualListA), 'feature-rejected list must NOT clear cookie').toBe(false)

      const dualDetailA = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}`, {
        token: dualRoleToken,
        selectedOrgId: orgA,
      })
      expect(dualDetailA.status(), 'dual-role user selecting orgA without phone_calls.view must get 403').toBe(403)
      expect(hasExpiredSelectedOrgCookie(dualDetailA), 'feature-rejected selection must NOT clear cookie').toBe(false)

      const dualTranscriptA = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
        token: dualRoleToken,
        selectedOrgId: orgA,
      })
      expect(dualTranscriptA.status()).toBe(403)
      expect(hasExpiredSelectedOrgCookie(dualTranscriptA)).toBe(false)

      const dualEraseA = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
        token: dualRoleToken,
        selectedOrgId: orgA,
      })
      expect(dualEraseA.status()).toBe(403)
      expect(hasExpiredSelectedOrgCookie(dualEraseA)).toBe(false)
      expect(await readRawTranscriptRows(callAId)).toHaveLength(1)

      // 5. Stale/non-existent org selection returns 422 organization_selection_invalid
      //    and clears om_selected_org on GET routes only (never on DELETE).
      const staleOrgId = randomUUID()

      const staleList = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}?q=${encodeURIComponent(stamp)}`, {
        token: superToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleList.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleList))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleList), 'stale GET list must clear om_selected_org cookie').toBe(true)

      const staleDetail = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}`, {
        token: superToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleDetail.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleDetail))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleDetail), 'stale GET detail must clear om_selected_org cookie').toBe(true)

      const staleTranscript = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
        token: superToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleTranscript.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleTranscript))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleTranscript), 'stale GET transcript must clear om_selected_org cookie').toBe(true)

      const staleErase = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
        token: superToken,
        selectedOrgId: staleOrgId,
      })
      expect(staleErase.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleErase))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleErase), 'stale DELETE transcripts must NOT clear om_selected_org cookie').toBe(false)
      expect(await readRawTranscriptRows(callAId)).toHaveLength(1)

      // 6. Superadmin explicitly narrowed to orgB cannot read/erase orgA call (404).
      const superDetailOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callBId}`, {
        token: superToken,
        selectedOrgId: orgB,
      })
      expect(superDetailOrgB.status()).toBe(200)

      const superDetailOrgAWhenOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}`, {
        token: superToken,
        selectedOrgId: orgB,
      })
      expect(superDetailOrgAWhenOrgB.status()).toBe(404)

      const superTranscriptOrgAWhenOrgB = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
        token: superToken,
        selectedOrgId: orgB,
      })
      expect(superTranscriptOrgAWhenOrgB.status()).toBe(404)

      const superEraseOrgAWhenOrgB = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
        token: superToken,
        selectedOrgId: orgB,
      })
      expect(superEraseOrgAWhenOrgB.status()).toBe(404)
      expect(await readRawTranscriptRows(callAId)).toHaveLength(1)

      // 7. All-organizations (__all__) for orgB-only user scopes strictly to authorized orgB.
      const allOrgsList = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${CALLS_PATH}?q=${encodeURIComponent(stamp)}&pageSize=100`,
        { token: orgBOnlyToken, selectedOrgId: ALL_ORGS },
      )
      expect(allOrgsList.status()).toBe(200)
      const allOrgsItems = (await readJsonSafe<CallListBody>(allOrgsList))?.items ?? []
      expect(allOrgsItems.map((item) => item.id)).toContain(callBId)
      expect(allOrgsItems.map((item) => item.id)).not.toContain(callAId)

      const allOrgsDetailA = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}`, {
        token: orgBOnlyToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsDetailA.status()).toBe(404)

      const allOrgsTranscriptA = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
        token: orgBOnlyToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsTranscriptA.status()).toBe(404)

      const allOrgsEraseA = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callAId}/transcripts`, {
        token: orgBOnlyToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsEraseA.status()).toBe(404)
      expect(await readRawTranscriptRows(callAId)).toHaveLength(1)

      const allOrgsDetailB = await apiRequestWithSelectedOrg(request, 'GET', `${CALLS_PATH}/${callBId}`, {
        token: orgBOnlyToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsDetailB.status()).toBe(200)

      // 8. Authorized orgB erase succeeds and leaves orgA untouched.
      const eraseOrgB = await apiRequestWithSelectedOrg(request, 'DELETE', `${CALLS_PATH}/${callBId}/transcripts`, {
        token: orgBOnlyToken,
        selectedOrgId: orgB,
      })
      expect(eraseOrgB.status()).toBe(200)
      expect(await readRawTranscriptRows(callBId)).toHaveLength(0)
      expect(await readRawTranscriptRows(callAId)).toHaveLength(1)

      // Sanity check: superadmin without org narrowing can still read orgA transcript.
      const superReadA = await apiRequest(request, 'GET', `${CALLS_PATH}/${callAId}/transcript`, {
        token: superToken,
      })
      expect(superReadA.status()).toBe(200)
    } finally {
      if (tenantId && superUserId) {
        if (orgA && callAId) {
          await deleteIngestedPhoneCallFixture({ tenantId, organizationId: orgA, userId: superUserId }, callAId)
            .catch(() => undefined)
        }
        if (orgB && callBId) {
          await deleteIngestedPhoneCallFixture({ tenantId, organizationId: orgB, userId: superUserId }, callBId)
            .catch(() => undefined)
        }
      }
      for (const userId of userIds) await deleteUserIfExists(request, superToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superToken, roleId)
      await deleteOrganizationIfExists(request, superToken, orgC)
      await deleteOrganizationIfExists(request, superToken, orgB)
    }
  })
})
