/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithDatabaseRequest } from '@open-mercato/shared/lib/db/request'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { runInOwnedRequestScope, runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { ResourcesResource } from '../../data/entities'
import { requireResource, requireResourceInScope, runWithResourceLookupScope } from '../shared'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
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
const container = { resolve: jest.fn() } as unknown as CommandRuntimeContext['container']
const jobContext: CommandRuntimeContext = {
  container, auth: null, systemActor: true, tenantId: scope.tenantId, organizationScope,
  selectedOrganizationId: scope.organizationId, organizationIds: [scope.organizationId],
}
const legacy: (em: EntityManager, id: string, message?: string) => Promise<ResourcesResource> = requireResource

function inRequest(run: () => Promise<void>) {
  return runInOwnedRequestScope(() => runWithRequestScopeContainer(container, () => runWithDatabaseRequest(request, run)))
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'actor', tenantId: 'tenant', orgId: 'home' })
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(organizationScope)
  jest.mocked(findOneWithDecryption).mockResolvedValue(resource)
})

it('supports both legacy call forms with the authenticated selection and custom 404', async () => {
  await inRequest(async () => {
    await expect(legacy(em, resource.id)).resolves.toBe(resource)
    expect(getAuthFromRequest).toHaveBeenCalledWith(request)
    expect(resolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ container, request }))
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, ResourcesResource, { id: resource.id, ...scope, deletedAt: null }, undefined, scope,
    )
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
    await expect(legacy(em, 'missing', 'Missing asset')).rejects.toMatchObject({ status: 404, body: { error: 'Missing asset' } })
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
    expect(resolveOrganizationScopeForRequest).toHaveBeenCalledTimes(1)
    await expect(runWithResourceLookupScope(jobContext, () => legacy(em, resource.id))).rejects.toMatchObject({ status: 403 })
  })
})

it('allows a trusted worker to run an unchanged two-argument consumer and a CLI to keep its custom 404', async () => {
  const worker = (db: EntityManager) => legacy(db, resource.id)
  const cli = (db: EntityManager) => legacy(db, 'missing', 'Missing asset')
  await expect(runWithResourceLookupScope(jobContext, () => worker(em))).resolves.toBe(resource)
  expect(findOneWithDecryption).toHaveBeenCalledWith(
    em, ResourcesResource, { id: resource.id, ...scope, deletedAt: null }, undefined, scope,
  )
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
  await expect(runWithResourceLookupScope(jobContext, () => cli(em))).rejects.toMatchObject({
    status: 404, body: { error: 'Missing asset' },
  })
  expect(getAuthFromRequest).not.toHaveBeenCalled()
  expect(createRequestContainer).not.toHaveBeenCalled()
  await expect(worker(em)).rejects.toMatchObject({ status: 403 })
})

it('isolates overlapping jobs and rejects late callbacks after the job returns', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let detached!: Promise<ResourcesResource>
  await runWithResourceLookupScope(jobContext, () => { detached = gate.then(() => legacy(em, resource.id)) })
  release()
  await expect(detached).rejects.toMatchObject({ status: 403 })
  const other = { tenantId: 'second', organizationId: 'other' }
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(resource).mockResolvedValueOnce({ ...resource, ...other })
  const results = await Promise.all([scope, other].map(({ tenantId, organizationId }) => runWithResourceLookupScope({
    ...jobContext, tenantId, organizationScope: null, organizationIds: [organizationId], selectedOrganizationId: organizationId,
  }, async () => {
    await Promise.resolve()
    return legacy(em, resource.id)
  })))
  expect(results.map((row) => row.tenantId)).toEqual(['tenant', 'second'])
})

it('never makes an id-only lookup for an untrusted job, missing container or denied selection', async () => {
  await expect(requireResource(em, resource.id)).rejects.toMatchObject({ status: 403 })
  await expect(runWithDatabaseRequest(request, () => legacy(em, resource.id))).rejects.toMatchObject({ status: 403 })
  await expect(runWithResourceLookupScope({ ...jobContext, tenantId: 'other' }, () => legacy(em, resource.id)))
    .rejects.toMatchObject({ status: 404 })
  for (const change of [{ systemActor: false }, { organizationIds: [] }, { selectedOrganizationId: 'other' }]) {
    await expect(runWithResourceLookupScope({ ...jobContext, ...change }, () => legacy(em, resource.id))).rejects.toMatchObject({ status: 403 })
  }
  for (const change of [{ selectionRejected: true }, { allowedIds: ['other'] }, { tenantId: 'other' }]) {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({ ...organizationScope, ...change })
    await inRequest(async () => {
      await expect(requireResource(em, resource.id)).rejects.toMatchObject({ status: 403 })
    })
  }
  expect(findOneWithDecryption).not.toHaveBeenCalled()
})

it('keeps explicit command lookups independent of ambient requests and checks the returned scope', async () => {
  await expect(requireResourceInScope(em, resource.id, scope)).resolves.toBe(resource)
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ ...resource, organizationId: 'other' })
  await expect(requireResourceInScope(em, resource.id, scope)).rejects.toMatchObject({ status: 403 })
  expect(getAuthFromRequest).not.toHaveBeenCalled()
})
