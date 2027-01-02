/** @jest-environment node */

type CapturedHooks = {
  beforeDelete?: (id: string, ctx: Record<string, unknown>) => Promise<void>
}

const captured: { hooks: CapturedHooks | null } = { hooks: null }
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((options: { hooks?: CapturedHooks }) => {
    captured.hooks = options.hooks ?? null
    return { metadata: {}, GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' })),
}))

import '../route'

const VALID_ID = '123e4567-e89b-12d3-a456-426614174077'

describe('DELETE /api/webhooks beforeDelete hardening (WHK-11, WHK-16)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns uniform 404 (not 403 oracle) and scopes WebhookEntity lookup via findOneWithDecryption', async () => {
    const em = { findOne: jest.fn() }
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const thrown = await captured.hooks?.beforeDelete?.(VALID_ID, {
      auth: { sub: 'u1', tenantId: 't1', orgId: 'org-a' },
      organizationIds: ['org-a'],
      selectedOrganizationId: 'org-a',
      organizationScope: {
        tenantId: 't1',
        selectedId: 'org-a',
        filterIds: ['org-a'],
        allowedIds: ['org-a'],
      },
      container: { resolve: () => em },
    }).catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(Response)
    expect((thrown as Response).status).toBe(404)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { id: VALID_ID, deletedAt: null, tenantId: 't1', organizationId: { $in: ['org-a'] } },
      {},
      { tenantId: 't1', organizationId: 'org-a' },
    )
  })

  it('returns 404 without querying DB on non-UUID id or empty organizationIds', async () => {
    const em = { findOne: jest.fn() }

    const badUuid = await captured.hooks?.beforeDelete?.('not-a-uuid', {
      auth: { sub: 'u1', tenantId: 't1', orgId: 'org-a' },
      organizationIds: ['org-a'],
      container: { resolve: () => em },
    }).catch((err: unknown) => err)
    expect((badUuid as Response).status).toBe(404)

    const emptyScope = await captured.hooks?.beforeDelete?.(VALID_ID, {
      auth: { sub: 'u1', tenantId: 't1', orgId: 'org-a' },
      organizationIds: [],
      container: { resolve: () => em },
    }).catch((err: unknown) => err)
    expect((emptyScope as Response).status).toBe(404)

    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
