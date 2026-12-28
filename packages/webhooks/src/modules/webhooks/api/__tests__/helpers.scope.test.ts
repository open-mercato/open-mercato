import type { EntityManager } from '@mikro-orm/postgresql'
import { findScopedDelivery, findScopedWebhook, resolveWebhookRequestScope } from '../helpers'

const resolveContainerValue = jest.fn()
const createRequestContainerMock = jest.fn(async () => ({ resolve: resolveContainerValue }))
const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => createRequestContainerMock(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (request: Request) => getAuthFromRequestMock(request),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (input: unknown) => resolveOrganizationScopeForRequestMock(input),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

describe('resolveWebhookRequestScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({ tenantId: 'tenant-1', orgId: 'org-home' })
  })

  it('uses dispatcher-supplied auth without calling getAuthFromRequest (WHK-21)', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: 'tenant-1', selectedId: 'org-selected', filterIds: ['org-selected'], allowedIds: ['org-home', 'org-selected'],
    })

    const result = await resolveWebhookRequestScope(
      new Request('http://localhost/api/webhooks'),
      { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home', roles: [] },
    )

    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: 'org-selected',
      allowedOrganizationIds: ['org-selected'],
    })
  })

  it('denies an explicit empty organization scope before resolving the entity manager', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    await expect(resolveWebhookRequestScope(new Request('http://localhost/api/webhooks'))).rejects.toEqual(
      expect.objectContaining({ status: 403, body: { error: 'Forbidden' } }),
    )
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })

  it('keeps an unrestricted all-organizations selection instead of falling back to the home organization', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: 'tenant-1', selectedId: null, filterIds: null, allowedIds: null,
    })

    await expect(resolveWebhookRequestScope(new Request('http://localhost/api/webhooks'))).resolves.toMatchObject({
      tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null,
    })
  })

  it('retains the feature-bound organization filter for an all-organizations selection', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: 'tenant-1', selectedId: null, filterIds: ['org-other'], allowedIds: ['org-home', 'org-other'],
    })

    await expect(resolveWebhookRequestScope(new Request('http://localhost/api/webhooks'))).resolves.toMatchObject({
      tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: ['org-other'],
    })
  })

  it('retains the selected organization and its narrower filter', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: 'tenant-1', selectedId: 'org-other', filterIds: ['org-other'], allowedIds: ['org-home', 'org-other'],
    })

    await expect(resolveWebhookRequestScope(new Request('http://localhost/api/webhooks'))).resolves.toMatchObject({
      tenantId: 'tenant-1', organizationId: 'org-other', allowedOrganizationIds: ['org-other'],
    })
  })
})

describe('findScopedWebhook and findScopedDelivery (WHK-11, WHK-16)', () => {
  const validId = '123e4567-e89b-12d3-a456-426614174099'
  const em = { findOne: jest.fn() } as unknown as EntityManager

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns null without querying DB when id is not a valid UUID (WHK-16)', async () => {
    await expect(
      findScopedWebhook(em, { tenantId: 't1', organizationId: 'o1', allowedOrganizationIds: ['o1'] }, 'not-a-uuid'),
    ).resolves.toBeNull()
    await expect(
      findScopedDelivery(em, { tenantId: 't1', organizationId: 'o1', allowedOrganizationIds: ['o1'] }, 'invalid-id'),
    ).resolves.toBeNull()

    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect((em as unknown as { findOne: jest.Mock }).findOne).not.toHaveBeenCalled()
  })

  it('fails closed returning null when allowedOrganizationIds is an empty array (WHK-11)', async () => {
    await expect(
      findScopedWebhook(em, { tenantId: 't1', organizationId: 'o1', allowedOrganizationIds: [] }, validId),
    ).resolves.toBeNull()
    await expect(
      findScopedDelivery(em, { tenantId: 't1', organizationId: 'o1', allowedOrganizationIds: [] }, validId),
    ).resolves.toBeNull()

    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('pushes organization predicate into SQL and uses findOneWithDecryption with null org fallback (WHK-11)', async () => {
    findOneWithDecryptionMock
      .mockResolvedValueOnce({ id: validId, organizationId: 'o2' })
      .mockResolvedValueOnce({ id: validId, organizationId: 'o2' })

    await expect(
      findScopedWebhook(em, { tenantId: 't1', organizationId: null, allowedOrganizationIds: ['o2'] }, validId),
    ).resolves.toEqual({ id: validId, organizationId: 'o2' })
    await expect(
      findScopedDelivery(em, { tenantId: 't1', organizationId: null, allowedOrganizationIds: ['o2'] }, validId),
    ).resolves.toEqual({ id: validId, organizationId: 'o2' })

    expect(findOneWithDecryptionMock).toHaveBeenNthCalledWith(
      1,
      em,
      expect.anything(),
      { id: validId, tenantId: 't1', deletedAt: null, organizationId: { $in: ['o2'] } },
      {},
      { tenantId: 't1', organizationId: null },
    )
    expect(findOneWithDecryptionMock).toHaveBeenNthCalledWith(
      2,
      em,
      expect.anything(),
      { id: validId, tenantId: 't1', organizationId: { $in: ['o2'] } },
      {},
      { tenantId: 't1', organizationId: null },
    )
    expect((em as unknown as { findOne: jest.Mock }).findOne).not.toHaveBeenCalled()
  })
})
