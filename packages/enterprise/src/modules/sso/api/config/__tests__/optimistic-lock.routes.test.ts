import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_CONFLICT_ERROR, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockService = {
  update: jest.fn(),
  delete: jest.fn(),
  activate: jest.fn(),
  addDomain: jest.fn(),
  removeDomain: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'ssoConfigService') return mockService
    throw new Error(`Unexpected resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('../../admin-context', () => ({
  resolveSsoAdminContext: jest.fn(async () => ({
    auth: { sub: 'user-1' },
    scope: { actorUserId: 'user-1', isSuperAdmin: false, organizationId: 'org-1', tenantId: 'tenant-1' },
  })),
  isSsoAdminAuthError: () => false,
}))

import { PUT as putConfig, DELETE as deleteConfig } from '../[id]/route'
import { POST as postActivate } from '../[id]/activate/route'
import { POST as postDomain, DELETE as deleteDomain } from '../[id]/domains/route'

const CONFLICT_BODY = {
  error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
  code: OPTIMISTIC_LOCK_CONFLICT_CODE,
  expectedUpdatedAt: '2026-11-01T00:00:00.000Z',
  currentUpdatedAt: '2026-11-01T00:00:00.001Z',
}

describe('SSO config admin API routes optimistic-lock forwarding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  const ctx = { params: Promise.resolve({ id: 'config-1' }) }

  it('forwards { container, request } and returns 409 conflict body on PUT /api/sso/config/[id]', async () => {
    mockService.update.mockRejectedValueOnce(new CrudHttpError(409, CONFLICT_BODY))
    const req = new Request('http://localhost/api/sso/config/config-1', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: CONFLICT_BODY.expectedUpdatedAt,
      },
      body: JSON.stringify({ name: 'Updated' }),
    })

    const res = await putConfig(req, ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(CONFLICT_BODY)
    expect(mockService.update).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
      'config-1',
      expect.objectContaining({ name: 'Updated' }),
      { container: mockContainer, request: req },
    )
  })

  it('forwards { container, request } and returns 409 conflict body on DELETE /api/sso/config/[id]', async () => {
    mockService.delete.mockRejectedValueOnce(new CrudHttpError(409, CONFLICT_BODY))
    const req = new Request('http://localhost/api/sso/config/config-1', {
      method: 'DELETE',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: CONFLICT_BODY.expectedUpdatedAt },
    })

    const res = await deleteConfig(req, ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(CONFLICT_BODY)
    expect(mockService.delete).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
      'config-1',
      { container: mockContainer, request: req },
    )
  })

  it('forwards { container, request } and returns 409 conflict body on POST /api/sso/config/[id]/activate', async () => {
    mockService.activate.mockRejectedValueOnce(new CrudHttpError(409, CONFLICT_BODY))
    const req = new Request('http://localhost/api/sso/config/config-1/activate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: CONFLICT_BODY.expectedUpdatedAt,
      },
      body: JSON.stringify({ active: true }),
    })

    const res = await postActivate(req, ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(CONFLICT_BODY)
    expect(mockService.activate).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
      'config-1',
      true,
      { container: mockContainer, request: req },
    )
  })

  it('forwards { container, request } and returns 409 conflict body on POST /api/sso/config/[id]/domains', async () => {
    mockService.addDomain.mockRejectedValueOnce(new CrudHttpError(409, CONFLICT_BODY))
    const req = new Request('http://localhost/api/sso/config/config-1/domains', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: CONFLICT_BODY.expectedUpdatedAt,
      },
      body: JSON.stringify({ domain: 'other.example.com' }),
    })

    const res = await postDomain(req, ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(CONFLICT_BODY)
    expect(mockService.addDomain).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
      'config-1',
      'other.example.com',
      { container: mockContainer, request: req },
    )
  })

  it('forwards { container, request } and returns 409 conflict body on DELETE /api/sso/config/[id]/domains', async () => {
    mockService.removeDomain.mockRejectedValueOnce(new CrudHttpError(409, CONFLICT_BODY))
    const req = new Request('http://localhost/api/sso/config/config-1/domains?domain=example.com', {
      method: 'DELETE',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: CONFLICT_BODY.expectedUpdatedAt },
    })

    const res = await deleteDomain(req, ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(CONFLICT_BODY)
    expect(mockService.removeDomain).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
      'config-1',
      'example.com',
      { container: mockContainer, request: req },
    )
  })
})
