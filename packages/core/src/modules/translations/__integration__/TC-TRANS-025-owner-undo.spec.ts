import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { createQueue } from '@open-mercato/queue'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  createCustomEntity,
  deleteCustomEntityIfExists,
  saveFieldDefinitions,
  uniqueEntityId,
} from '@open-mercato/core/modules/entities/__integration__/helpers/entitiesApi'
import { deleteTranslationIfExists } from './helpers/translationFixtures'

export const integrationMeta = { dependsOnModules: ['translations', 'resources', 'catalog', 'entities', 'audit_logs', 'query_index', 'directory'] }

const RESOURCE_ENTITY_TYPE = 'resources:resources_resource'
const RESOURCES_API = '/api/resources/resources'
const PRODUCT_ENTITY_TYPE = 'catalog:catalog_product'
const FIELD_DEFINITION_ENTITY_TYPE = 'entities:custom_field_def'

type TranslationsBody = { translations?: Record<string, Record<string, string>> }

async function translationIsStored(token: string, entityType: string, entityId: string): Promise<boolean> {
  const { tenantId, organizationId } = getTokenContext(token)
  return withClient(async (client) => {
    const { rows } = await client.query<{ found: boolean }>(
      `select exists (
        select 1 from entity_translations
        where entity_type = $1 and entity_id = $2 and tenant_id = $3 and organization_id = $4
      ) as found`,
      [entityType, entityId, tenantId, organizationId],
    )
    return rows[0].found
  })
}

async function indexedResourceName(token: string, resourceId: string): Promise<string | null | undefined> {
  const { tenantId, organizationId } = getTokenContext(token)
  return withClient(async (client) => {
    const { rows } = await client.query<{ name: string | null }>(
      `select doc ->> 'l10n:de:name' as name from entity_indexes
       where entity_type = $1 and entity_id = $2 and tenant_id = $3 and organization_id = $4 and deleted_at is null`,
      [RESOURCE_ENTITY_TYPE, resourceId, tenantId, organizationId],
    )
    return rows[0]?.name
  })
}

async function readTranslations(
  request: APIRequestContext,
  token: string,
  entityType: string,
  entityId: string,
): Promise<{ status: number; body: TranslationsBody }> {
  const response = await apiRequest(request, 'GET', `/api/translations/${entityType}/${entityId}`, { token })
  const body = response.ok() ? ((await response.json()) as TranslationsBody) : {}
  return { status: response.status(), body }
}

async function isResourceListed(request: APIRequestContext, token: string, resourceId: string): Promise<boolean> {
  const response = await apiRequest(request, 'GET', `${RESOURCES_API}?ids=${encodeURIComponent(resourceId)}`, { token })
  expect(response.status()).toBe(200)
  const body = (await response.json()) as { items?: Array<{ id?: string }> }
  return (body.items ?? []).some((item) => item.id === resourceId)
}

async function deliverTranslationAfter<T>(
  token: string,
  entityType: string,
  entityId: string,
  beforeDelivery: () => Promise<T>,
): Promise<T> {
  const { tenantId, organizationId } = getTokenContext(token)
  const scope = { tenantId, organizationId }
  const baseDir = process.env.QUEUE_BASE_DIR
  if (!baseDir) throw new Error('[internal] Translation integration test requires the runner queue directory')
  const queue = createQueue('events', 'local', { baseDir })
  try {
    const inspectJob = queue.getRecentJobs?.bind(queue)
    if (!inspectJob) throw new Error('[internal] Translation integration test requires local queue inspection')
    const event = {
      event: 'translations.translation.updated',
      payload: { entityType, entityId, ...scope },
      options: scope,
    }
    const coalesce = { key: `translation-owner-test:${entityId}` }
    const jobId = await queue.enqueue(event, { coalesce, delayMs: 60_000 })
    const lookup = { id: jobId, limit: 1 }
    const result = await beforeDelivery()
    expect(await inspectJob(lookup)).toMatchObject([{ id: jobId, state: 'delayed' }])
    expect(await queue.enqueue(event, { coalesce })).toBe(jobId)
    await expect.poll(async () => {
      const [job] = await inspectJob(lookup)
      expect(job?.attemptsMade ?? 0, 'delayed translation event retries').toBe(0)
      return job
    }).toBeUndefined()
    return result
  } finally {
    await queue.close()
  }
}

/**
 * TC-TRANS-025: Entity translations survive a soft delete so undo restores them
 * Covers DELETE /api/resources/resources (soft delete) + POST /api/audit_logs/audit-logs/actions/undo,
 * and DELETE /api/catalog/products (hard delete) against GET /api/translations/:entityType/:entityId,
 * which hides the kept translations while the owning record is soft-deleted.
 */
test.describe('TC-TRANS-025: Entity translations survive a soft delete so undo restores them', () => {
  test('undoing a resource delete restores the resource together with its translations', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const stamp = randomUUID().slice(0, 8)
    const token = await getAuthToken(request, 'admin')
    let resourceId: string | null = null

    try {
      const createResponse = await apiRequest(request, 'POST', RESOURCES_API, {
        token,
        data: { name: `QA TC-TRANS-025 Resource ${stamp}` },
      })
      expect(createResponse.status(), 'resource create 201').toBe(201)
      resourceId = ((await createResponse.json()) as { id: string }).id
      expect(resourceId, 'resource id returned').toBeTruthy()

      const resource = resourceId
      const translatedName = `Ressource ${stamp}`
      const putResponse = await apiRequest(request, 'PUT', `/api/translations/${RESOURCE_ENTITY_TYPE}/${resource}`, {
        token,
        data: { de: { name: translatedName, description: 'Beschreibung' } },
      })
      expect(putResponse.ok(), `translation upsert failed: ${putResponse.status()}`).toBeTruthy()
      await expect.poll(() => indexedResourceName(token, resource)).toBe(translatedName)

      const updatedName = `Aktualisiert ${stamp}`
      const updateResponse = await apiRequest(request, 'PUT', `/api/translations/${RESOURCE_ENTITY_TYPE}/${resource}`, {
        token,
        data: { de: { name: updatedName, description: 'Beschreibung' } },
      })
      expect(updateResponse.status()).toBe(200)
      const translationUpdate = expectOperation(updateResponse, 'resource translation update')
      await expect.poll(() => indexedResourceName(token, resource)).toBe(updatedName)

      const deleteResponse = await deliverTranslationAfter(token, RESOURCE_ENTITY_TYPE, resource, async () => {
        const response = await apiRequest(request, 'DELETE', `${RESOURCES_API}?id=${encodeURIComponent(resource)}`, { token })
        expect(response.status(), 'resource delete 200').toBe(200)
        return response
      })
      const { undoToken } = expectOperation(deleteResponse, 'resource delete')
      expect(await isResourceListed(request, token, resource), 'resource hidden after delete').toBe(false)

      const afterDelete = await readTranslations(request, token, RESOURCE_ENTITY_TYPE, resource)
      expect(afterDelete.status, 'translations of a soft-deleted resource are not readable').toBe(404)
      expect(await translationIsStored(token, RESOURCE_ENTITY_TYPE, resource)).toBe(true)
      await expect.poll(() => indexedResourceName(token, resource)).toBeUndefined()

      await undoOk(request, token, translationUpdate.undoToken, 'resource translation update')
      await drainIntegrationQueue('events')
      expect(await indexedResourceName(token, resource), 'the translation undo must leave the deleted resource out of the index').toBeUndefined()

      await undoOk(request, token, undoToken, 'resource delete')
      expect(await isResourceListed(request, token, resource), 'resource listed again after undo').toBe(true)

      const afterUndo = await readTranslations(request, token, RESOURCE_ENTITY_TYPE, resource)
      expect(afterUndo.status, 'translations readable after undo').toBe(200)
      expect(afterUndo.body.translations?.de?.name).toBe(translatedName)
      await expect.poll(() => indexedResourceName(token, resource)).toBe(translatedName)
      expect(afterUndo.body.translations?.de?.description).toBe('Beschreibung')
    } finally {
      await deleteTranslationIfExists(request, token, RESOURCE_ENTITY_TYPE, resourceId)
      if (token && resourceId) {
        await apiRequest(request, 'DELETE', `${RESOURCES_API}?id=${encodeURIComponent(resourceId)}`, { token }).catch(() => undefined)
      }
    }
  })

  test('a hard delete purges translations and an orphan left by failed cleanup stays hidden', async ({ request }) => {
    const stamp = randomUUID().slice(0, 8)
    let token: string | null = null
    let productId: string | null = null
    let translatedProductId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      productId = await createProductFixture(request, token, {
        title: `QA TC-TRANS-025 Product ${stamp}`,
        sku: `QA-TRANS-025-${stamp}`,
      })
      translatedProductId = productId

      const putResponse = await apiRequest(request, 'PUT', `/api/translations/${PRODUCT_ENTITY_TYPE}/${productId}`, {
        token,
        data: { de: { title: `Produkt ${stamp}` } },
      })
      expect(putResponse.ok(), `translation upsert failed: ${putResponse.status()}`).toBeTruthy()

      const product = productId
      const adminToken = token
      await deliverTranslationAfter(adminToken, PRODUCT_ENTITY_TYPE, product, async () => {
        const response = await apiRequest(
          request,
          'DELETE',
          `/api/catalog/products?id=${encodeURIComponent(product)}`,
          { token: adminToken },
        )
        expect(response.status(), 'product delete 200').toBe(200)
      })
      expect(await translationIsStored(token, PRODUCT_ENTITY_TYPE, productId)).toBe(false)

      const { tenantId, organizationId } = getTokenContext(token)
      const key = [PRODUCT_ENTITY_TYPE, productId, tenantId, organizationId]
      await withClient(async (client) => {
        await client.query(
          `insert into entity_translations (entity_type, entity_id, tenant_id, organization_id, translations)
           values ($1, $2, $3, $4, $5::jsonb)`,
          [...key, JSON.stringify({ de: { title: `Produkt ${stamp}` } })],
        )
      })
      try {
        expect(await translationIsStored(token, PRODUCT_ENTITY_TYPE, productId)).toBe(true)
        const afterDelete = await readTranslations(request, token, PRODUCT_ENTITY_TYPE, productId)
        expect(afterDelete.status, 'orphaned translations stay hidden after the database recovers').toBe(404)
      } finally {
        await withClient(async (client) => {
          await client.query(
            'delete from entity_translations where entity_type = $1 and entity_id = $2 and tenant_id = $3 and organization_id = $4',
            key,
          )
        })
      }
      productId = null
    } finally {
      await deleteTranslationIfExists(request, token, PRODUCT_ENTITY_TYPE, translatedProductId)
      await deleteCatalogProductIfExists(request, token, productId)
    }
  })

  test('restoring a soft-deleted field definition restores its translations', async ({ request }) => {
    const stamp = randomUUID().slice(0, 8)
    const entityId = uniqueEntityId('trans_025_fields')
    const fieldKey = 'status'
    const recordId = `${entityId}:${fieldKey}`
    let token: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      expect((await createCustomEntity(request, token, { entityId, label: 'TC-TRANS-025 field def' })).status()).toBe(200)
      expect((await saveFieldDefinitions(request, token, entityId, [{
        key: fieldKey,
        kind: 'text',
        configJson: { label: `Status ${stamp}` },
      }])).status()).toBe(200)

      const putResponse = await apiRequest(request, 'PUT', `/api/translations/${FIELD_DEFINITION_ENTITY_TYPE}/${recordId}`, {
        token,
        data: { de: { label: `Statusbezeichnung ${stamp}` } },
      })
      expect(putResponse.ok(), `translation upsert failed: ${putResponse.status()}`).toBeTruthy()

      const deleteResponse = await apiRequest(request, 'DELETE', '/api/entities/definitions', {
        token,
        data: { entityId, key: fieldKey },
      })
      expect(deleteResponse.status(), 'field definition delete 200').toBe(200)

      const afterDelete = await readTranslations(request, token, FIELD_DEFINITION_ENTITY_TYPE, recordId)
      expect(afterDelete.status, 'translations of a soft-deleted field definition are not readable').toBe(404)

      const restoreResponse = await apiRequest(request, 'POST', '/api/entities/definitions.restore', {
        token,
        data: { entityId, key: fieldKey },
      })
      expect(restoreResponse.status(), 'field definition restore 200').toBe(200)

      const afterRestore = await readTranslations(request, token, FIELD_DEFINITION_ENTITY_TYPE, recordId)
      expect(afterRestore.status, 'translations readable after restore').toBe(200)
      expect(afterRestore.body.translations?.de?.label).toBe(`Statusbezeichnung ${stamp}`)
    } finally {
      await deleteTranslationIfExists(request, token, FIELD_DEFINITION_ENTITY_TYPE, recordId)
      if (token) {
        await apiRequest(request, 'DELETE', '/api/entities/definitions', { token, data: { entityId, key: fieldKey } }).catch(() => undefined)
      }
      await deleteCustomEntityIfExists(request, token, entityId)
    }
  })

  test('a field-definition translation in one organization stays readable while another organization\'s same logical field is soft-deleted', async ({ request }) => {
    const entityId = uniqueEntityId('trans_025_two_orgs')
    const fieldKey = 'status'
    const recordId = `${entityId}:${fieldKey}`
    const administrator = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(administrator)
    const organizations: string[] = []
    const users: string[] = []
    const orgTokens: string[] = []
    let roleId: string | null = null
    let otherTenantId: string | null = null
    let otherTenantRoleId: string | null = null

    try {
      for (const name of ['Alpha', 'Beta']) {
        organizations.push(await createOrganizationFixture(request, administrator, { name: `TC-TRANS-025 ${name} ${randomUUID()}`, tenantId }))
      }
      roleId = await createRoleFixture(request, administrator, { name: `trans-025-two-orgs-${randomUUID()}`, tenantId })
      await setRoleAclFeatures(request, administrator, {
        roleId,
        organizations,
        features: ['entities.definitions.view', 'entities.definitions.manage', 'translations.view', 'translations.manage'],
      })

      for (const organizationId of organizations) {
        const email = `trans-025-two-orgs-${randomUUID()}@example.test`
        const password = `Test-${randomUUID()}!`
        users.push(await createUserFixture(request, administrator, { email, password, organizationId, roles: [roleId] }))
        orgTokens.push(await getAuthToken(request, email, password))
      }
      const [tokenAlpha, tokenBeta] = orgTokens

      for (const [index, orgToken] of orgTokens.entries()) {
        expect((await createCustomEntity(request, orgToken, { entityId, label: 'TC-TRANS-025 two-org field def' })).status(), `org ${index} entity create 200`).toBe(200)
        expect((await saveFieldDefinitions(request, orgToken, entityId, [{
          key: fieldKey,
          kind: 'text',
          configJson: { label: `Status ${index}` },
        }])).status(), `org ${index} field definition create 200`).toBe(200)
        const putResponse = await apiRequest(request, 'PUT', `/api/translations/${FIELD_DEFINITION_ENTITY_TYPE}/${recordId}`, {
          token: orgToken,
          data: { de: { label: `Statusbezeichnung Org ${index}` } },
        })
        expect(putResponse.ok(), `org ${index} translation upsert failed: ${putResponse.status()}`).toBeTruthy()
      }

      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: administrator, data: { name: `TC-TRANS-025 ${randomUUID()}` },
      })
      expect(tenantResponse.status()).toBe(201)
      otherTenantId = expectId((await tenantResponse.json()).id, 'other tenant')
      const otherOrganization = await createOrganizationFixture(request, administrator, {
        name: `TC-TRANS-025 ${randomUUID()}`, tenantId: otherTenantId,
      })
      organizations.push(otherOrganization)
      otherTenantRoleId = await createRoleFixture(request, administrator, {
        name: `trans-025-${randomUUID()}`, tenantId: otherTenantId,
      })
      await setRoleAclFeatures(request, administrator, {
        roleId: otherTenantRoleId,
        organizations: [otherOrganization],
        features: ['entities.definitions.manage', 'translations.view'],
      })
      const otherEmail = `trans-025-${randomUUID()}@example.test`
      const otherPassword = `Test-${randomUUID()}!`
      users.push(await createUserFixture(request, administrator, {
        email: otherEmail, password: otherPassword, organizationId: otherOrganization, roles: [otherTenantRoleId],
      }))
      const otherTenantToken = await getAuthToken(request, otherEmail, otherPassword)
      expect(getTokenContext(otherTenantToken).tenantId).toBe(otherTenantId)
      expect(
        (await readTranslations(request, otherTenantToken, FIELD_DEFINITION_ENTITY_TYPE, recordId)).status,
        'active translations in another tenant stay hidden',
      ).toBe(404)

      const deleteResponse = await apiRequest(request, 'DELETE', '/api/entities/definitions', {
        token: tokenAlpha,
        data: { entityId, key: fieldKey },
      })
      expect(deleteResponse.status(), 'org alpha field definition delete 200').toBe(200)

      const alphaAfterDelete = await readTranslations(request, tokenAlpha, FIELD_DEFINITION_ENTITY_TYPE, recordId)
      expect(alphaAfterDelete.status, 'org alpha translations hidden after its own soft delete').toBe(404)

      const betaAfterAlphaDelete = await readTranslations(request, tokenBeta, FIELD_DEFINITION_ENTITY_TYPE, recordId)
      expect(betaAfterAlphaDelete.status, 'org beta translations stay readable despite org alpha\'s deleted field definition').toBe(200)
      expect(betaAfterAlphaDelete.body.translations?.de?.label).toBe('Statusbezeichnung Org 1')
    } finally {
      for (const orgToken of orgTokens) {
        await deleteTranslationIfExists(request, orgToken, FIELD_DEFINITION_ENTITY_TYPE, recordId)
        await apiRequest(request, 'DELETE', '/api/entities/definitions', { token: orgToken, data: { entityId, key: fieldKey } }).catch(() => undefined)
        await deleteCustomEntityIfExists(request, orgToken, entityId)
      }
      await Promise.all(users.map((userId) => deleteUserIfExists(request, administrator, userId)))
      await deleteRoleIfExists(request, administrator, roleId)
      await deleteRoleIfExists(request, administrator, otherTenantRoleId)
      await Promise.all(organizations.map((organizationId) => deleteOrganizationIfExists(request, administrator, organizationId)))
      await deleteGeneralEntityIfExists(request, administrator, '/api/directory/tenants', otherTenantId)
    }
  })
})
