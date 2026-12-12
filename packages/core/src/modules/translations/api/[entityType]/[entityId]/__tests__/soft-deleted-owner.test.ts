import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { GET } from '../route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const entityType = 'resources:resources_resource'
const exemptEntityType = 'example:hard_record'
const entityId = '44444444-4444-4444-8444-444444444444'

const db = {
  selectFrom: jest.fn().mockReturnThis(),
  selectAll: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  executeTakeFirst: jest.fn(),
}

const ownerDb = {
  selectFrom: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  executeTakeFirst: jest.fn(),
}

const scopedProperties = {
  id: { fieldNames: ['id'] },
  tenantId: { fieldNames: ['tenant_id'] },
}

const em = {
  getKysely: jest.fn(() => ownerDb),
  getMetadata: () => ({
    getAll: () => [
      {
        className: 'ResourcesResource',
        tableName: 'resources_resources',
        primaryKeys: ['id'],
        properties: { ...scopedProperties, deletedAt: { fieldNames: ['deleted_at'] } },
      },
      {
        className: 'HardRecord',
        tableName: 'example_hard_records',
        primaryKeys: ['id'],
        properties: scopedProperties,
      },
    ],
  }),
}

const context = {
  container: { resolve: jest.fn() },
  auth: { tenantId, sub: userId },
  em,
  db,
  organizationId,
  tenantId,
  commandCtx: {},
}

jest.mock('@open-mercato/core/modules/translations/api/context', () => ({
  resolveTranslationsRouteContext: jest.fn(async () => context),
  requireTranslationFeatures: jest.fn(async () => undefined),
  resolveTranslationsActorId: jest.fn(() => userId),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => `translated:${key}`,
  })),
}))

const makeGetRequest = (type = entityType) => new Request(`http://localhost/api/translations/${type}/${entityId}`)

const routeParams = { params: { entityType, entityId } }

describe('translations entity read route owner visibility', () => {
  beforeAll(() => {
    registerEntityIds({
      resources: { resources_resource: entityType },
      example: { hard_record: exemptEntityType },
    })
  })

  beforeEach(() => {
    jest.clearAllMocks()
    ownerDb.executeTakeFirst.mockReset()
    db.executeTakeFirst.mockResolvedValue({
      entity_type: entityType,
      entity_id: entityId,
      translations: { de: { name: 'Ressource' } },
      created_at: new Date('2026-10-01T08:00:00.000Z'),
      updated_at: new Date('2026-10-01T08:00:00.000Z'),
    })
  })

  it.each([
    ['missing', undefined],
    ['soft-deleted', { deleted_at: new Date('2026-10-01T08:00:00.000Z') }],
  ])('answers 404 when the registered owner is %s', async (_state, owner) => {
    ownerDb.executeTakeFirst.mockResolvedValue(owner)

    const response = await GET(makeGetRequest(), routeParams)

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'translated:translations.errors.notFound' })
    expect(ownerDb.selectFrom).toHaveBeenCalledWith('resources_resources')
    expect(ownerDb.where).toHaveBeenCalledWith('id', '=', entityId)
  })

  it('returns the translations while the owning record is live', async () => {
    ownerDb.executeTakeFirst.mockResolvedValue({ deleted_at: null })

    const response = await GET(makeGetRequest(), routeParams)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({ entityId, translations: { de: { name: 'Ressource' } } }),
    )
  })

  it.each(['example:unknown_record', exemptEntityType])('retains existing reads for %s', async (type) => {
    db.executeTakeFirst.mockResolvedValue({ entity_type: type, entity_id: entityId, translations: { de: { name: 'Ressource' } } })

    const response = await GET(makeGetRequest(type), { params: { entityType: type, entityId } })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ entityType: type, entityId, translations: { de: { name: 'Ressource' } } })
    expect(em.getKysely).not.toHaveBeenCalled()
  })

  it('fails closed when the owner lookup errors', async () => {
    ownerDb.executeTakeFirst.mockRejectedValue(new Error('[internal] owner lookup failed'))

    const response = await GET(makeGetRequest(), routeParams)

    expect(response.status).toBe(500)
  })

  it('skips the owner lookup when no translations exist', async () => {
    db.executeTakeFirst.mockResolvedValue(undefined)

    const response = await GET(makeGetRequest(), routeParams)

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'translated:translations.errors.notFound' })
    expect(em.getKysely).not.toHaveBeenCalled()
  })
})
