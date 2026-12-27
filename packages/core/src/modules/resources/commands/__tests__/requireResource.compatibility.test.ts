/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithDatabaseRequest } from '@open-mercato/shared/lib/db/request'
import { resolveRequestContext } from '@open-mercato/shared/lib/api/context'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { ResourcesResource } from '../../data/entities'
import { requireResource, requireResourceInScope } from '../shared'

jest.mock('@open-mercato/shared/lib/api/context', () => ({ resolveRequestContext: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveOrganizationScopeForRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const em = {} as EntityManager
const request = new Request('https://example.test/api/resources')
const scope = { tenantId: 'tenant', organizationId: 'selected' }
const organizationScope = { tenantId: 'tenant', selectedId: 'selected', filterIds: ['selected'], allowedIds: ['selected'] }
const resource = { id: 'resource', ...scope, deletedAt: null }

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(resolveRequestContext).mockResolvedValue({
    ctx: { container: {}, auth: { sub: 'actor', tenantId: 'tenant', orgId: 'home' } },
  } as Awaited<ReturnType<typeof resolveRequestContext>>)
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(organizationScope)
  jest.mocked(findOneWithDecryption).mockResolvedValue(resource)
})

it('supports both legacy call forms with the authenticated selection and custom 404', async () => {
  const legacy: (em: EntityManager, id: string, message?: string) => Promise<ResourcesResource> = requireResource
  await runWithDatabaseRequest(request, async () => {
    await expect(legacy(em, resource.id)).resolves.toBe(resource)
    expect(resolveRequestContext).toHaveBeenCalledWith(request)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, ResourcesResource, { id: resource.id, ...scope, deletedAt: null }, undefined, scope,
    )
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
    await expect(legacy(em, 'missing', 'Missing asset')).rejects.toMatchObject({ status: 404, body: { error: 'Missing asset' } })
  })
})

it('never makes an id-only lookup in a worker or when the selection is denied', async () => {
  await expect(requireResource(em, resource.id)).rejects.toMatchObject({ status: 403 })
  for (const change of [{ selectionRejected: true }, { allowedIds: ['other'] }, { tenantId: 'other' }]) {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({ ...organizationScope, ...change })
    await expect(runWithDatabaseRequest(request, () => requireResource(em, resource.id))).rejects.toMatchObject({ status: 403 })
  }
  expect(findOneWithDecryption).not.toHaveBeenCalled()
})

it('keeps explicit command lookups independent of ambient requests and checks the returned scope', async () => {
  await expect(requireResourceInScope(em, resource.id, scope)).resolves.toBe(resource)
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ ...resource, organizationId: 'other' })
  await expect(requireResourceInScope(em, resource.id, scope)).rejects.toMatchObject({ status: 403 })
  expect(resolveRequestContext).not.toHaveBeenCalled()
})
