import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { EUDR_RISK_CRITERIA_KEYS } from '../lib/reference-data'

export const documentedCriteria = Object.fromEntries(EUDR_RISK_CRITERIA_KEYS.map((key) => [key, { answer: 'no_concern' }]))

const cleanup: Array<() => Promise<unknown>> = []

test.afterEach(async () => {
  for (const remove of cleanup.splice(0)) await remove()
})

export async function uploadEvidence(request: APIRequestContext, token: string, recordId: string) {
  const { id } = await uploadAttachmentFixture(request, token, {
    entityId: 'eudr:eudr_evidence_submission', recordId, fileName: 'evidence.txt',
    mimeType: 'text/plain', buffer: Buffer.from('Evidence ' + recordId),
  })
  cleanup.push(() => deleteAttachmentIfExists(request, token, id))
  return id
}

export function registerTestFiling(id: string) {
  // Filed statements deliberately cannot be removed through normal CRUD.
  cleanup.unshift(() => withClient(async (client) => {
    await client.query("delete from eudr_due_diligence_statements where id = $1 and title like 'TC-EUDR-%'", [id])
  }))
}

async function createFixture(request: APIRequestContext, token: string, resource: string, data: Record<string, unknown>) {
  const path = '/api/eudr/' + resource
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.status(), resource).toBe(201)
  const { id } = await response.json() as { id: string }
  cleanup.push(() => apiRequest(request, 'DELETE', path + '?id=' + id, { token }))
  return id
}

export function createCocoaMapping(request: APIRequestContext, token: string) {
  return createFixture(request, token, 'product-mappings', { productId: randomUUID(), commodity: 'cocoa', hsCode: '1801' })
}

export async function supportFiling(request: APIRequestContext, token: string, statementId: string, commodity: 'coffee' | 'cocoa') {
  registerTestFiling(statementId)
  const productMappingId = await createFixture(request, token, 'product-mappings', {
    productId: randomUUID(), commodity, hsCode: commodity === 'coffee' ? '0901' : '1801',
  })
  const recordId = await createFixture(request, token, 'evidence-submissions', {
    productMappingId, commodity, statementId, supplierEntityId: randomUUID(), status: 'verified',
    originCountry: 'BR', producerName: 'Integration producer', quantityKg: 1500,
    harvestFrom: '2025-01-01', harvestTo: '2025-02-01', geolocation: { type: 'Point', coordinates: [-48, -21] },
  })
  await uploadEvidence(request, token, recordId)
  return createFixture(request, token, 'risk-assessments', { statementId, criteria: documentedCriteria, conclusion: 'negligible' })
}
