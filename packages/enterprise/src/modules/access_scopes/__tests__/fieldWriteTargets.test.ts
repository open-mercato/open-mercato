/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import { asValue, createContainer } from 'awilix'
import { defaultLoadFieldWriteTargets } from '../services/fieldWrites'

jest.mock('@open-mercato/shared/lib/query/engine', () => ({
  resolveRegisteredEntityTableName: () => 'customer_deals',
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-000000000001'
const DEAL = '30000000-0000-4000-8000-000000000001'

function containerWith(decryptEntityPayload: () => Promise<Record<string, unknown>>) {
  const rows = [{ id: DEAL, organization_id: ORG, value_amount: 'sealed:abc' }]
  const query = {
    select: () => query,
    where: () => query,
    execute: async () => rows,
  }
  const em = { getKysely: () => ({ selectFrom: () => query }) }
  const container = createContainer()
  container.register({
    em: asValue(em),
    tenantEncryptionService: asValue({ decryptEntityPayload }),
  })
  return container
}

const query = { entityId: 'customers:customer_deal', ids: [DEAL], tenantId: TENANT, fields: ['value_amount'] }

describe('defaultLoadFieldWriteTargets', () => {
  test('returns the decrypted stored values of the addressed records', async () => {
    const container = containerWith(async () => ({ value_amount: '1000' }))
    const targets = await defaultLoadFieldWriteTargets(container, query)
    expect(targets.get(DEAL)).toEqual({ organizationId: ORG, stored: { value_amount: '1000' } })
  })

  test('fails closed when the stored values cannot be decrypted, so a posted mask is never taken as a new value', async () => {
    const container = containerWith(async () => {
      throw new Error('kms unavailable')
    })
    await expect(defaultLoadFieldWriteTargets(container, query)).rejects.toThrow('kms unavailable')
  })
})
