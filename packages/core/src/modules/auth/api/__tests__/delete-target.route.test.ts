import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import { DELETE as deleteRole, openApi as roleOpenApi } from '@open-mercato/core/modules/auth/api/roles/route'
import { DELETE as deleteUser, openApi as userOpenApi } from '@open-mercato/core/modules/auth/api/users/route'
import { resolveAuthDeleteInput } from '@open-mercato/core/modules/auth/lib/deleteTarget'
import { requireId } from '@open-mercato/shared/lib/commands/helpers'
import { createOptimisticLockGuardService } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { EntityManager } from '@mikro-orm/postgresql'

const targetId = '323e4567-e89b-42d3-a456-426614174001'
const tenantId = '323e4567-e89b-42d3-a456-426614174002'
const organizationId = '323e4567-e89b-42d3-a456-426614174003'
const updatedAt = '2026-01-02T00:00:00.000Z'
const homeOrganizationId = '323e4567-e89b-42d3-a456-426614174004'
const mockAuth = { sub: 'staff-actor', tenantId, orgId: homeOrganizationId }
const mockEm = {} as EntityManager
const mockReadVersion = jest.fn(async () => updatedAt)
const mockExecute = jest.fn(async (_commandId: string, { input }: { input: unknown }) => ({
  result: { id: requireId(input) },
}))
const mockAssertRole = jest.fn()
const mockAssertUser = jest.fn()
const mockAssertUserScope = jest.fn()
const mockEnforceRoleTenantAccess = jest.fn(async (_mode: string, input: unknown) => input)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId],
  }),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanModifySuperAdminRoleTarget: (...args: unknown[]) => mockAssertRole(...args),
  assertActorCanModifySuperAdminUserTarget: (...args: unknown[]) => mockAssertUser(...args),
  assertActorCanAccessUserTarget: (...args: unknown[]) => mockAssertUserScope(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/roleTenantGuard', () => ({
  enforceRoleTenantAccess: (mode: string, input: unknown) => mockEnforceRoleTenantAccess(mode, input),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return mockEm
      if (name === 'commandBus') return { execute: mockExecute }
      if (name === 'crudMutationGuardService') {
        return createOptimisticLockGuardService({
          envValue: 'all',
          getEm: () => mockEm,
          readers: { 'auth.user': mockReadVersion, 'auth.role': mockReadVersion },
        })
      }
      return null
    },
  }),
}))

beforeEach(() => jest.clearAllMocks())

test('requires a single canonical delete identity', () => {
  const identifier = { id: targetId }
  const otherIdentifier = { id: tenantId }
  expect(resolveAuthDeleteInput({ body: identifier, query: { id: targetId.toUpperCase() } }, 'id')).toMatchObject(identifier)
  expect(() => resolveAuthDeleteInput({ body: identifier, query: otherIdentifier }, 'id')).toThrow('id')
  expect(() => resolveAuthDeleteInput({ query: { id: [targetId, tenantId] } }, 'id')).toThrow('id')
  expect(() => resolveAuthDeleteInput({}, 'id')).toThrow('id')
  const messages = { invalid: 'invalid target', conflicting: 'conflicting targets' }
  expect(() => resolveAuthDeleteInput({ query: { id: 'invalid' } }, 'missing', messages)).toThrow(messages.invalid)
  expect(() => resolveAuthDeleteInput({ body: identifier, query: otherIdentifier }, 'missing', messages)).toThrow(messages.conflicting)
  expect(() => resolveAuthDeleteInput({}, 'missing', messages)).toThrow('missing')
})

describe.each([
  { route: 'users', resourceKind: 'auth.user', handler: deleteUser },
  { route: 'roles', resourceKind: 'auth.role', handler: deleteRole },
])('auth/$route DELETE', ({ route, resourceKind, handler }) => {
  function makeRequest(queryId?: string, bodyId?: string, version = updatedAt) {
    const url = new URL(`https://auth.test/api/auth/${route}`)
    if (queryId) url.searchParams.set('id', queryId)
    return new Request(url, {
      method: 'DELETE',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version },
      body: bodyId ? JSON.stringify({ id: bodyId }) : undefined,
    })
  }

  test.each([
    ['query', targetId, undefined],
    ['body', undefined, targetId],
    ['query and body', targetId, targetId],
  ])('uses the %s target for authorization, locking and command execution', async (_source, queryId, bodyId) => {
    const response = await handler(makeRequest(queryId, bodyId))

    expect(response.status).toBe(200)
    if (route === 'users') {
      expect(mockAssertUser).toHaveBeenCalledWith(expect.objectContaining({ targetUserId: targetId, tenantId, organizationId }))
      expect(mockAssertUserScope).toHaveBeenCalledWith(expect.objectContaining({
        targetUserId: targetId, organizationScope: expect.objectContaining({ allowedIds: [organizationId] }),
      }))
    } else {
      expect(mockAssertRole).toHaveBeenCalledWith(expect.objectContaining({ targetRoleId: targetId, tenantId, organizationId }))
      expect(mockEnforceRoleTenantAccess).toHaveBeenCalledWith('delete', expect.objectContaining({ id: targetId }))
    }
    expect(mockReadVersion).toHaveBeenCalledWith(mockEm, { resourceKind, resourceId: targetId, tenantId, organizationId })
    expect(mockExecute).toHaveBeenCalledWith(`auth.${route}.delete`, expect.objectContaining({
      input: expect.objectContaining({ id: targetId }),
      metadata: expect.objectContaining({ resourceId: targetId }),
    }))
    await expect(mockExecute.mock.results[0].value).resolves.toEqual({ result: { id: targetId } })
  })

  test('stops before the command when the target version is stale', async () => {
    const response = await handler(makeRequest(undefined, targetId, '2026-01-01T00:00:00.000Z'))

    expect(response.status).toBe(409)
    expect(mockReadVersion).toHaveBeenCalledWith(mockEm, expect.objectContaining({ resourceId: targetId }))
    expect(mockExecute).not.toHaveBeenCalled()
  })
})

test.each([
  { path: '/auth/users', handler: deleteUser, docs: userOpenApi },
  { path: '/auth/roles', handler: deleteRole, docs: roleOpenApi },
])('keeps query-only DELETE clients valid in the generated $path contract', ({ path, handler, docs }) => {
  const document = buildOpenApiDocument([{ id: 'auth', apis: [{ path, handlers: { DELETE: handler }, docs }] }])
  const operation = document.paths[path]?.delete

  expect(operation).toBeDefined()
  expect(operation?.requestBody).toBeUndefined()
  expect(operation?.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'id', in: 'query', required: true })]))
  expect(operation?.description).toContain('JSON body ID')
})
