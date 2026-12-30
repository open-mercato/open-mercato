jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

const mockTranslate = jest.fn((key: string, fallback?: string) => fallback ?? key)
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: mockTranslate, translate: mockTranslate }),
}))

const mockAuth = {
  sub: 'user-org-b',
  tenantId: '123e4567-e89b-12d3-a456-426614174000',
  orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  email: 'attacker@org-b.example',
  roles: ['user'],
  isSuperAdmin: false,
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => mockAuth),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: mockAuth.orgId,
    filterIds: [mockAuth.orgId],
    allowedIds: [mockAuth.orgId],
    tenantId: mockAuth.tenantId,
  })),
}))

const mockCommandExecute = jest.fn(async () => ({ result: { id: 'created-1' }, logEntry: null }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'commandBus') return { execute: mockCommandExecute }
      if (name === 'em') return { fork: () => ({}), persist: jest.fn(), flush: jest.fn() }
      if (name === 'eventBus') return { emitEvent: jest.fn() }
      if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
      if (name === 'dataEngine') return { createOrmEntity: jest.fn(), updateOrmEntity: jest.fn() }
      if (name === 'queryEngine') return { query: jest.fn() }
      return null
    },
    dispose: jest.fn(),
  })),
}))

import { z } from 'zod'
import { makeCrudRoute } from '../factory'
import { encryptWithAesGcm } from '../../encryption/aes'
import { ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE } from '../../encryption/payloadGuard'

describe('makeCrudRoute encrypted-envelope replay guard (#14953)', () => {
  const key = Buffer.alloc(32, 61).toString('base64')
  const v1Ciphertext = encryptWithAesGcm('Org A secret description', key).raw
  const v2Ciphertext = encryptWithAesGcm('Org A secret description', key, {
    version: 'v2',
    aad: {
      tenantId: mockAuth.tenantId,
      entityId: 'customers:customer_entity',
      field: 'description',
      recordId: 'rec-org-a',
    },
  }).raw

  const route = makeCrudRoute({
    metadata: {
      POST: { requireAuth: true },
      PUT: { requireAuth: true },
    },
    orm: {
      entity: class CompanyStub {},
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
    },
    actions: {
      create: {
        commandId: 'customers.companies.create',
        schema: z.object({ displayName: z.string(), description: z.string().optional() }),
        response: () => ({ id: 'created-1' }),
      },
      update: {
        commandId: 'customers.companies.update',
        schema: z.object({ id: z.string(), description: z.string().optional() }),
        response: () => ({ ok: true }),
      },
    },
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ['legacy v1', v1Ciphertext],
    ['AAD-bound v2', v2Ciphertext],
  ])('rejects POST containing a copied %s ciphertext with 400 before executing the command', async (_label, ciphertext) => {
    const req = new Request('http://localhost/api/customers/companies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Org B Co', description: ciphertext }),
    })

    const res = await route.POST(req)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      code: ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE,
    })
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it.each([
    ['legacy v1', v1Ciphertext],
    ['AAD-bound v2', v2Ciphertext],
  ])('rejects PUT containing a copied %s ciphertext with 400 before executing the command', async (_label, ciphertext) => {
    const req = new Request('http://localhost/api/customers/companies', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'rec-org-b', description: ciphertext }),
    })

    const res = await route.PUT(req)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      code: ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE,
    })
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('allows normal plaintext POST requests to reach the command bus', async () => {
    const req = new Request('http://localhost/api/customers/companies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Legit Co', description: 'Normal company bio' }),
    })

    const res = await route.POST(req)
    expect(res.status).toBe(201)
    expect(mockCommandExecute).toHaveBeenCalledTimes(1)
  })
})
