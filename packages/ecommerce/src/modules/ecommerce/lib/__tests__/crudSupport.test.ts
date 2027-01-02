const resolveTranslationsMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (...args: unknown[]) => resolveTranslationsMock(...args),
}))

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  ecommerceInternalErrorBody,
  resolveScopeOrganizationId,
  resolveWriteScope,
  translateEcommerceError,
} from '../crudSupport'

describe('ecommerce error translation', () => {
  beforeEach(() => resolveTranslationsMock.mockReset())

  it('translates the message through the ecommerce.errors catalogue', async () => {
    resolveTranslationsMock.mockResolvedValue({ translate: (key: string) => `translated:${key}` })
    await expect(translateEcommerceError('ecommerce.errors.unauthorized', 'Sign in to continue.')).resolves.toBe(
      'translated:ecommerce.errors.unauthorized',
    )
    await expect(ecommerceInternalErrorBody()).resolves.toEqual({ error: 'translated:ecommerce.errors.internal' })
  })

  it('falls back to the default message when translations cannot be loaded', async () => {
    resolveTranslationsMock.mockRejectedValue(new Error('[internal] dictionary unavailable'))
    await expect(ecommerceInternalErrorBody()).resolves.toEqual({ error: 'Something went wrong. Try again.' })
  })
})

describe('resolveScopeOrganizationId (#13898)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const homeOrgId = '22222222-2222-4222-8222-222222222222'
  const allowedOrgId = '33333333-3333-4333-8333-333333333333'

  it('never falls back to home org A when organizationScope is limited to org B and nothing is selected', () => {
    const ctx = {
      auth: { sub: 'user-1', tenantId, orgId: homeOrgId },
      organizationScope: { tenantId, selectedId: null, filterIds: [allowedOrgId], allowedIds: [allowedOrgId] },
      selectedOrganizationId: null,
    } as unknown as CrudCtx

    expect(resolveScopeOrganizationId(ctx)).toBeNull()
    expect(() => resolveWriteScope(ctx)).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('returns org B when selected and fails closed on unrestricted unselected or absent scope', () => {
    const selectedCtx = {
      auth: { sub: 'user-1', tenantId, orgId: homeOrgId },
      organizationScope: { tenantId, selectedId: allowedOrgId, filterIds: [allowedOrgId], allowedIds: [allowedOrgId] },
      selectedOrganizationId: allowedOrgId,
    } as unknown as CrudCtx
    expect(resolveScopeOrganizationId(selectedCtx)).toBe(allowedOrgId)
    expect(resolveWriteScope(selectedCtx)).toEqual({ tenantId, organizationId: allowedOrgId })

    const unrestrictedCtx = {
      auth: { sub: 'user-1', tenantId, orgId: homeOrgId },
      organizationScope: { tenantId, selectedId: null, filterIds: null, allowedIds: null },
      selectedOrganizationId: null,
    } as unknown as CrudCtx
    expect(resolveScopeOrganizationId(unrestrictedCtx)).toBeNull()
    expect(() => resolveWriteScope(unrestrictedCtx)).toThrow(expect.objectContaining({ status: 400 }))

    const absentScopeCtx = {
      auth: { sub: 'user-1', tenantId, orgId: homeOrgId },
      organizationScope: null,
      selectedOrganizationId: null,
    } as unknown as CrudCtx
    expect(() => resolveScopeOrganizationId(absentScopeCtx)).toThrow(expect.objectContaining({ status: 400 }))
    expect(() => resolveWriteScope(absentScopeCtx)).toThrow(expect.objectContaining({ status: 400 }))
  })

  it('denies an explicitly empty organizationScope', () => {
    const emptyCtx = {
      auth: { sub: 'user-1', tenantId, orgId: homeOrgId },
      organizationScope: { tenantId, selectedId: null, filterIds: [], allowedIds: [] },
      selectedOrganizationId: null,
    } as unknown as CrudCtx

    try {
      resolveScopeOrganizationId(emptyCtx)
      throw new Error('Expected 403')
    } catch (err) {
      expect(isCrudHttpError(err)).toBe(true)
      expect((err as { status: number }).status).toBe(403)
    }
  })
})
