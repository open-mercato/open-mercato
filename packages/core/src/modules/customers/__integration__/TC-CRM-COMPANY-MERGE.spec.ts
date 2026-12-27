import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createDealFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  cleanupOwned,
  createCompany,
  createPerson,
  deleteByIds,
  exec,
  insertCart,
  insertExternalConversation,
  insertStaffProject,
  insertWarrantyClaim,
  listOwnedRows,
  loadPreview,
  mergeBody,
  postMerge,
  scopeOf,
  sqlRows,
  type OwnedRecord,
} from './helpers/entityMerge'

export const integrationMeta = { dependsOnModules: ['customers', 'staff', 'cart', 'warranty_claims', 'communication_channels'] }

const count = async (sql: string, params: unknown[]) => Number((await sqlRows<{ n: string }>(sql, params))[0].n)

test.describe('TC-CRM-COMPANY-MERGE: merge two companies', () => {
  test('applies billing field choices and keeps a single billing row on the survivor', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createCompany(request, token, stamp, 'Left', owned)
      const rightId = await createCompany(request, token, stamp, 'Right', owned)
      for (const [id, terms] of [[leftId, 'Left terms'], [rightId, 'Right terms']] as const) {
        await exec(`insert into customer_company_billing (id, organization_id, tenant_id, entity_id, payment_terms, preferred_currency, created_at, updated_at) values ($1,$2,$3,$4,$5,'PLN',now(),now())`,
          [randomUUID(), scope.organizationId, scope.tenantId, id, terms])
      }
      const preview = await loadPreview(request, token, 'companies', leftId, rightId)
      expect(preview.left.fields.paymentTerms).toBe('Left terms')
      expect(preview.right.fields.paymentTerms).toBe('Right terms')
      const response = await postMerge(request, token, 'companies', mergeBody(preview, { values: { ...preview.left.fields, paymentTerms: preview.right.fields.paymentTerms } }))
      expect(response.status(), await response.text()).toBe(200)
      const survivorBilling = await sqlRows<{ payment_terms: string }>('select payment_terms from customer_company_billing where entity_id = $1', [leftId])
      expect(survivorBilling).toHaveLength(1)
      expect(survivorBilling[0].payment_terms).toBe('Right terms')
    } finally {
      await exec('delete from customer_company_billing where entity_id = any($1::uuid[])', [owned.map((record) => record.id)])
      await cleanupOwned(request, token, owned)
    }
  })

  test('re-points a source-only billing row to the survivor', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createCompany(request, token, stamp, 'Left', owned)
      const rightId = await createCompany(request, token, stamp, 'Right', owned)
      await exec(`insert into customer_company_billing (id, organization_id, tenant_id, entity_id, payment_terms, preferred_currency, created_at, updated_at) values ($1,$2,$3,$4,'Source terms','PLN',now(),now())`,
        [randomUUID(), scope.organizationId, scope.tenantId, rightId])
      const preview = await loadPreview(request, token, 'companies', leftId, rightId)
      const response = await postMerge(request, token, 'companies', mergeBody(preview, { values: { ...preview.left.fields, paymentTerms: preview.right.fields.paymentTerms } }))
      expect(response.status(), await response.text()).toBe(200)
      const rows = await sqlRows<{ entity_id: string; payment_terms: string }>('select entity_id, payment_terms from customer_company_billing where entity_id = any($1::uuid[])', [[leftId, rightId]])
      expect(rows).toEqual([{ entity_id: leftId, payment_terms: 'Source terms' }])
    } finally {
      await exec('delete from customer_company_billing where entity_id = any($1::uuid[])', [owned.map((record) => record.id)])
      await cleanupOwned(request, token, owned)
    }
  })

  test('re-points primary-company people and collapses a person linked to both companies into one link with deduped roles', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createCompany(request, token, stamp, 'Left', owned)
      const rightId = await createCompany(request, token, stamp, 'Right', owned)
      const sourceOnlyPerson = await createPerson(request, token, stamp, 'Source only', owned, { companyEntityId: rightId })
      const bothPerson = await createPerson(request, token, stamp, 'Both', owned, { companyEntityId: rightId })
      const linked = await apiRequest(request, 'POST', `/api/customers/people/${bothPerson}/companies`, { token, data: { companyId: leftId, isPrimary: false } })
      expect(linked.ok(), await linked.text()).toBeTruthy()
      for (const [companyId, role] of [[leftId, 'buyer'], [leftId, 'sponsor'], [rightId, 'buyer'], [rightId, 'billing']] as const) {
        await exec(`insert into customer_person_company_roles (id, organization_id, tenant_id, person_entity_id, company_entity_id, role_value, created_at) values ($1,$2,$3,$4,$5,$6,now())`,
          [randomUUID(), scope.organizationId, scope.tenantId, bothPerson, companyId, role])
      }

      const preview = await loadPreview(request, token, 'companies', leftId, rightId)
      const response = await postMerge(request, token, 'companies', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)

      const profiles = await sqlRows<{ id: string; company_entity_id: string | null }>(
        'select p.id, p.company_entity_id from customer_people p join customer_entities e on e.id = p.entity_id where e.id = any($1::uuid[]) and e.deleted_at is null', [[sourceOnlyPerson, bothPerson]])
      expect(profiles.map((row) => row.company_entity_id), 'primary company points at the survivor').toEqual([leftId, leftId])
      expect(await count('select count(*) n from customer_person_company_links where person_entity_id = $1 and company_entity_id = $2 and deleted_at is null', [bothPerson, leftId])).toBe(1)
      expect(await count('select count(*) n from customer_person_company_links where company_entity_id = $1 and deleted_at is null', [rightId])).toBe(0)
      const roles = await sqlRows<{ role_value: string }>('select role_value from customer_person_company_roles where person_entity_id = $1 and company_entity_id = $2 order by role_value', [bothPerson, leftId])
      expect(roles.map((row) => row.role_value)).toEqual(['billing', 'buyer', 'sponsor'])
      expect(await count('select count(*) n from customer_person_company_roles where company_entity_id = $1', [rightId])).toBe(0)
    } finally {
      await exec('delete from customer_person_company_roles where company_entity_id = any($1::uuid[])', [owned.map((record) => record.id)])
      await cleanupOwned(request, token, owned)
    }
  })

  test('keeps one company link on a shared deal and moves source-only deals', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createCompany(request, token, stamp, 'Left', owned)
      const rightId = await createCompany(request, token, stamp, 'Right', owned)
      const sharedDeal = await createDealFixture(request, token, { title: `Shared ${stamp}`, companyIds: [leftId, rightId] })
      owned.push({ path: '/api/customers/deals', id: sharedDeal })
      const sourceDeal = await createDealFixture(request, token, { title: `Source ${stamp}`, companyIds: [rightId] })
      owned.push({ path: '/api/customers/deals', id: sourceDeal })
      const preview = await loadPreview(request, token, 'companies', leftId, rightId)
      const response = await postMerge(request, token, 'companies', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)
      expect(await sqlRows('select company_entity_id from customer_deal_companies where deal_id = $1', [sharedDeal])).toEqual([{ company_entity_id: leftId }])
      expect(await sqlRows('select company_entity_id from customer_deal_companies where deal_id = $1', [sourceDeal])).toEqual([{ company_entity_id: leftId }])
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('re-points children of the source and lifts a survivor that was a child of the source', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const grandId = await createCompany(request, token, stamp, 'Grand', owned)
      const sourceId = await createCompany(request, token, stamp, 'Source', owned)
      const survivorId = await createCompany(request, token, stamp, 'Survivor', owned)
      const childId = await createCompany(request, token, stamp, 'Child', owned)
      await exec('update customer_companies set parent_company_id = $1 where entity_id = $2', [grandId, sourceId])
      await exec('update customer_companies set parent_company_id = $1 where entity_id = any($2::uuid[])', [sourceId, [survivorId, childId]])
      const preview = await loadPreview(request, token, 'companies', survivorId, sourceId)
      const response = await postMerge(request, token, 'companies', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)
      const parents = await sqlRows<{ entity_id: string; parent_company_id: string | null }>(
        'select entity_id, parent_company_id from customer_companies where entity_id = any($1::uuid[])', [[survivorId, childId]])
      const parentOf = (id: string) => parents.find((row) => row.entity_id === id)?.parent_company_id
      expect(parentOf(survivorId)).toBe(grandId)
      expect(parentOf(childId)).toBe(survivorId)
    } finally {
      await exec('update customer_companies set parent_company_id = null where entity_id = any($1::uuid[])', [owned.map((record) => record.id)])
      await cleanupOwned(request, token, owned)
    }
  })

  test('blocks a merge whose source is a further ancestor of the survivor', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const sourceId = await createCompany(request, token, stamp, 'Source', owned)
      const middleId = await createCompany(request, token, stamp, 'Middle', owned)
      const survivorId = await createCompany(request, token, stamp, 'Survivor', owned)
      await exec('update customer_companies set parent_company_id = $1 where entity_id = $2', [sourceId, middleId])
      await exec('update customer_companies set parent_company_id = $1 where entity_id = $2', [middleId, survivorId])
      const preview = await loadPreview(request, token, 'companies', survivorId, sourceId)
      expect(preview.preflight.blockers.map((blocker) => blocker.code)).toContain('hierarchy_cycle')
      const response = await postMerge(request, token, 'companies', mergeBody(preview))
      expect(response.status()).toBe(409)
      expect(await count('select count(*) n from customer_entities where id = $1 and deleted_at is null', [sourceId])).toBe(1)
    } finally {
      await exec('update customer_companies set parent_company_id = null where entity_id = any($1::uuid[])', [owned.map((record) => record.id)])
      await cleanupOwned(request, token, owned)
    }
  })

  test('moves staff projects, carts, warranty claims and external conversations to the survivor', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = scopeOf(token)
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const ids = { projects: [] as string[], carts: [] as string[], claims: [] as string[], conversations: [] as string[] }
    try {
      const leftId = await createCompany(request, token, stamp, 'Left', owned)
      const rightId = await createCompany(request, token, stamp, 'Right', owned)
      ids.projects.push(await insertStaffProject(scope, rightId, `mq-${stamp}`))
      ids.carts.push(await insertCart(scope, rightId, null))
      ids.carts.push(await insertCart(scope, leftId, [leftId, rightId]))
      ids.claims.push(await insertWarrantyClaim(scope, rightId, `MQ-${stamp}`))
      ids.conversations.push(await insertExternalConversation(scope, rightId))

      const preview = await loadPreview(request, token, 'companies', leftId, rightId)
      const byId = Object.fromEntries(preview.participants.map((entry) => [entry.participantId, entry]))
      expect(byId['staff.customer-refs'].sourceCount).toBe(1)
      expect(byId['cart.customer'].sourceCount).toBe(2)
      expect(byId['warranty_claims.customer'].sourceCount).toBe(1)
      const response = await postMerge(request, token, 'companies', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)

      expect((await sqlRows<{ customer_id: string }>('select customer_id from staff_time_projects where id = any($1::uuid[])', [ids.projects])).map((row) => row.customer_id)).toEqual([leftId])
      const carts = await sqlRows<{ customer_id: string; customer_ids: string[] | null }>('select customer_id, customer_ids from carts where id = any($1::uuid[]) order by created_at, id', [ids.carts])
      expect(carts.every((row) => row.customer_id === leftId)).toBe(true)
      const multi = carts.find((row) => row.customer_ids)
      expect(multi?.customer_ids, 'cart customer id list is deduped onto the survivor').toEqual([leftId])
      expect((await sqlRows<{ customer_id: string }>('select customer_id from warranty_claims where id = any($1::uuid[])', [ids.claims])).map((row) => row.customer_id)).toEqual([leftId])
      expect((await sqlRows<{ contact_person_id: string }>('select contact_person_id from external_conversations where id = any($1::uuid[])', [ids.conversations])).map((row) => row.contact_person_id)).toEqual([leftId])
    } finally {
      await deleteByIds('staff_time_projects', ids.projects)
      await deleteByIds('carts', ids.carts)
      await deleteByIds('warranty_claims', ids.claims)
      await deleteByIds('external_conversations', ids.conversations)
      await cleanupOwned(request, token, owned)
    }
  })

  test('removes the merged source company from list and detail', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createCompany(request, token, stamp, 'Left', owned)
      const rightId = await createCompany(request, token, stamp, 'Right', owned)
      const preview = await loadPreview(request, token, 'companies', leftId, rightId)
      const response = await postMerge(request, token, 'companies', mergeBody(preview))
      expect(response.status(), await response.text()).toBe(200)
      expect(await listOwnedRows(request, token, 'companies', rightId)).toHaveLength(0)
      expect(await listOwnedRows(request, token, 'companies', leftId)).toHaveLength(1)
      expect((await apiRequest(request, 'GET', `/api/customers/companies/${rightId}`, { token })).status()).toBe(404)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })

  test('UI: select two rows, use the Merge bulk action, submit and land on the surviving company', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    try {
      const leftId = await createCompany(request, token, stamp, 'Uileft', owned)
      const rightId = await createCompany(request, token, stamp, 'Uiright', owned)
      await login(page, 'admin')
      await page.goto('/backend/customers/companies')
      await page.getByPlaceholder(/search/i).first().fill(stamp)
      const leftRow = page.getByRole('row').filter({ hasText: `Merge Uileft ${stamp}` })
      const rightRow = page.getByRole('row').filter({ hasText: `Merge Uiright ${stamp}` })
      await expect(leftRow).toBeVisible()
      await expect(rightRow).toBeVisible()
      await leftRow.getByRole('checkbox').check()
      await rightRow.getByRole('checkbox').check()
      await page.getByRole('button', { name: 'Merge companies' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/companies\/merge\?/)
      await page.getByRole('button', { name: 'Merge companies' }).click()
      await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Merge records' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/companies-v2\/[0-9a-f-]{36}/)
      const survivorId = page.url().match(/companies-v2\/([0-9a-f-]{36})/)![1]
      expect([leftId, rightId]).toContain(survivorId)
      const mergedSource = survivorId === leftId ? rightId : leftId
      expect((await apiRequest(request, 'GET', `/api/customers/companies/${mergedSource}`, { token })).status()).toBe(404)
    } finally {
      await cleanupOwned(request, token, owned)
    }
  })
})
