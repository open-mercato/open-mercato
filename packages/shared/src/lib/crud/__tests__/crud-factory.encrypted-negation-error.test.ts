/** @jest-environment node */
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import {
  ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE,
  EncryptedNegationUnsupportedError,
} from '@open-mercato/shared/lib/query/not-ilike'

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT = '123e4567-e89b-12d3-a456-426614174000'

const queryEngine = {
  query: jest.fn(),
}

const em = {
  getRepository: () => ({ find: jest.fn(async () => []) }),
  getMetadata: () => ({
    find: (name: string) => (name === 'Todo'
      ? {
          tableName: 'todos',
          properties: {
            id: { name: 'id', fieldNames: ['id'] },
            title: { name: 'title', fieldNames: ['title'] },
            organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
            tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
            deletedAt: { name: 'deletedAt', fieldNames: ['deleted_at'] },
          },
        }
      : undefined),
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => ({
      em,
      queryEngine,
      accessLogService: { log: async () => {} },
      rbacService: { getGrantedFeatures: async () => ['example.todos.view'] },
    } as Record<string, unknown>)[name],
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const auth = {
    sub: 'user-a',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    roles: ['admin'],
  }
  return {
    getAuthFromCookies: async () => auth,
    getAuthFromRequest: async () => auth,
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

describe('makeCrudRoute handleError for EncryptedNegationUnsupportedError', () => {
  class Todo {}

  const route = makeCrudRoute({
    metadata: {
      GET: { requireAuth: true, requireFeatures: ['example.todos.view'] },
    },
    orm: {
      entity: Todo as any,
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: 'deletedAt',
    },
    list: {
      schema: z.object({ page: z.coerce.number().default(1), pageSize: z.coerce.number().default(20) }),
      entityId: 'example:todo',
      fields: ['id', 'title'],
    },
  })

  beforeEach(() => {
    queryEngine.query.mockReset()
  })

  it.each(['search_disabled', 'unindexable_term'] as const)(
    'maps EncryptedNegationUnsupportedError (%s) to HTTP 400 with non-internal message',
    async (reason) => {
      const error = new EncryptedNegationUnsupportedError(reason)
      expect(error).toBeInstanceOf(TypeError)
      queryEngine.query.mockRejectedValueOnce(error)

      const response = await route.GET(new Request('http://localhost/api/example/todos'))
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body).toEqual({
        error: 'Negated text filtering on encrypted fields requires an indexable search term and enabled search tokens',
        code: ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE,
      })
      expect(body.error).not.toContain('[internal]')
    },
  )
})
