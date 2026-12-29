/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { DeletedTranslationSnapshot } from '@open-mercato/core/helpers/localization/deletedTranslations'
import { E } from '#generated/entities.ids.generated'
import type { CatalogOffer, CatalogProduct } from '../../data/entities'
import {
  applyOfferChanges,
  commitOfferEffects,
  offerProductScope,
  type OfferAuditSnapshot,
  type OfferChangePlan,
} from '../offerChanges'

const capturedEms = new WeakSet<object>()
const captureDeletedTranslationsMock = jest.fn()
const setCustomFieldsIfAnyMock = jest.fn()
const emitCatalogQueryIndexEventMock = jest.fn()

jest.mock('@open-mercato/core/helpers/localization/deletedTranslations', () => ({
  captureDeletedTranslations: (...args: unknown[]) => captureDeletedTranslationsMock(...args),
  wereDeletedTranslationsCaptured: (em: object) => capturedEms.has(em),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  setCustomFieldsIfAny: (...args: unknown[]) => setCustomFieldsIfAnyMock(...args),
}))

jest.mock('../shared', () => {
  const actual = jest.requireActual('../shared')
  return {
    ...actual,
    emitCatalogQueryIndexEvent: (...args: unknown[]) => emitCatalogQueryIndexEventMock(...args),
  }
})

describe('offerChanges translation cleanup and effect scoping (#14236)', () => {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const productId = randomUUID()
  const offerId = randomUUID()
  const channelId = randomUUID()
  const product = { id: productId, tenantId, organizationId } as CatalogProduct
  const offer = {
    id: offerId,
    channelId,
    title: 'Channel offer',
    description: null,
    defaultMediaId: null,
    defaultMediaUrl: null,
    metadata: null,
    isActive: true,
    updatedAt: new Date('2026-01-01T10:00:00.000Z'),
  } as CatalogOffer

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('passes only tenantId and organizationId (no product key) when capturing deleted offer translations', async () => {
    const em = {
      remove: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    } as unknown as EntityManager
    const snapshot: OfferAuditSnapshot = {
      id: offerId,
      channelId,
      title: offer.title,
      description: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      metadata: null,
      isActive: true,
      updatedAt: offer.updatedAt.toISOString(),
      custom: {},
    }
    const deletedTranslation: DeletedTranslationSnapshot = {
      id: randomUUID(),
      entityType: E.catalog.catalog_offer,
      entityId: offerId,
      translations: { pl: { title: 'Oferta kanałowa' } },
      createdAt: '2026-01-01T09:00:00.000Z',
    }
    captureDeletedTranslationsMock.mockImplementationOnce(async (targetEm: object, scope: Record<string, unknown>) => {
      // EntityTranslation has no `product` column; spreading an extra `product`
      // property causes MikroORM to throw `Trying to query by not existing property EntityTranslation.product`.
      expect(Object.keys(scope).sort()).toEqual(['organizationId', 'tenantId'])
      expect(scope).toEqual({ tenantId, organizationId })
      capturedEms.add(targetEm)
      return [deletedTranslation]
    })

    const plan: OfferChangePlan = {
      upserts: [],
      deletes: [{ record: offer, custom: {}, afterSuccess: undefined }],
      snapshots: new Map([[offerId, snapshot]]),
    }

    const handled = await applyOfferChanges(em, product, plan)

    expect(handled).toBe(true)
    expect(captureDeletedTranslationsMock).toHaveBeenCalledTimes(1)
    expect(captureDeletedTranslationsMock).toHaveBeenCalledWith(
      em,
      { tenantId, organizationId },
      [{ entityType: E.catalog.catalog_offer, entityId: offerId }],
    )
    expect(snapshot.translations).toEqual([deletedTranslation])
    expect(em.remove).toHaveBeenCalledWith(offer)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('does not capture deleted translations when no offers are deleted', async () => {
    const em = {
      remove: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
      nativeUpdate: jest.fn(),
      create: jest.fn(),
      persist: jest.fn(),
    } as unknown as EntityManager
    const plan: OfferChangePlan = {
      upserts: [],
      deletes: [],
      snapshots: new Map(),
    }

    const handled = await applyOfferChanges(em, product, plan)

    expect(handled).toBe(false)
    expect(captureDeletedTranslationsMock).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('narrows scope to tenantId and organizationId in commitOfferEffects', async () => {
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    const ctx = {} as CommandRuntimeContext
    const dataEngine = {} as DataEngine

    await commitOfferEffects(ctx, dataEngine, offerProductScope(product), [
      { id: offerId, action: 'deleted', custom: { badge: null }, afterSuccess, translationsHandled: true },
    ])

    expect(setCustomFieldsIfAnyMock).toHaveBeenCalledTimes(1)
    const customFieldArgs = setCustomFieldsIfAnyMock.mock.calls[0][0] as Record<string, unknown>
    expect(customFieldArgs).not.toHaveProperty('product')
    expect(customFieldArgs).toEqual({
      dataEngine,
      entityId: E.catalog.catalog_offer,
      recordId: offerId,
      tenantId,
      organizationId,
      values: { badge: null },
    })

    expect(emitCatalogQueryIndexEventMock).toHaveBeenCalledTimes(1)
    const indexArgs = emitCatalogQueryIndexEventMock.mock.calls[0][1] as Record<string, unknown>
    expect(indexArgs).not.toHaveProperty('product')
    expect(indexArgs).toEqual({
      entityType: E.catalog.catalog_offer,
      recordId: offerId,
      tenantId,
      organizationId,
      action: 'deleted',
      translationsHandled: true,
    })
    expect(afterSuccess).toHaveBeenCalledWith(offerId)
  })
})
