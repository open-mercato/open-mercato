/** @jest-environment node */

type BeforeList = (
  query: { page: string; pageSize: string; search?: string },
  ctx: {
    auth: { tenantId: string; orgId: string; sub?: string }
    container: { resolve: jest.Mock }
    organizationIds?: string[]
    organizationScope?: {
      tenantId: string | null
      selectedId: string | null
      filterIds: string[] | null
      allowedIds: string[] | null
    } | null
  },
) => Promise<void>

const captured: { beforeList?: BeforeList } = {}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((options: { hooks: { beforeList: BeforeList } }) => {
    captured.beforeList = options.hooks.beforeList
    return { metadata: {}, GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import '../route'

function makeQueryBuilder(items: unknown[] = []) {
  return {
    where: jest.fn(),
    andWhere: jest.fn(),
    select: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn().mockReturnThis(),
    offset: jest.fn(),
    getResultAndCount: jest.fn(async () => [items, items.length]),
  }
}

describe('webhook list ordering', () => {
  it('breaks creation timestamp ties by id when paginating', async () => {
    const qb = makeQueryBuilder()
    const beforeList = captured.beforeList
    if (!beforeList) throw new Error('Expected the webhook list hook to be registered')

    await expect(beforeList({ page: '2', pageSize: '10' }, {
      auth: { tenantId: 'tenant-1', orgId: 'org-1' },
      organizationIds: ['org-1'],
      organizationScope: {
        tenantId: 'tenant-1',
        selectedId: 'org-1',
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
      },
      container: { resolve: jest.fn(() => ({ createQueryBuilder: jest.fn(() => qb) })) },
    })).rejects.toMatchObject({ status: 200 })

    expect(qb.orderBy).toHaveBeenCalledWith({ createdAt: 'desc', id: 'desc' })
    expect(qb.limit).toHaveBeenCalledWith(10)
    expect(qb.offset).toHaveBeenCalledWith(10)
    const selected = qb.select.mock.calls[0][0]
    expect(selected).not.toContain('customHeaders')
    expect(selected).not.toContain('secret')
    expect(selected).not.toContain('previousSecret')
  })

  it('limits URL search and disclosure to organizations with secret access', async () => {
    const timestamp = new Date('2026-06-01T10:00:00.000Z')
    const url = 'https://receiver.example/hook'
    const items = ['org-1', 'org-2'].map((organizationId) => ({
      id: organizationId,
      organizationId,
      tenantId: 'tenant-1',
      url,
      createdAt: timestamp,
      updatedAt: timestamp,
    }))
    const qb = makeQueryBuilder(items)
    const userHasAllFeatures = jest.fn(async (_user, _features, scope: { organizationId: string }) =>
      scope.organizationId === 'org-2',
    )
    const beforeList = captured.beforeList
    if (!beforeList) throw new Error('[internal] Expected the webhook list hook to be registered')

    const response = await beforeList({ page: '1', pageSize: '10', search: 'receiver' }, {
      auth: { tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' },
      organizationIds: ['org-1', 'org-2'],
      organizationScope: {
        tenantId: 'tenant-1',
        selectedId: null,
        filterIds: ['org-1', 'org-2'],
        allowedIds: ['org-1', 'org-2'],
      },
      container: {
        resolve: jest.fn((key) => key === 'em' ? { createQueryBuilder: () => qb } : { userHasAllFeatures }),
      },
    }).catch((error: unknown) => error)

    expect(response).toBeInstanceOf(Response)
    await expect((response as Response).json()).resolves.toMatchObject({
      items: [{ id: 'org-1', url: 'about:blank' }, { id: 'org-2', url }],
    })
    expect(qb.andWhere).toHaveBeenCalledWith({
      $or: [
        { name: { $ilike: '%receiver%' } },
        { organizationId: { $in: ['org-2'] }, url: { $ilike: '%receiver%' } },
      ],
    })
    expect(userHasAllFeatures.mock.calls).toEqual([
      ['user-1', ['webhooks.secrets'], { tenantId: 'tenant-1', organizationId: 'org-1' }],
      ['user-1', ['webhooks.secrets'], { tenantId: 'tenant-1', organizationId: 'org-2' }],
    ])
  })
})
