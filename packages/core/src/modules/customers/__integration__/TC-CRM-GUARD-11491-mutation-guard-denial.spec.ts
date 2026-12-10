import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { createDictionaryFixture } from '@open-mercato/core/helpers/integration/dictionariesFixtures'
import { deleteEntityByPathIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'dictionaries', 'example', 'progress', 'auth', 'directory'] }

const sourcePath = '/api/customers/dictionaries/sources'
const dealsPath = '/api/customers/deals'
const denialHeader = 'x-om-test-guard-deny'

async function expectGuardDenial(response: APIResponse, target: string) {
  expect(response.ok()).toBe(false)
  expect(response.status()).toBe(422)
  const body = await readJsonSafe(response)
  expect(body).toMatchObject({ error: 'example test guard denied', guardId: `example.test-guard-deny.${target}` })
  expect(body).not.toHaveProperty('progressJobId')
}

async function dictionaryEntries(request: APIRequestContext, token: string, path: string) {
  const response = await apiRequest(request, 'GET', `${path}?labels=base`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items: { id: string; value: string; label: string }[] }>(response)
  expect(body?.items).toEqual(expect.any(Array))
  return body!.items
}

test('TC-CRM-GUARD-11491 customer dictionary upsert applies the guard for the selected operation', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const value = `qa-source-${randomUUID()}`
  const data = { value, label: 'Original label' }
  const findSource = async () => (await dictionaryEntries(request, token, sourcePath)).find((entry) => entry.value === value)
  try {
    const deniedCreate = await apiRequest(request, 'POST', sourcePath, {
      token, data, headers: { [denialHeader]: 'create' },
    })
    await expectGuardDenial(deniedCreate, 'customers.dictionary_entry')
    expect(await findSource()).toBeUndefined()

    const created = await apiRequest(request, 'POST', sourcePath, { token, data })
    expect(created.status()).toBe(201)
    const entryId = expectId((await readJsonSafe<{ id: string }>(created))?.id, 'Created source id')

    const allowedLabel = 'Allowed update'
    const allowed = await apiRequest(request, 'POST', sourcePath, {
      token, data: { value, label: allowedLabel }, headers: { [denialHeader]: 'create' },
    })
    expect(allowed.status()).toBe(200)
    expect(await readJsonSafe(allowed)).toMatchObject({ id: entryId, label: allowedLabel })

    const deniedUpdate = await apiRequest(request, 'POST', sourcePath, {
      token, data: { value, label: 'Denied update' }, headers: { [denialHeader]: 'update' },
    })
    await expectGuardDenial(deniedUpdate, 'customers.dictionary_entry')
    expect(await findSource()).toMatchObject({ id: entryId, label: allowedLabel })
  } finally {
    const entry = await findSource()
    if (entry) await deleteEntityByPathIfExists(request, token, `${sourcePath}/${entry.id}`)
  }
})

test('TC-CRM-GUARD-11491 dictionary update and delete denials preserve the dictionary', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const name = 'Mutation guard dictionary'
  const dictionaryId = await createDictionaryFixture(request, token, { key: `qa-guard-${randomUUID()}`, name })
  const path = `/api/dictionaries/${dictionaryId}`
  try {
    const updated = await apiRequest(request, 'PATCH', path, {
      token, data: { name: 'Denied rename' }, headers: { [denialHeader]: 'update' },
    })
    await expectGuardDenial(updated, 'dictionaries.dictionary')
    const afterUpdate = await apiRequest(request, 'GET', path, { token })
    expect(afterUpdate.status()).toBe(200)
    expect(await readJsonSafe(afterUpdate)).toMatchObject({ id: dictionaryId, name })

    const deleted = await apiRequest(request, 'DELETE', path, { token, headers: { [denialHeader]: 'delete' } })
    await expectGuardDenial(deleted, 'dictionaries.dictionary')
    const afterDelete = await apiRequest(request, 'GET', path, { token })
    expect(afterDelete.status()).toBe(200)
    expect(await readJsonSafe(afterDelete)).toMatchObject({ id: dictionaryId, name, isActive: true })
  } finally {
    await deleteEntityByPathIfExists(request, token, path)
  }
})

test('TC-CRM-GUARD-11491 denied bulk owner and stage updates leave the deal and progress jobs unchanged', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const setupToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(adminToken)
  const stamp = randomUUID()
  const email = `qa-guard-${stamp}@example.invalid`
  const password = `Qa1!${stamp}`
  const initialStageLabel = `Initial ${stamp}`
  const targetStageLabel = `Target ${stamp}`
  let organizationId: string | null = null
  let ownerId: string | null = null
  let token: string | null = null
  let companyId: string | null = null
  let pipelineId: string | null = null
  let initialStageId: string | null = null
  let targetStageId: string | null = null
  let dealId: string | null = null
  try {
    organizationId = await createOrganizationFixture(request, setupToken, { tenantId, name: `Guard test ${stamp}` })
    ownerId = await createUserFixture(request, setupToken, { email, password, organizationId, roles: [] })
    await setUserAclVisibility(request, setupToken, {
      userId: ownerId, organizations: [organizationId], features: ['customers.*', 'progress.view'],
    })
    token = await getAuthToken(request, email, password)
    expect(getTokenContext(token).organizationId).toBe(organizationId)
    companyId = await createCompanyFixture(request, token, 'Guard test company')
    pipelineId = await createPipelineFixture(request, token, { name: 'Guard test pipeline' })
    initialStageId = await createPipelineStageFixture(request, token, { pipelineId, label: initialStageLabel, order: 0 })
    targetStageId = await createPipelineStageFixture(request, token, { pipelineId, label: targetStageLabel, order: 1 })
    dealId = await createDealFixture(request, token, {
      title: 'Guard test deal', companyIds: [companyId], ownerUserId: ownerId, pipelineId, pipelineStageId: initialStageId,
    })

    const operations = [
      { route: 'bulk-update-owner', jobType: 'customers.deals.bulk_update_owner', fields: { ownerUserId: null } },
      { route: 'bulk-update-stage', jobType: 'customers.deals.bulk_update_stage', fields: { pipelineStageId: targetStageId } },
    ]
    for (const { route, jobType, fields } of operations) {
      const response = await apiRequest(request, 'POST', `${dealsPath}/${route}`, {
        token, data: { ids: [dealId], ...fields }, headers: { [denialHeader]: 'update' },
      })
      await expectGuardDenial(response, 'customers.deal')

      const jobs = await apiRequest(request, 'GET', `/api/progress/jobs?jobType=${jobType}&includeCompleted=true`, { token })
      expect(jobs.status()).toBe(200)
      expect(await readJsonSafe(jobs)).toMatchObject({ total: 0, items: [] })

      const deal = await apiRequest(request, 'GET', `${dealsPath}?id=${dealId}`, { token })
      expect(deal.status()).toBe(200)
      expect(await readJsonSafe(deal)).toMatchObject({
        items: [{ id: dealId, owner_user_id: ownerId, pipeline_stage_id: initialStageId }],
      })
    }
  } finally {
    await deleteEntityIfExists(request, token, dealsPath, dealId)
    await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', targetStageId)
    await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', initialStageId)
    await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    try {
      if (token && (initialStageId || targetStageId)) {
        const path = '/api/customers/dictionaries/pipeline-stages'
        const entries = await dictionaryEntries(request, token, path)
        for (const entry of entries.filter(({ value }) => value === initialStageLabel || value === targetStageLabel)) {
          await deleteEntityByPathIfExists(request, token, `${path}/${entry.id}`)
        }
      }
    } finally {
      await deleteUserIfExists(request, setupToken, ownerId)
      await deleteOrganizationIfExists(request, setupToken, organizationId)
    }
  }
})
