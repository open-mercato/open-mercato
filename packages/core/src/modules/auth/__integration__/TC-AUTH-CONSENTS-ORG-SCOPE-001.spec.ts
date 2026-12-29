import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import {
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  computeConsentEventIntegrityHash,
  computeConsentStateIntegrityHash,
  deriveConsentSubjectRef,
  generateConsentSubjectSalt,
} from '@open-mercato/core/modules/auth/lib/consentIntegrity'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory'],
}

async function seedConsentAndEvent(params: {
  userId: string
  tenantId: string
  organizationId: string
  consentType: string
  subjectSalt: string
  idempotencyKey: string
  occurredAt: Date
}): Promise<string> {
  const subjectRef = deriveConsentSubjectRef(params.subjectSalt, params.userId)
  const stateHash = computeConsentStateIntegrityHash({
    userId: params.userId,
    tenantId: params.tenantId,
    consentType: params.consentType,
    isGranted: true,
    grantedAt: params.occurredAt,
    withdrawnAt: null,
    ipAddress: null,
    source: 'onboarding',
    documentId: null,
    documentKind: null,
    documentVersion: null,
    documentContentHash: null,
  })
  const eventHash = computeConsentEventIntegrityHash({
    subjectRef,
    labelKey: null,
    labelHash: null,
    tenantId: params.tenantId,
    consentType: params.consentType,
    action: 'granted',
    occurredAt: params.occurredAt,
    source: 'onboarding',
    documentId: null,
    documentKind: null,
    documentVersion: null,
    documentContentHash: null,
  })

  await withClient(async (client) => {
    const existingSubject = await client.query<{ id: string }>(
      'select id from consent_subjects where user_id = $1 and tenant_id = $2',
      [params.userId, params.tenantId],
    )
    if (existingSubject.rows.length === 0) {
      await client.query(
        `insert into consent_subjects (id, user_id, tenant_id, subject_salt, created_at)
         values (gen_random_uuid(), $1, $2, $3, now())`,
        [params.userId, params.tenantId, params.subjectSalt],
      )
    }
    await client.query(
      `insert into user_consents
         (id, user_id, tenant_id, organization_id, consent_type, is_granted, granted_at, source, ip_address, integrity_hash, created_at)
       values (gen_random_uuid(), $1, $2, $3, $4, true, $5, 'onboarding', null, $6, $5)`,
      [params.userId, params.tenantId, params.organizationId, params.consentType, params.occurredAt, stateHash],
    )
    await client.query(
      `insert into consent_events
         (id, subject_ref, tenant_id, organization_id, consent_type, action, occurred_at, source, ip_address, idempotency_key, integrity_hash, created_at)
       values (gen_random_uuid(), $1, $2, $3, $4, 'granted', $5, 'onboarding', null, $6, $7, $5)`,
      [subjectRef, params.tenantId, params.organizationId, params.consentType, params.occurredAt, params.idempotencyKey, eventHash],
    )
  })

  return subjectRef
}

async function cleanupConsents(userIds: Array<string | null>, subjectRefs: string[]): Promise<void> {
  const validUserIds = userIds.filter((id): id is string => Boolean(id))
  const validRefs = Array.from(new Set(subjectRefs.filter(Boolean)))
  if (validUserIds.length === 0 && validRefs.length === 0) return
  await withClient(async (client) => {
    if (validUserIds.length > 0) {
      await client.query('delete from consent_subjects where user_id = any($1::uuid[])', [validUserIds])
      await client.query('delete from user_consents where user_id = any($1::uuid[])', [validUserIds])
    }
    if (validRefs.length > 0) {
      await client.query('delete from consent_events where subject_ref = any($1::text[])', [validRefs])
    }
  }).catch(() => undefined)
}

/**
 * TC-AUTH-CONSENTS-ORG-SCOPE-001 (GHSA-gc7f-6wj9-chc2):
 * Verifies authorized selected-organization scoping for:
 * - GET /api/auth/users/consents
 * - GET /api/auth/users/consents/events
 *
 * Ensures neither route falls back to raw home `auth.orgId`, rejects explicitly empty
 * and invalid organization selections, and scopes consent & event queries strictly to
 * the authorized organization scope.
 */
test.describe('TC-AUTH-CONSENTS-ORG-SCOPE-001: user consents and consent events organization scoping', () => {
  test('enforces authorized selected organization scope across consents and consent events routes', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = `${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
    const password = 'StrongSecret123!'

    let orgA: string | null = null
    let orgB: string | null = null
    let orgC: string | null = null
    let roleAListOnly: string | null = null
    let roleBEdit: string | null = null
    let targetUserBId: string | null = null
    let targetUserAId: string | null = null
    let crossOrgActorId: string | null = null
    let orgBOnlyActorId: string | null = null
    let emptyScopeActorId: string | null = null
    const recordedSubjectRefs: string[] = []

    try {
      orgA = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-CONSENTS-SCOPE Org A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-CONSENTS-SCOPE Org B ${stamp}`,
        tenantId,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-CONSENTS-SCOPE Org C ${stamp}`,
        tenantId,
      })

      roleAListOnly = await createRoleFixture(request, superadminToken, {
        name: `qa-consents-scope-list-a-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleAListOnly,
        features: ['auth.users.list'],
        organizations: [orgA],
      })

      roleBEdit = await createRoleFixture(request, superadminToken, {
        name: `qa-consents-scope-edit-b-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleBEdit,
        features: ['auth.users.edit'],
        organizations: [orgB],
      })

      targetUserBId = await createUserFixture(request, superadminToken, {
        email: `qa-consents-scope-target-b-${stamp}@example.test`,
        password,
        organizationId: orgB,
        roles: [],
        name: `QA Consents Target B ${stamp}`,
      })
      targetUserAId = await createUserFixture(request, superadminToken, {
        email: `qa-consents-scope-target-a-${stamp}@example.test`,
        password,
        organizationId: orgA,
        roles: [],
        name: `QA Consents Target A ${stamp}`,
      })

      // Seed consents & events on targetUserB in BOTH Org B (`terms`) and Org A (`marketing_email`).
      const targetUserBSalt = generateConsentSubjectSalt()
      recordedSubjectRefs.push(await seedConsentAndEvent({
        userId: targetUserBId,
        tenantId,
        organizationId: orgB,
        consentType: 'terms',
        subjectSalt: targetUserBSalt,
        idempotencyKey: `tc-consents-scope:${stamp}:b:terms`,
        occurredAt: new Date('2026-12-10T10:00:00.000Z'),
      }))
      recordedSubjectRefs.push(await seedConsentAndEvent({
        userId: targetUserBId,
        tenantId,
        organizationId: orgA,
        consentType: 'marketing_email',
        subjectSalt: targetUserBSalt,
        idempotencyKey: `tc-consents-scope:${stamp}:b:marketing-org-a`,
        occurredAt: new Date('2026-12-10T11:00:00.000Z'),
      }))

      const targetUserASalt = generateConsentSubjectSalt()
      recordedSubjectRefs.push(await seedConsentAndEvent({
        userId: targetUserAId,
        tenantId,
        organizationId: orgA,
        consentType: 'privacy',
        subjectSalt: targetUserASalt,
        idempotencyKey: `tc-consents-scope:${stamp}:a:privacy`,
        occurredAt: new Date('2026-12-10T12:00:00.000Z'),
      }))

      // Actor with home Org A (list-only) and auth.users.edit ONLY in Org B.
      const crossOrgActorEmail = `qa-consents-scope-actor-${stamp}@example.test`
      crossOrgActorId = await createUserFixture(request, superadminToken, {
        email: crossOrgActorEmail,
        password,
        organizationId: orgA,
        roles: [roleAListOnly, roleBEdit],
        name: `QA Cross-Org Actor ${stamp}`,
      })

      // Actor whose ONLY authorized organization is Org B.
      const orgBOnlyActorEmail = `qa-consents-scope-orgb-only-${stamp}@example.test`
      orgBOnlyActorId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyActorEmail,
        password,
        organizationId: orgB,
        roles: [roleBEdit],
        name: `QA Org B Only Actor ${stamp}`,
      })

      // Actor with auth.users.edit and explicitly empty organization scope (`[]`).
      const emptyScopeActorEmail = `qa-consents-scope-empty-${stamp}@example.test`
      emptyScopeActorId = await createUserFixture(request, superadminToken, {
        email: emptyScopeActorEmail,
        password,
        organizationId: orgA,
        roles: [],
        name: `QA Empty Scope Actor ${stamp}`,
      })
      await setUserAclInDb({
        userId: emptyScopeActorId,
        tenantId,
        features: ['auth.users.edit'],
        organizations: [],
      })

      const crossOrgToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, crossOrgActorEmail, password),
      )
      const orgBOnlyToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, orgBOnlyActorEmail, password),
      )
      const emptyScopeToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, emptyScopeActorEmail, password),
      )

      // 1. Selecting Org B reads ONLY Org B's consents and events for targetUserB (never leaks home Org A rows).
      await withCredentialIsolatedRequest(async (iso) => {
        const consentsOrgBRes = await apiRequestWithSelectedOrg(
          iso,
          'GET',
          `/api/auth/users/consents?userId=${encodeURIComponent(targetUserBId!)}`,
          { token: crossOrgToken, selectedOrgId: orgB! },
        )
        expect(consentsOrgBRes.status(), 'selecting authorized Org B must return 200 for consents').toBe(200)
        const consentsOrgBBody = await readJsonSafe<{
          ok?: boolean
          items?: Array<{ consentType: string }>
        }>(consentsOrgBRes)
        expect(consentsOrgBBody?.ok).toBe(true)
        const consentTypes = (consentsOrgBBody?.items ?? []).map((item) => item.consentType)
        expect(consentTypes, 'must include Org B terms consent').toContain('terms')
        expect(consentTypes, 'must NOT leak home Org A marketing_email consent').not.toContain('marketing_email')

        const eventsOrgBRes = await apiRequestWithSelectedOrg(
          iso,
          'GET',
          `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserBId!)}&page=1&pageSize=20`,
          { token: crossOrgToken, selectedOrgId: orgB! },
        )
        expect(eventsOrgBRes.status(), 'selecting authorized Org B must return 200 for consent events').toBe(200)
        const eventsOrgBBody = await readJsonSafe<{
          ok?: boolean
          total?: number
          items?: Array<{ consentType: string }>
        }>(eventsOrgBRes)
        expect(eventsOrgBBody?.ok).toBe(true)
        expect(eventsOrgBBody?.total).toBe(1)
        const eventTypes = (eventsOrgBBody?.items ?? []).map((item) => item.consentType)
        expect(eventTypes).toEqual(['terms'])
        expect(eventTypes, 'must NOT leak home Org A consent event').not.toContain('marketing_email')

        // 2. Selecting Org B cannot read targetUserA (whose user org is Org A).
        const foreignTargetConsents = await apiRequestWithSelectedOrg(
          iso,
          'GET',
          `/api/auth/users/consents?userId=${encodeURIComponent(targetUserAId!)}`,
          { token: crossOrgToken, selectedOrgId: orgB! },
        )
        expect(foreignTargetConsents.status(), 'target user in unauthorized home Org A must be 403').toBe(403)

        const foreignTargetEvents = await apiRequestWithSelectedOrg(
          iso,
          'GET',
          `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserAId!)}`,
          { token: crossOrgToken, selectedOrgId: orgB! },
        )
        expect(foreignTargetEvents.status(), 'events for target user in unauthorized home Org A must be 403').toBe(403)

        // 3. Selecting home Org A (lacking auth.users.edit) is rejected with 403 on both routes.
        for (const path of [
          `/api/auth/users/consents?userId=${encodeURIComponent(targetUserBId!)}`,
          `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserBId!)}`,
          `/api/auth/users/consents?userId=${encodeURIComponent(targetUserAId!)}`,
          `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserAId!)}`,
        ]) {
          const res = await apiRequestWithSelectedOrg(iso, 'GET', path, {
            token: crossOrgToken,
            selectedOrgId: orgA!,
          })
          expect(res.status(), `${path} with unauthorized home Org A selected must return 403`).toBe(403)
        }

        // 4. Selecting inaccessible Org C fails closed (403 or 422 organization_selection_invalid) for both actors.
        for (const token of [crossOrgToken, orgBOnlyToken]) {
          for (const path of [
            `/api/auth/users/consents?userId=${encodeURIComponent(targetUserBId!)}`,
            `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserBId!)}`,
          ]) {
            const res = await apiRequestWithSelectedOrg(iso, 'GET', path, {
              token,
              selectedOrgId: orgC!,
            })
            expect(
              [403, 422],
              `${path} with inaccessible Org C must fail closed with 403 or 422`,
            ).toContain(res.status())
            if (res.status() === 422) {
              const body = await readJsonSafe<{ code?: string }>(res)
              expect(body?.code).toBe('organization_selection_invalid')
            }
          }
        }

        // 5. Explicitly empty organization scope (`organizations: []`) fails closed with 403 on both routes.
        for (const path of [
          `/api/auth/users/consents?userId=${encodeURIComponent(targetUserBId!)}`,
          `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserBId!)}`,
        ]) {
          const res = await apiRequest(iso, 'GET', path, { token: emptyScopeToken })
          expect(res.status(), `${path} with explicitly empty org scope must return 403`).toBe(403)
        }

        // 6. Superadmin selection parity across both consents and consent events:
        //    selecting Org B sees only terms; selecting Org A sees only marketing_email;
        //    selecting all organizations sees both.
        for (const endpoint of [
          `/api/auth/users/consents?userId=${encodeURIComponent(targetUserBId!)}`,
          `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserBId!)}&page=1&pageSize=20`,
        ]) {
          const saOrgB = await apiRequestWithSelectedOrg(iso, 'GET', endpoint, {
            token: superadminToken,
            selectedOrgId: orgB!,
          })
          expect(saOrgB.status()).toBe(200)
          const saOrgBBody = await readJsonSafe<{ items?: Array<{ consentType: string }> }>(saOrgB)
          expect((saOrgBBody?.items ?? []).map((i) => i.consentType)).toEqual(['terms'])

          const saOrgA = await apiRequestWithSelectedOrg(iso, 'GET', endpoint, {
            token: superadminToken,
            selectedOrgId: orgA!,
          })
          expect(saOrgA.status()).toBe(200)
          const saOrgABody = await readJsonSafe<{ items?: Array<{ consentType: string }> }>(saOrgA)
          expect((saOrgABody?.items ?? []).map((i) => i.consentType)).toEqual(['marketing_email'])

          const saAll = await apiRequestWithSelectedOrg(iso, 'GET', endpoint, {
            token: superadminToken,
            selectedOrgId: '__all__',
          })
          expect(saAll.status()).toBe(200)
          const saAllBody = await readJsonSafe<{ items?: Array<{ consentType: string }> }>(saAll)
          expect((saAllBody?.items ?? []).map((i) => i.consentType).sort()).toEqual(['marketing_email', 'terms'])
        }
      })
    } finally {
      await cleanupConsents([targetUserBId, targetUserAId], recordedSubjectRefs)
      if (emptyScopeActorId) await deleteUserAclInDb(emptyScopeActorId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, emptyScopeActorId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, orgBOnlyActorId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, crossOrgActorId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, targetUserAId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, targetUserBId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, roleBEdit).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, roleAListOnly).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, orgC).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, orgB).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, orgA).catch(() => undefined)
    }
  })
})
