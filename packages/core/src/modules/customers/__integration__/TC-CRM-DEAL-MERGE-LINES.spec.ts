import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createDealFixture, deleteEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'currencies', 'auth', 'directory'] }

const DEALS_PATH = '/api/customers/deals'
const LINES_PATH = '/api/customers/deal-line-items'

type Deal = { updatedAt: string; valueMode: string; valueAmount: string | null; calculatedValue: { amount: string } | null }
type Line = { id: string; name: string }

async function readDeal(request: APIRequestContext, token: string, id: string): Promise<Deal> {
  const response = await apiRequest(request, 'GET', `${DEALS_PATH}/${id}?view=lite`, { token })
  expect(response.status(), await response.text()).toBe(200)
  return (await readJsonSafe<{ deal: Deal }>(response))!.deal
}

async function readLines(request: APIRequestContext, token: string, dealId: string): Promise<Line[]> {
  const response = await apiRequest(request, 'GET', `${LINES_PATH}?dealId=${dealId}`, { token })
  expect(response.status(), await response.text()).toBe(200)
  return (await readJsonSafe<{ items: Line[] }>(response))!.items
}

async function addLine(request: APIRequestContext, token: string, dealId: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', LINES_PATH, {
    token,
    data: {
      dealId, name, clientMutationId: randomUUID(), quantity: '2', valueMode: 'line_items',
      unitPrice: { amount: '125.25', currencyCode: 'EUR' },
      expectedDealUpdatedAt: (await readDeal(request, token, dealId)).updatedAt,
    },
  })
  expect(response.status(), await response.text()).toBe(201)
  return (await readJsonSafe<{ id: string }>(response))!.id
}

async function merge(request: APIRequestContext, token: string, survivorId: string, sourceId: string) {
  const [survivor, source] = [await readDeal(request, token, survivorId), await readDeal(request, token, sourceId)]
  return apiRequest(request, 'POST', `${DEALS_PATH}/merge`, {
    token,
    data: {
      survivorId, sourceId, survivorUpdatedAt: survivor.updatedAt, sourceUpdatedAt: source.updatedAt,
      values: {
        title: 'Merged with lines', description: null, status: 'open', pipelineStage: null, pipelineId: null,
        pipelineStageId: null, valueAmount: '250.5', valueCurrency: 'EUR', probability: null, expectedCloseAt: null,
        ownerUserId: null, source: null, lossReasonId: null, lossNotes: null,
      },
      customFields: {}, personIds: [], companyIds: [], primaryPersonEntityId: null,
    },
  })
}

test('TC-CRM-DEAL-MERGE-LINES moves line items and refuses to combine two sets', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const deals: string[] = []
  try {
    for (const label of ['survivor', 'source', 'other']) {
      deals.push(await createDealFixture(request, token, {
        title: `Lines ${label} ${randomUUID()}`, valueAmount: 10, valueCurrency: 'EUR',
      }))
    }
    const [survivorId, sourceId, otherId] = deals
    const lineId = await addLine(request, token, sourceId, 'Implementation')
    await addLine(request, token, otherId, 'Support')

    const merged = await merge(request, token, survivorId, sourceId)
    expect(merged.status(), await merged.text()).toBe(200)
    expect((await readLines(request, token, survivorId)).map((line) => line.id)).toEqual([lineId])
    expect(await readDeal(request, token, survivorId)).toMatchObject({
      valueMode: 'line_items', valueAmount: '250.5', calculatedValue: { amount: '250.5' },
    })

    const refused = await merge(request, token, survivorId, otherId)
    expect(refused.status(), await refused.text()).toBe(400)
    expect(await readLines(request, token, survivorId)).toHaveLength(1)
    expect(await readLines(request, token, otherId)).toHaveLength(1)
  } finally {
    for (const id of deals) await deleteEntityIfExists(request, token, DEALS_PATH, id)
  }
})
