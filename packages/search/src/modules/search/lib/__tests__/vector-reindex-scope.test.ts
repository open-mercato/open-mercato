import { resolveVectorReindexScope } from '../vector-reindex-scope'
import { resolveReindexOrganizationScope } from '../reindex-scope'
import type { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

jest.mock('../reindex-scope', () => ({ resolveReindexOrganizationScope: jest.fn() }))
const resolveScope = jest.mocked(resolveReindexOrganizationScope)
const translate = ((_key: string, fallback?: string) => fallback ?? _key) as Awaited<ReturnType<typeof resolveTranslations>>['t']

describe('vector organization selection', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each([
    { isSuperAdmin: true, orgId: 'home', organizationId: 'selected', organizationIds: null },
    { isSuperAdmin: false, orgId: null, organizationId: 'only-allowed', organizationIds: ['only-allowed'] },
  ])('uses the authorized selected scope for $organizationId instead of a different JWT fallback', async (selection) => {
    const scope = { ok: true as const, organizationId: selection.organizationId, organizationIds: selection.organizationIds, canRecreateTenantIndex: false }
    resolveScope.mockResolvedValueOnce(scope)
    const args = [null, null, new Request('http://localhost'), { sub: 'user', tenantId: 'tenant', ...selection }, 'tenant', ['search.embeddings.manage']] as unknown as Parameters<typeof resolveReindexOrganizationScope>
    expect(await resolveVectorReindexScope(args, translate)).toBe(scope)
    expect(resolveScope).toHaveBeenCalledTimes(1)
    expect(resolveScope).toHaveBeenCalledWith(...args)
  })

  it('preserves the typed invalid-selection response', async () => {
    resolveScope.mockResolvedValueOnce({ ok: false, status: 403, selectionRejected: true })
    const args = [null, null, new Request('http://localhost'), { sub: 'user', tenantId: 'tenant' }, 'tenant', ['search.embeddings.manage']] as unknown as Parameters<typeof resolveReindexOrganizationScope>
    const response = await resolveVectorReindexScope(args, translate)
    expect(response).toBeInstanceOf(Response)
    if (!(response instanceof Response)) throw new Error('[internal] Expected an authorization response')
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('keeps feature-scope denials forbidden', async () => {
    resolveScope.mockResolvedValueOnce({ ok: false, status: 403 })
    const args = [null, null, new Request('http://localhost'), { sub: 'user', tenantId: 'tenant' }, 'tenant', ['search.embeddings.manage']] as unknown as Parameters<typeof resolveReindexOrganizationScope>
    const response = await resolveVectorReindexScope(args, translate)
    expect(response).toBeInstanceOf(Response)
    if (!(response instanceof Response)) throw new Error('[internal] Expected an authorization response')
    expect(response.status).toBe(403)
  })
})
