import { randomBytes, randomUUID } from 'node:crypto'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { registerEntityIds, getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createEncryptionMapsExecutor } from '@open-mercato/shared/lib/encryption/__tests__/fixtures/encryptionMapsTable'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { defaultEncryptionMaps } from '../../encryption'
import { GET } from '../../api/events/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveOrganizationScopeForRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({ resolveTenantEncryptionService: jest.fn() }))

it('decrypts the owner’s event title through the scoped list route with TDE enabled', async () => {
  const previous = process.env.TENANT_DATA_ENCRYPTION
  const ids = getEntityIds(false)
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const key = randomBytes(32).toString('base64')
  const [policy] = defaultEncryptionMaps
  const event = {
    id: randomUUID(), tenantId, organizationId, ownerUserId: userId, connectionId: randomUUID(),
    kind: 'meeting', title: encryptWithAesGcm('Meeting', key).value, providerKey: 'fixture',
    startsAt: new Date('2026-01-01T10:00:00Z'), endsAt: new Date('2026-01-01T11:00:00Z'), updatedAt: new Date(),
    __meta: {
      className: 'CalendarExternalEvent', tableName: 'calendar_sync_external_events',
      properties: { title: { name: 'title', fieldName: 'title' } },
    },
  }
  const em = {
    fork: jest.fn(),
    find: jest.fn().mockResolvedValueOnce([event]).mockResolvedValueOnce([]),
    execute: createEncryptionMapsExecutor(() => [{
      entity_id: policy.entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: policy.fields,
    }]),
    getMetadata: () => undefined,
    getComparator: () => undefined,
  }
  em.fork.mockReturnValue(em)
  try {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    registerEntityIds({ calendar_sync: { calendar_external_event: policy.entityId } })
    const service = new TenantDataEncryptionService(em as never, {
      isolatedKeyCache: true,
      kms: {
        getTenantDek: async id => id === tenantId ? { tenantId, key, fetchedAt: Date.now() } : null,
        createTenantDek: async () => null,
        isHealthy: () => true,
      },
    })
    jest.mocked(resolveTenantEncryptionService).mockReturnValue(service)
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId, roles: [] })
    jest.mocked(createRequestContainer).mockResolvedValue({ resolve: () => em } as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId],
    })
    const response = await GET(new Request('https://example.test/api/calendar_sync/events?from=2026-01-01&to=2026-01-02'))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [{ title: 'Meeting' }] })
  } finally {
    registerEntityIds(ids)
    if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previous
  }
})
