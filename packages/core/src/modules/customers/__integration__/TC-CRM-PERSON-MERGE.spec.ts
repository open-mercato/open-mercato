import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createDealFixture, readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CUSTOMER_ENTITY_ID,
  cleanupOwned,
  createCompany,
  createDocumentLinkedTo,
  createOwned,
  createPerson,
  createViewOnlyUser,
  deleteByIds,
  deleteDocument,
  exec,
  insertCustomerGroup,
  insertGroupMembership,
  insertSalesOrder,
  insertSalesQuote,
  listItems,
  listOwnedRows,
  loadPreview,
  mergeBody,
  postMerge,
  scopeOf,
  sqlRows,
  type OwnedRecord,
} from './helpers/entityMerge'

export const integrationMeta = { dependsOnModules: ['customers', 'sales', 'documents', 'customer_groups', 'translations', 'auth', 'directory', 'entities'] }

const count = async (sql: string, params: unknown[]) => Number((await sqlRows<{ n: string }>(sql, params))[0].n)

test.describe('TC-CRM-PERSON-MERGE: merge two people', () => {
  test('applies left, right and custom value choices, including a custom field', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const cfKey = `mergeqa_${stamp}`
    const owned: OwnedRecord[] = []
    try {
      const definition = await apiRequest(request, 'POST', '/api/entities/definitions', {
        token, data: { entityId: CUSTOMER_ENTITY_ID, key: cfKey, kind: 'text', configJson: { label: `Merge QA ${stamp}` } },
      })
      expect(definition.status(), await definition.text()).toBe(200)
      const leftId = await createPerson(request, token, stamp, 'Left', owned, {
        jobTitle: 'Left title', department: 'Left dept', description: 'Left description', [`cf_${cfKey}`]: 'left cf',
      })
      const rightId = await createPerson(request, token, stamp, 'Right', owned, {
        jobTitle: 'Right title', department: 'Right dept', description: 'Right description', [`cf_${cfKey}`]: 'right cf',
      })
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect(preview.left.customFields[cfKey]).toBe('left cf')
      expect(preview.right.customFields[cfKey]).toBe('right cf')
      const response = await postMerge(request, token, 'people', mergeBody(preview, {
        values: { ...preview.left.fields, department: preview.right.fields.department, jobTitle: 'Custom title' },
        customFields: { [cfKey]: 'custom cf' },
      }))
      expect(response.status(), await response.text()).toBe(200)
      const [survivor] = await listOwnedRows<Record<string, unknown>>(request, token, 'people', leftId)
      expect(survivor.description, 'left choice is kept').toBe('Left description')
      expect(survivor.department, 'right choice is applied').toBe('Right dept')
      expect(survivor.job_title, 'custom value is applied').toBe('Custom title')
      expect(survivor[`cf_${cfKey}`], 'custom field value is applied').toBe('custom cf')
    } finally {
      await cleanupOwned(request, token, owned)
      await apiRequest(request, 'DELETE', '/api/entities/definitions', { token, data: { entityId: CUSTOMER_ENTITY_ID, key: cfKey } })
    }
  })

  test('moves addresses with the chosen primary, comments, activities, interactions, tags, labels, deal links and company links', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const labelIds: string[] = []
    try {
      const sharedCompany = await createCompany(request, token, stamp, 'Shared', owned)
      const sourceOnlyCompany = await createCompany(request, token, stamp, 'Source only', owned)
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      for (const [id, label] of [[leftId, 'L'], [rightId, 'R']] as const) {
        await createOwned(request, token, '/api/customers/comments', { entityId: id, body: `Comment ${label} ${stamp}` }, [])
        await createOwned(request, token, '/api/customers/activities', { entityId: id, activityType: 'call', subject: `Call ${label} ${stamp}` }, [])
      }
      const leftInteraction = await createOwned(request, token, '/api/customers/interactions', { entityId: leftId, interactionType: 'call', title: `Left interaction ${stamp}` }, [])
      const rightInteraction = await createOwned(request, token, '/api/customers/interactions', { entityId: rightId, interactionType: 'call', title: `Right interaction ${stamp}` }, [])
      const chipHolder = await createOwned(request, token, '/api/customers/interactions', { entityId: sharedCompany, interactionType: 'call', title: `Chip holder ${stamp}` }, [])
      await exec('update customer_interactions set linked_entities = $2::jsonb where id = $1', [chipHolder, JSON.stringify([{ type: 'person', id: rightId, label: 'stale label' }])])
      await createOwned(request, token, '/api/customers/addresses', { entityId: leftId, name: 'Left office', addressLine1: 'L1', isPrimary: true }, [])
      const rightPrimary = await createOwned(request, token, '/api/customers/addresses', { entityId: rightId, name: 'Right office', addressLine1: 'R1', isPrimary: true }, [])
      const sharedTag = await createOwned(request, token, '/api/customers/tags', { slug: `mq-shared-${stamp}`, label: `Shared ${stamp}` }, owned)
      const sourceTag = await createOwned(request, token, '/api/customers/tags', { slug: `mq-source-${stamp}`, label: `Source ${stamp}` }, owned)
      for (const [entityId, tagId] of [[leftId, sharedTag], [rightId, sharedTag], [rightId, sourceTag]] as const) {
        const assigned = await apiRequest(request, 'POST', '/api/customers/tags/assign', { token, data: { entityId, tagId } })
        expect(assigned.ok(), await assigned.text()).toBeTruthy()
      }
      const { userId } = getTokenScope(token)
      const sharedLabel = randomUUID()
      const sourceLabel = randomUUID()
      for (const [id, slug] of [[sharedLabel, 'shared'], [sourceLabel, 'source']] as const) {
        labelIds.push(id)
        await exec(`insert into customer_labels (id, organization_id, tenant_id, user_id, slug, label, created_at, updated_at) values ($1,$2,$3,$4,$5,$5,now(),now())`,
          [id, scope.organizationId, scope.tenantId, userId, `mq-${slug}-${stamp}`])
      }
      for (const [entityId, labelId] of [[leftId, sharedLabel], [rightId, sharedLabel], [rightId, sourceLabel]] as const) {
        await exec(`insert into customer_label_assignments (id, organization_id, tenant_id, user_id, label_id, entity_id, created_at) values ($1,$2,$3,$4,$5,$6,now())`,
          [randomUUID(), scope.organizationId, scope.tenantId, userId, labelId, entityId])
      }
      const sharedDeal = await createDealFixture(request, token, { title: `Shared deal ${stamp}`, personIds: [leftId, rightId] })
      owned.push({ path: '/api/customers/deals', id: sharedDeal })
      await apiRequest(request, 'PUT', '/api/customers/deals', { token, data: { id: sharedDeal, personIds: [leftId, rightId], primaryPersonEntityId: rightId } })
      const sourceDeal = await createDealFixture(request, token, { title: `Source deal ${stamp}`, personIds: [rightId] })
      owned.push({ path: '/api/customers/deals', id: sourceDeal })
      for (const [personId, companyId] of [[leftId, sharedCompany], [rightId, sharedCompany], [rightId, sourceOnlyCompany]] as const) {
        const linked = await apiRequest(request, 'POST', `/api/customers/people/${personId}/companies`, { token, data: { companyId, isPrimary: personId === rightId && companyId === sharedCompany } })
        expect(linked.ok(), await linked.text()).toBeTruthy()
      }

      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const response = await postMerge(request, token, 'people', mergeBody(preview, { primaryAddressId: rightPrimary }))
      expect(response.status(), await response.text()).toBe(200)

      expect(await count('select count(*) n from customer_comments where entity_id = $1', [leftId]), 'both moved comments; the merge note is an interaction, not a comment').toBe(2)
      const mergeNotes = await listItems<{ title: string; bodyFormat: string; status: string }>(
        request, token, `/api/customers/interactions?entityId=${leftId}&interactionType=note`,
      )
      expect(mergeNotes, 'exactly one merge snapshot note interaction on the survivor').toHaveLength(1)
      expect(mergeNotes[0].title).toContain(`(${rightId})`)
      expect(mergeNotes[0].bodyFormat).toBe('text')
      expect(mergeNotes[0].status).toBe('done')
      expect(await count(`select count(*) n from customer_interactions where entity_id = $1 and interaction_type = 'note'`, [rightId])).toBe(0)
      expect(await count('select count(*) n from customer_comments where entity_id = $1', [rightId])).toBe(0)
      expect(await listItems(request, token, `/api/customers/activities?entityId=${leftId}`), 'activities follow the survivor in either interaction mode').toHaveLength(2)
      expect(await listItems(request, token, `/api/customers/activities?entityId=${rightId}`)).toHaveLength(0)
      const interactionOwners = await sqlRows<{ id: string; entity_id: string }>('select id, entity_id from customer_interactions where id = any($1::uuid[])', [[leftInteraction, rightInteraction]])
      expect(interactionOwners.map((row) => row.entity_id)).toEqual([leftId, leftId])
      const [chip] = await sqlRows<{ linked_entities: Array<{ id: string }> }>('select linked_entities from customer_interactions where id = $1', [chipHolder])
      expect(chip.linked_entities.map((entry) => entry.id), 'person chip is re-pointed to the survivor').toEqual([leftId])
      const addresses = await sqlRows<{ id: string; is_primary: boolean }>('select id, is_primary from customer_addresses where entity_id = $1', [leftId])
      expect(addresses).toHaveLength(2)
      expect(addresses.filter((row) => row.is_primary).map((row) => row.id), 'exactly the chosen address is primary').toEqual([rightPrimary])
      expect(await count('select count(*) n from customer_tag_assignments where entity_id = $1', [leftId])).toBe(2)
      expect(await count('select count(*) n from customer_label_assignments where entity_id = $1', [leftId])).toBe(2)
      expect(await count('select count(*) n from customer_deal_people where person_entity_id = $1', [rightId])).toBe(0)
      const sharedLinks = await sqlRows<{ is_primary: boolean }>('select is_primary from customer_deal_people where deal_id = $1', [sharedDeal])
      expect(sharedLinks, 'shared deal keeps one person link').toHaveLength(1)
      expect(sharedLinks[0].is_primary, 'the primary flag survives the dedupe').toBe(true)
      expect(await count('select count(*) n from customer_deal_people where deal_id = $1 and person_entity_id = $2', [sourceDeal, leftId])).toBe(1)
      const companyLinks = await sqlRows<{ company_entity_id: string }>('select company_entity_id from customer_person_company_links where person_entity_id = $1 and deleted_at is null order by company_entity_id', [leftId])
      expect(companyLinks.map((row) => row.company_entity_id).sort()).toEqual([sharedCompany, sourceOnlyCompany].sort())
    } finally {
      await exec('delete from customer_label_assignments where label_id = any($1::uuid[])', [labelIds])
      await deleteByIds('customer_labels', labelIds)
      await cleanupOwned(request, token, owned)
    }
  })

  test('moves sales orders and quotes without touching their customer snapshots, dedupes group memberships and documents', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const salesIds = { orders: [] as string[], quotes: [] as string[] }
    const groupIds: string[] = []
    let documentId: string | null = null
    const translationEntityIds: string[] = []
    try {
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      translationEntityIds.push(leftId, rightId)
      salesIds.orders.push(await insertSalesOrder(scope, rightId, `MQ-${stamp}-1`, `snapshot-${stamp}`))
      salesIds.orders.push(await insertSalesOrder(scope, leftId, `MQ-${stamp}-2`, `snapshot-left-${stamp}`))
      salesIds.quotes.push(await insertSalesQuote(scope, rightId, `MQ-${stamp}-Q1`))
      const sharedGroup = await insertCustomerGroup(scope, `mq-shared-${stamp}`)
      const sourceGroup = await insertCustomerGroup(scope, `mq-source-${stamp}`)
      groupIds.push(sharedGroup, sourceGroup)
      await insertGroupMembership(scope, sharedGroup, leftId)
      await insertGroupMembership(scope, sharedGroup, rightId)
      await insertGroupMembership(scope, sourceGroup, rightId)
      const linked = await createDocumentLinkedTo(request, token, scope, `Merge doc ${stamp}`, [{ id: leftId, kind: 'person' }, { id: rightId, kind: 'person' }])
      documentId = linked.documentId
      await exec(
        `insert into entity_translations (id, entity_type, entity_id, organization_id, tenant_id, translations, created_at, updated_at) values
         ($1,$2,$3,$4,$5,$6::jsonb,now(),now()), ($7,$2,$8,$4,$5,$9::jsonb,now(),now())`,
        [randomUUID(), CUSTOMER_ENTITY_ID, leftId, scope.organizationId, scope.tenantId, JSON.stringify({ en: { displayName: 'Left EN' } }),
          randomUUID(), rightId, JSON.stringify({ en: { displayName: 'Right EN' }, de: { displayName: 'Right DE' } })],
      )

      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const byId = Object.fromEntries(preview.participants.map((entry) => [entry.participantId, entry]))
      expect(byId['sales.customer-documents'].sourceCount).toBe(2)
      const response = await postMerge(request, token, 'people', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)

      const orders = await sqlRows<{ customer_entity_id: string; customer_snapshot: { customer: { displayName: string } } }>(
        'select customer_entity_id, customer_snapshot from sales_orders where id = any($1::uuid[]) order by order_number', [salesIds.orders])
      expect(orders.map((row) => row.customer_entity_id)).toEqual([leftId, leftId])
      expect(orders[0].customer_snapshot.customer.displayName, 'the historical snapshot is unchanged').toBe(`snapshot-${stamp}`)
      expect((await sqlRows<{ customer_entity_id: string }>('select customer_entity_id from sales_quotes where id = any($1::uuid[])', [salesIds.quotes]))[0].customer_entity_id).toBe(leftId)
      expect(await count('select count(*) n from customer_group_memberships where customer_id = $1 and group_id = any($2::uuid[]) and deleted_at is null', [leftId, groupIds])).toBe(2)
      expect(await count('select count(*) n from customer_group_memberships where customer_id = $1', [rightId])).toBe(0)
      expect(await count('select count(*) n from document_entity_links where document_id = $1 and customer_entity_id = $2 and deleted_at is null', [documentId, leftId])).toBe(1)
      const [translation] = await sqlRows<{ translations: Record<string, { displayName: string }> }>('select translations from entity_translations where entity_id = $1 and entity_type = $2', [leftId, CUSTOMER_ENTITY_ID])
      expect(translation.translations.en.displayName, 'survivor locale wins').toBe('Left EN')
      expect(translation.translations.de.displayName, 'missing locale is added from the source').toBe('Right DE')
    } finally {
      await exec('delete from sales_orders where id = any($1::uuid[])', [salesIds.orders])
      await exec('delete from sales_quotes where id = any($1::uuid[])', [salesIds.quotes])
      await exec('delete from customer_group_memberships where group_id = any($1::uuid[])', [groupIds])
      await deleteByIds('customer_groups', groupIds)
      await exec('delete from entity_translations where entity_type = $1 and entity_id = any($2::text[])', [CUSTOMER_ENTITY_ID, translationEntityIds])
      if (documentId) await deleteDocument(request, token, documentId)
      await cleanupOwned(request, token, owned)
    }
  })

  test('removes the merged source from list, detail and search while keeping the survivor', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const response = await postMerge(request, token, 'people', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)
      expect(await listOwnedRows(request, token, 'people', rightId)).toHaveLength(0)
      expect(await listOwnedRows(request, token, 'people', leftId)).toHaveLength(1)
      expect((await apiRequest(request, 'GET', `/api/customers/people/${rightId}`, { token })).status()).toBe(404)
      expect((await apiRequest(request, 'GET', `/api/customers/people/${leftId}`, { token })).status()).toBe(200)
      const found = await listItems<{ id: string }>(request, token, `/api/customers/people?search=${encodeURIComponent(`Merge Right ${stamp}`)}`)
      expect(found.map((row) => row.id), 'search no longer returns the source').not.toContain(rightId)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('rejects stale tokens with 409 and leaves both people untouched', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createPerson(request, token, stamp, 'Left', owned, { jobTitle: 'Before' })
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      await createOwned(request, token, '/api/customers/comments', { entityId: rightId, body: `Pending comment ${stamp}` }, [])
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      for (const stale of [{ survivorUpdatedAt: '2000-01-01T00:00:00.000Z' }, { sourceUpdatedAt: '2000-01-01T00:00:00.000Z' }]) {
        const response = await postMerge(request, token, 'people', mergeBody(preview, { ...stale, values: { ...preview.left.fields, jobTitle: 'After' } }))
        expect(response.status(), JSON.stringify(stale)).toBe(409)
      }
      const [survivor] = await listOwnedRows<Record<string, unknown>>(request, token, 'people', leftId)
      expect(survivor.job_title).toBe('Before')
      expect(await listOwnedRows(request, token, 'people', rightId)).toHaveLength(1)
      expect(await count('select count(*) n from customer_comments where entity_id = $1', [rightId])).toBe(1)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('a view-only role gets 403 on preview and POST and both people stay unchanged', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const viewer = await createViewOnlyUser(request, superadminToken, scope, stamp)
    try {
      const leftId = await createPerson(request, token, stamp, 'Left', owned)
      const rightId = await createPerson(request, token, stamp, 'Right', owned)
      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      const previewAttempt = await apiRequest(request, 'GET', `/api/customers/people/merge?left=${leftId}&right=${rightId}`, { token: viewer.token })
      expect(previewAttempt.status(), 'preview needs the merge feature too').toBe(403)
      const response = await postMerge(request, viewer.token, 'people', mergeBody(preview))
      expect(response.status()).toBe(403)
      expect(await listOwnedRows(request, token, 'people', leftId)).toHaveLength(1)
      expect(await listOwnedRows(request, token, 'people', rightId)).toHaveLength(1)
    } finally {
      await viewer.cleanup()
      await cleanupOwned(request, token, owned)
    }
  })

  test('a person in another organization or tenant is refused exactly like a missing person', async ({ request }) => {
    test.setTimeout(180_000)
    const token = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const password = `QA-${randomUUID()}!aA1`
    const owned: OwnedRecord[] = []
    let foreignOrganizationId: string | null = null
    let otherTenantId: string | null = null
    let otherOrganizationId: string | null = null
    let otherRoleId: string | null = null
    let otherUserId: string | null = null
    let foreignPersonId: string | null = null
    let otherTenantPersonId: string | null = null
    let otherTenantToken: string | null = null
    try {
      const inScopeId = await createPerson(request, token, stamp, 'Home', owned)
      foreignOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA entity merge foreign ${stamp}`, tenantId: scope.tenantId })
      const foreignCreate = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: superadminToken, selectedOrgId: foreignOrganizationId, data: { firstName: 'Foreign', lastName: stamp, displayName: `Foreign ${stamp}` },
      })
      expect(foreignCreate.status(), await foreignCreate.text()).toBe(201)
      foreignPersonId = expectId((await readJsonSafe<{ id?: string }>(foreignCreate))?.id, 'foreign person id')

      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', { token: superadminToken, data: { name: `qa-entity-merge-tenant-${stamp}` } })
      expect(tenantResponse.status()).toBe(201)
      otherTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id')
      otherOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA entity merge other ${stamp}`, tenantId: otherTenantId })
      otherRoleId = await createRoleFixture(request, superadminToken, { name: `qa-entity-merge-other-${stamp}`, tenantId: otherTenantId })
      await setRoleAclFeatures(request, superadminToken, { roleId: otherRoleId, features: ['customers.*'], organizations: [otherOrganizationId] })
      const otherEmail = `qa-entity-merge-other-${stamp}@example.com`
      otherUserId = await createUserFixture(request, superadminToken, { email: otherEmail, password, organizationId: otherOrganizationId, roles: [otherRoleId], name: `QA other ${stamp}` })
      const { withCredentialIsolatedRequest } = await import('@open-mercato/core/helpers/integration/api')
      otherTenantToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, otherEmail, password))
      const otherCreate = await apiRequest(request, 'POST', '/api/customers/people', { token: otherTenantToken, data: { firstName: 'Other', lastName: stamp, displayName: `Other ${stamp}` } })
      expect(otherCreate.status(), await otherCreate.text()).toBe(201)
      otherTenantPersonId = expectId((await readJsonSafe<{ id?: string }>(otherCreate))?.id, 'other tenant person id')

      for (const outOfScopeId of [foreignPersonId, otherTenantPersonId]) {
        const missingId = randomUUID()
        const missingGet = await apiRequest(request, 'GET', `/api/customers/people/merge?left=${inScopeId}&right=${missingId}`, { token })
        const scopedGet = await apiRequest(request, 'GET', `/api/customers/people/merge?left=${inScopeId}&right=${outOfScopeId}`, { token })
        expect(scopedGet.status()).toBe(missingGet.status())
        expect(await readJsonSafe(scopedGet)).toEqual(await readJsonSafe(missingGet))
        const body = (id: string) => ({
          leftId: inScopeId, rightId: id, survivorId: inScopeId, sourceId: id,
          survivorUpdatedAt: new Date().toISOString(), sourceUpdatedAt: new Date().toISOString(),
          values: {}, customFields: {}, primaryAddressId: null, confirmations: [], choices: {},
        })
        const missingPost = await postMerge(request, token, 'people', body(missingId))
        const scopedPost = await postMerge(request, token, 'people', body(outOfScopeId))
        expect(scopedPost.status()).toBe(missingPost.status())
        expect(await readJsonSafe(scopedPost)).toEqual(await readJsonSafe(missingPost))
      }
      const foreignRows = await sqlRows<{ deleted_at: string | null }>('select deleted_at from customer_entities where id = any($1::uuid[])', [[foreignPersonId, otherTenantPersonId]])
      expect(foreignRows.every((row) => row.deleted_at === null)).toBe(true)
    } finally {
      if (otherTenantToken && otherTenantPersonId) await apiRequest(request, 'DELETE', `/api/customers/people?id=${otherTenantPersonId}`, { token: otherTenantToken }).catch(() => undefined)
      if (foreignPersonId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${foreignPersonId}`, { token: superadminToken, selectedOrgId: foreignOrganizationId! }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, otherUserId)
      await deleteRoleIfExists(request, superadminToken, otherRoleId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId)
      if (otherTenantId) await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${otherTenantId}`, { token: superadminToken }).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrganizationId)
      await cleanupOwned(request, token, owned)
    }
  })

  test('UI: select two rows, use the Merge bulk action, submit on the merge page and land on the survivor', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createPerson(request, token, stamp, 'Uileft', owned, { jobTitle: 'Left UI title' })
      const rightId = await createPerson(request, token, stamp, 'Uiright', owned, { jobTitle: 'Right UI title' })
      await login(page, 'admin')
      await page.goto('/backend/customers/people')
      await page.getByPlaceholder(/search/i).first().fill(stamp)
      const leftRow = page.getByRole('row').filter({ hasText: `Merge Uileft ${stamp}` })
      const rightRow = page.getByRole('row').filter({ hasText: `Merge Uiright ${stamp}` })
      await expect(leftRow).toBeVisible()
      await expect(rightRow).toBeVisible()
      await leftRow.getByRole('checkbox').check()
      await rightRow.getByRole('checkbox').check()
      await page.getByRole('button', { name: 'Merge people' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/people\/merge\?/)
      await expect(page.getByLabel(/Keep .* record/i).first()).toBeVisible()
      const differencesToggle = page.getByRole('checkbox', { name: 'Show differences only' })
      await expect(differencesToggle).toBeChecked()
      await expect(page.getByText('Left UI title').first()).toBeVisible()
      await differencesToggle.uncheck()
      await expect(differencesToggle).not.toBeChecked()
      await page.getByRole('button', { name: 'Merge people' }).click()
      await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Merge records' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/people-v2\/[0-9a-f-]{36}/)
      const survivorId = page.url().match(/people-v2\/([0-9a-f-]{36})/)![1]
      expect([leftId, rightId]).toContain(survivorId)
      const mergedSource = survivorId === leftId ? rightId : leftId
      expect((await apiRequest(request, 'GET', `/api/customers/people/${mergedSource}`, { token })).status()).toBe(404)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })
})
