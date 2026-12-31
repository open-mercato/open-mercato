import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createMinimalRoleUser,
  createMultiOrgAdmin,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { encryptWithAesGcm, generateDek, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { unauthenticatedRequestStatus } from './helpers/entitiesApi'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'entities', 'customers'],
}

const ENCRYPTION_API = '/api/entities/encryption'
const PEOPLE_API = '/api/customers/people'
const CUSTOMER_ENTITY_ID = 'customers:customer_entity'
const ENCRYPTION_ENABLED = parseBooleanWithDefault(process.env.TENANT_DATA_ENCRYPTION, true)

// `<ivBase64>:<ciphertextBase64>:<tagBase64>:v1` envelope emitted by aes.ts when decryption fails.
const CIPHERTEXT_ENVELOPE = /^[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:v1$/

type EncryptionFieldRule = {
  field: string
  hashField?: string | null
}

type EncryptionMapResponse = {
  entityId?: string
  organizationId?: string | null
  fields?: EncryptionFieldRule[]
  isActive?: boolean
}

type PersonListResponse = {
  items?: Array<Record<string, unknown>>
}

type PersonDetailResponse = {
  person?: Record<string, unknown>
}

type StoredCustomerColumns = {
  display_name: string | null
  primary_phone: string | null
  description: string | null
  status: string | null
  source: string | null
}

const MANDATORY_CUSTOMER_FIELDS: EncryptionFieldRule[] = [
  { field: 'display_name' },
  { field: 'primary_email', hashField: 'primary_email_hash' },
  { field: 'primary_phone' },
  { field: 'relationship_health', hashField: 'relationship_health_hash' },
  { field: 'next_interaction_name' },
  { field: 'description' },
]

async function saveOrgEncryptionMap(
  request: APIRequestContext,
  actor: ScopedActor,
  fields: EncryptionFieldRule[],
): Promise<void> {
  const postRes = await apiRequest(request, 'POST', ENCRYPTION_API, {
    token: actor.token,
    headers: actor.selectedOrgHeaders,
    data: {
      entityId: CUSTOMER_ENTITY_ID,
      fields,
      isActive: true,
    },
  })
  expect(postRes.status(), `POST ${ENCRYPTION_API} should succeed for selected org`).toBe(200)

  const getRes = await apiRequest(
    request,
    'GET',
    `${ENCRYPTION_API}?entityId=${encodeURIComponent(CUSTOMER_ENTITY_ID)}`,
    {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
    },
  )
  expect(getRes.status(), `GET ${ENCRYPTION_API} should return the saved org map`).toBe(200)
  const map = await readJsonSafe<EncryptionMapResponse>(getRes)
  expect(map?.entityId).toBe(CUSTOMER_ENTITY_ID)
  expect(map?.organizationId).toBe(actor.otherOrgId)
  expect(map?.isActive).toBe(true)
  expect(map?.fields?.map((entry) => entry.field)).toEqual(fields.map((entry) => entry.field))
}

async function readStoredCustomerColumns(
  personId: string,
  tenantId: string,
  organizationId: string,
): Promise<StoredCustomerColumns> {
  return withClient(async (client) => {
    const result = await client.query<StoredCustomerColumns>(
      `select display_name, primary_phone, description, status, source
         from customer_entities
        where id = $1
          and tenant_id = $2
          and organization_id = $3
          and deleted_at is null`,
      [personId, tenantId, organizationId],
    )
    expect(result.rows, 'expected exactly one disposable customer_entities row').toHaveLength(1)
    return result.rows[0]
  })
}

async function readPersonListRecord(
  request: APIRequestContext,
  actor: ScopedActor,
  query: string,
  personId: string,
): Promise<Record<string, unknown>> {
  const response = await apiRequest(request, 'GET', `${PEOPLE_API}?${query}`, {
    token: actor.token,
    headers: actor.selectedOrgHeaders,
  })
  expect(response.status(), `GET ${PEOPLE_API}?${query} should return 200`).toBe(200)
  const body = await readJsonSafe<PersonListResponse>(response)
  const match = body?.items?.find((item) => String(item.id) === personId)
  expect(match, `disposable person ${personId} should appear in ${PEOPLE_API}?${query}`).toBeTruthy()
  return match as Record<string, unknown>
}

async function readPersonDetailRecord(
  request: APIRequestContext,
  actor: ScopedActor,
  personId: string,
): Promise<Record<string, unknown>> {
  const response = await apiRequest(request, 'GET', `${PEOPLE_API}/${personId}`, {
    token: actor.token,
    headers: actor.selectedOrgHeaders,
  })
  expect(response.status(), `GET ${PEOPLE_API}/${personId} should return 200`).toBe(200)
  const body = await readJsonSafe<PersonDetailResponse>(response)
  expect(body?.person, 'detail response should include person payload').toBeTruthy()
  return body!.person as Record<string, unknown>
}

/**
 * TC-ENTITIES-14400: Updating an organization-scoped encryption map through
 * `/api/entities/encryption` immediately invalidates the shared `policyMemo`
 * state so customer API routes and backend UI pages read and write under the
 * updated policy without stale-memo divergence across Next.js server chunks.
 *
 * Uses a disposable sibling organization via `createMultiOrgAdmin` so no shared
 * organization's encryption map is modified.
 */
test.describe('TC-ENTITIES-14400: encryption policy memo invalidation across config and customer routes', () => {
  test('updating the organization-scoped policy propagates immediately to customer API writes/reads and backend UI', async ({
    page,
    request,
  }) => {
    const actor = await createMultiOrgAdmin(request, {
      features: ['entities.definitions.manage', 'customers.people.view', 'customers.people.manage'],
      label: 'enc-policy-memo',
    })
    expect(actor.otherOrgId, 'createMultiOrgAdmin must provision a disposable otherOrgId').toBeTruthy()
    const targetOrgId = actor.otherOrgId!

    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const displayName = `EncMemo ${stamp}`
    const primaryEmail = `enc-memo-${stamp}@example.test`
    const initialPhone = '+1-555-0141'
    const initialDescription = `Initial policy note ${stamp}`
    const round1Phone = '+1-555-0142'
    const round1Description = `Updated policy note round 1 ${stamp}`
    const round2Phone = '+1-555-0143'
    const round2Description = `Updated policy note round 2 ${stamp}`

    const initialStatus = `initial_status_${stamp}`
    const initialSource = `initial_source_${stamp}`
    const round1Status = `round1_status_${stamp}`
    const round1Source = `round1_source_${stamp}`
    const round2Status = `round2_status_${stamp}`
    const round2Source = `round2_source_${stamp}`

    let personId: string | null = null
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => {
      pageErrors.push(err.message)
    })

    try {
      // Pin the ciphertext detector so negative assertions cannot pass vacuously.
      expect(encryptWithAesGcm(displayName, generateDek()).raw).toMatch(CIPHERTEXT_ENVELOPE)

      // 1. Seed the org-scoped policy with mandatory fields only (status + source start unencrypted).
      await saveOrgEncryptionMap(request, actor, MANDATORY_CUSTOMER_FIELDS)

      // 2. Create a disposable person in the disposable organization.
      const createRes = await apiRequest(request, 'POST', PEOPLE_API, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: {
          firstName: 'EncMemo',
          lastName: stamp,
          displayName,
          primaryEmail,
          primaryPhone: initialPhone,
          description: initialDescription,
          status: initialStatus,
          source: initialSource,
        },
      })
      expect(createRes.ok(), `POST ${PEOPLE_API} failed: ${createRes.status()} ${await createRes.text()}`).toBeTruthy()
      const created = await readJsonSafe<{ id?: string; entityId?: string }>(createRes)
      personId = created?.id ?? created?.entityId ?? null
      expect(personId, 'created person id should be returned').toBeTruthy()

      // 3. Warm the encryption policy memo in the customer route chunk via list + detail reads.
      const warmedList = await readPersonListRecord(request, actor, `id=${encodeURIComponent(personId!)}`, personId!)
      expect(warmedList.display_name ?? warmedList.displayName).toBe(displayName)
      expect(warmedList.primary_email ?? warmedList.primaryEmail).toBe(primaryEmail)
      expect(warmedList.primary_phone ?? warmedList.primaryPhone).toBe(initialPhone)

      const warmedDetail = await readPersonDetailRecord(request, actor, personId!)
      expect(warmedDetail.displayName).toBe(displayName)
      expect(warmedDetail.primaryEmail).toBe(primaryEmail)
      expect(warmedDetail.primaryPhone).toBe(initialPhone)
      expect(warmedDetail.description).toBe(initialDescription)
      expect(warmedDetail.status).toBe(initialStatus)
      expect(warmedDetail.source).toBe(initialSource)

      const storedBefore = await readStoredCustomerColumns(personId!, actor.tenantId, targetOrgId)
      if (ENCRYPTION_ENABLED) {
        expect(looksLikeEncryptedPayload(storedBefore.display_name), 'display_name should be encrypted under initial org policy').toBe(true)
      }
      expect(storedBefore.status, 'status should start unencrypted before policy update').toBe(initialStatus)
      expect(storedBefore.source, 'source should start unencrypted before policy update').toBe(initialSource)

      // 4. Update the org-scoped encryption policy to add optional status + source.
      await saveOrgEncryptionMap(request, actor, [
        ...MANDATORY_CUSTOMER_FIELDS,
        { field: 'status' },
        { field: 'source' },
      ])

      // 5. Round 1: immediately update and read back through the customer API.
      const putRound1 = await apiRequest(request, 'PUT', PEOPLE_API, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: {
          id: personId,
          primaryPhone: round1Phone,
          description: round1Description,
          status: round1Status,
          source: round1Source,
        },
      })
      expect(putRound1.ok(), `Round 1 PUT ${PEOPLE_API} failed: ${putRound1.status()}`).toBeTruthy()

      const storedAfterRound1 = await readStoredCustomerColumns(personId!, actor.tenantId, targetOrgId)
      if (ENCRYPTION_ENABLED) {
        expect(looksLikeEncryptedPayload(storedAfterRound1.status), 'status must be encrypted immediately after policy update').toBe(true)
        expect(looksLikeEncryptedPayload(storedAfterRound1.source), 'source must be encrypted immediately after policy update').toBe(true)
      } else {
        expect(storedAfterRound1.status).toBe(round1Status)
        expect(storedAfterRound1.source).toBe(round1Source)
      }

      const listAfterRound1 = await readPersonListRecord(request, actor, `id=${encodeURIComponent(personId!)}`, personId!)
      expect(listAfterRound1.display_name ?? listAfterRound1.displayName).toBe(displayName)
      expect(listAfterRound1.primary_email ?? listAfterRound1.primaryEmail).toBe(primaryEmail)
      expect(listAfterRound1.primary_phone ?? listAfterRound1.primaryPhone).toBe(round1Phone)
      expect(String(listAfterRound1.primary_phone ?? listAfterRound1.primaryPhone)).not.toMatch(CIPHERTEXT_ENVELOPE)

      const detailAfterRound1 = await readPersonDetailRecord(request, actor, personId!)
      expect(detailAfterRound1.displayName).toBe(displayName)
      expect(detailAfterRound1.primaryEmail).toBe(primaryEmail)
      expect(detailAfterRound1.primaryPhone).toBe(round1Phone)
      expect(detailAfterRound1.description).toBe(round1Description)
      expect(detailAfterRound1.status).toBe(round1Status)
      expect(detailAfterRound1.source).toBe(round1Source)

      // 6. Round 2: interleave another org-scoped policy save with customer PUT + GET.
      await saveOrgEncryptionMap(request, actor, [
        ...MANDATORY_CUSTOMER_FIELDS,
        { field: 'status' },
        { field: 'source' },
        { field: 'lifecycle_stage' },
      ])

      const putRound2 = await apiRequest(request, 'PUT', PEOPLE_API, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        data: {
          id: personId,
          primaryPhone: round2Phone,
          description: round2Description,
          status: round2Status,
          source: round2Source,
        },
      })
      expect(putRound2.ok(), `Round 2 PUT ${PEOPLE_API} failed: ${putRound2.status()}`).toBeTruthy()

      const storedAfterRound2 = await readStoredCustomerColumns(personId!, actor.tenantId, targetOrgId)
      if (ENCRYPTION_ENABLED) {
        expect(looksLikeEncryptedPayload(storedAfterRound2.status), 'status must remain encrypted on interleaved round 2').toBe(true)
        expect(looksLikeEncryptedPayload(storedAfterRound2.source), 'source must remain encrypted on interleaved round 2').toBe(true)
      }

      const listAfterRound2 = await readPersonListRecord(
        request,
        actor,
        'page=1&pageSize=20',
        personId!,
      )
      expect(listAfterRound2.display_name ?? listAfterRound2.displayName).toBe(displayName)
      expect(listAfterRound2.primary_email ?? listAfterRound2.primaryEmail).toBe(primaryEmail)
      expect(listAfterRound2.primary_phone ?? listAfterRound2.primaryPhone).toBe(round2Phone)

      const detailAfterRound2 = await readPersonDetailRecord(request, actor, personId!)
      expect(detailAfterRound2.displayName).toBe(displayName)
      expect(detailAfterRound2.primaryEmail).toBe(primaryEmail)
      expect(detailAfterRound2.primaryPhone).toBe(round2Phone)
      expect(detailAfterRound2.description).toBe(round2Description)

      // 7. Verify backend UI renders plaintext encrypted fields cleanly under the updated policy.
      await acknowledgeGlobalNotices(page)
      await actor.openSession(page, { locale: 'en' })

      await page.goto('/backend/customers/people', { waitUntil: 'load' })
      const personRow = page.getByRole('row', { name: new RegExp(displayName) })
      await expect(personRow).toBeVisible()
      await expect(personRow).toContainText(primaryEmail)
      expect(await personRow.innerText()).not.toMatch(CIPHERTEXT_ENVELOPE)

      await page.goto(`/backend/customers/people/${personId}`, { waitUntil: 'load' })
      await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible()
      await expect(page.getByText(primaryEmail, { exact: true }).first()).toBeVisible()
      await expect(page.getByText(round2Phone, { exact: true }).first()).toBeVisible()
      expect(consoleErrors, 'backend customer pages should emit no console errors').toEqual([])
      expect(pageErrors, 'backend customer pages should emit no uncaught page errors').toEqual([])
    } finally {
      if (personId) {
        await apiRequest(request, 'DELETE', `${PEOPLE_API}?id=${encodeURIComponent(personId)}`, {
          token: actor.token,
          headers: actor.selectedOrgHeaders,
        }).catch(() => undefined)
      }
      await withClient((client) =>
        client.query('delete from encryption_maps where organization_id = $1', [targetOrgId]),
      ).catch(() => undefined)
      await actor.cleanup()
    }
  })

  test('enforces 401/403 access boundaries on /api/entities/encryption', async ({ request }) => {
    const unauthGetStatus = await unauthenticatedRequestStatus(
      'GET',
      `${ENCRYPTION_API}?entityId=${encodeURIComponent(CUSTOMER_ENTITY_ID)}`,
    )
    expect(unauthGetStatus, 'unauthenticated GET must return 401').toBe(401)

    const unauthPostStatus = await unauthenticatedRequestStatus('POST', ENCRYPTION_API, {
      entityId: CUSTOMER_ENTITY_ID,
      fields: [{ field: 'display_name' }],
      isActive: true,
    })
    expect(unauthPostStatus, 'unauthenticated POST must return 401').toBe(401)

    const deniedActor = await createMinimalRoleUser(request, {
      features: ['customers.people.view'],
      label: 'enc-policy-denied',
    })
    try {
      const deniedGet = await apiRequest(
        request,
        'GET',
        `${ENCRYPTION_API}?entityId=${encodeURIComponent(CUSTOMER_ENTITY_ID)}`,
        {
          token: deniedActor.token,
          headers: deniedActor.selectedOrgHeaders,
        },
      )
      expect(deniedGet.status(), 'actor without entities.definitions.manage must receive 403 on GET').toBe(403)

      const deniedPost = await apiRequest(request, 'POST', ENCRYPTION_API, {
        token: deniedActor.token,
        headers: deniedActor.selectedOrgHeaders,
        data: {
          entityId: CUSTOMER_ENTITY_ID,
          fields: [{ field: 'display_name' }],
          isActive: true,
        },
      })
      expect(deniedPost.status(), 'actor without entities.definitions.manage must receive 403 on POST').toBe(403)
    } finally {
      await deniedActor.cleanup()
    }
  })
})
