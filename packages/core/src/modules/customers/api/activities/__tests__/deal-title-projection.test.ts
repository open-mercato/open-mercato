/** @jest-environment node */

import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { CustomerActivity, CustomerDeal } from '../../../data/entities'
import { GET } from '../route'

const TENANT_ID = '123e4567-e89b-41d3-a456-426614174010'
const ORG_ID = '123e4567-e89b-41d3-a456-426614174001'
const DEAL_ID = '123e4567-e89b-41d3-a456-426614174020'
const ENTITY_ID = '123e4567-e89b-41d3-a456-426614174030'

const deal = { id: DEAL_ID, organizationId: ORG_ID, title: 'Secret deal' }
const mockEm = {
  find: jest.fn(async (entity: unknown) => (entity === CustomerDeal ? [deal] : [])),
  count: jest.fn(async () => 1),
}
let mockContext: Record<string, unknown> = {}

jest.mock('../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(async () => ({ unified: false, legacyAdapters: true, externalSync: false })),
}))
jest.mock('../../../lib/interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn(async () => mockContext),
}))
jest.mock('../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
  loadCustomerSummaries: jest.fn(async () => new Map()),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback: string) => fallback })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: jest.fn(async (_em: unknown, entity: { name?: string }) => (
    entity.name === 'CustomerActivity' ? [[mockActivity], 1] : [[], 0]
  )),
  findWithDecryption: jest.fn(async (_em: unknown, entity: { name?: string }) => (entity.name === 'CustomerDeal' ? [mockDeal] : [])),
}))

const mockDeal = deal
const mockActivity: Partial<Record<keyof CustomerActivity, unknown>> = {
  id: 'activity-1',
  activityType: 'call',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  entity: ENTITY_ID,
  deal: DEAL_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
}

async function listTitles(level: 'hidden' | 'masked' | null) {
  const fixture = level
    ? createRecordAccessFixture({ fieldLevels: { 'customers:customer_deal': { title: level } } })
    : null
  const container = {
    resolve: (name: string) => {
      if (name === 'accessScopeQueryHook') return fixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return fixture?.fieldHook ?? null
      return null
    },
  }
  mockContext = {
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: false },
    em: mockEm,
    organizationIds: [ORG_ID],
    selectedOrganizationId: ORG_ID,
    scope: { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID },
    container,
  }
  const response = await GET(new Request('http://localhost/api/customers/activities?page=1&pageSize=50'))
  const body = await response.json() as { items: Array<{ dealTitle: string | null }> }
  return { status: response.status, titles: body.items.map((item) => item.dealTitle) }
}

describe('GET /api/customers/activities deal title', () => {
  it('returns the title when no field rule applies', async () => {
    await expect(listTitles(null)).resolves.toEqual({ status: 200, titles: ['Secret deal'] })
  })

  it('applies the deal field rules to the title', async () => {
    await expect(listTitles('masked')).resolves.toEqual({ status: 200, titles: ['••••'] })
    await expect(listTitles('hidden')).resolves.toEqual({ status: 200, titles: [null] })
  })
})
