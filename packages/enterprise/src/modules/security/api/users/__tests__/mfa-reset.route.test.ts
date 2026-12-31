jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanManageUserTarget: jest.fn().mockResolvedValue(undefined),
  assertActorCanModifySuperAdminUserTarget: jest.fn().mockResolvedValue(undefined),
}))

import { NextResponse } from 'next/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  assertActorCanManageUserTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import { POST } from '../[id]/mfa/reset/route'
import { requireSudo, SudoRequiredError } from '../../../lib/sudo-middleware'
import { assertActorCanAccessSecurityUserTarget, resolveSecurityUsersContext } from '../_shared'

jest.mock('../_shared', () => ({
  resolveSecurityUsersContext: jest.fn(),
  assertActorCanAccessSecurityUserTarget: jest.fn().mockResolvedValue(undefined),
  mapSecurityUsersError: jest.fn((error: unknown) => {
    if (error instanceof Error && 'status' in error && 'body' in error) {
      const status = (error as Error & { status: number }).status
      const body = (error as Error & { body?: unknown }).body
      return NextResponse.json(body, { status })
    }
    if (error instanceof Error && 'statusCode' in error) {
      const statusCode = (error as Error & { statusCode: number }).statusCode
      const body = 'body' in error ? (error as Error & { body?: unknown }).body : { error: error.message }
      return NextResponse.json(body, { status: statusCode })
    }
    return NextResponse.json({ error: 'Failed to process user security request.' }, { status: 500 })
  }),
}))

jest.mock('../../../lib/sudo-middleware', () => ({
  requireSudo: jest.fn(),
  SudoRequiredError: class SudoRequiredError extends Error {
    statusCode = 403
    body = { error: 'sudo_required', message: 'Sudo authentication required', challengeUrl: '/api/security/sudo/challenge' }
  },
}))

const mockedRequireSudo = requireSudo as jest.MockedFunction<typeof requireSudo>
const mockedResolveSecurityUsersContext = resolveSecurityUsersContext as jest.MockedFunction<typeof resolveSecurityUsersContext>
const mockedAssertActorCanAccessSecurityUserTarget = assertActorCanAccessSecurityUserTarget as jest.MockedFunction<typeof assertActorCanAccessSecurityUserTarget>
const mockedAssertActorCanManageUserTarget = assertActorCanManageUserTarget as jest.MockedFunction<typeof assertActorCanManageUserTarget>
const mockedAssertActorCanModifySuperAdminUserTarget = assertActorCanModifySuperAdminUserTarget as jest.MockedFunction<
  typeof assertActorCanModifySuperAdminUserTarget
>

describe('security user mfa reset route', () => {
  const userId = '11111111-1111-4111-8111-111111111111'

  beforeEach(() => {
    jest.clearAllMocks()
    mockedAssertActorCanAccessSecurityUserTarget.mockResolvedValue(undefined)
    mockedAssertActorCanManageUserTarget.mockResolvedValue(undefined)
  })

  test('requires sudo before executing the reset command', async () => {
    const execute = jest.fn(async () => ({ result: { ok: true } }))
    mockedResolveSecurityUsersContext.mockResolvedValue({
      auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-1' },
      container: {
        resolve: (name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'em' || name === 'rbacService') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
      commandContext: {} as never,
      mfaAdminService: {} as never,
    } as never)

    const req = new Request(`https://example.test/api/security/users/${userId}/mfa/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sudo-token': 'sudo-token' },
      body: JSON.stringify({ reason: 'security incident' }),
    })

    const response = await POST(req, {
      params: Promise.resolve({ id: userId }),
    })

    expect(response.status).toBe(200)
    expect(mockedRequireSudo).toHaveBeenCalledWith(req, 'security.admin.mfa.reset')
    expect(execute).toHaveBeenCalledWith('security.admin.mfa.reset', expect.any(Object))
  })

  test('propagates 404 when the command rejects with MfaAdminServiceError statusCode 404', async () => {
    const execute = jest.fn(async () => {
      const error = Object.assign(new Error('User not found'), {
        name: 'MfaAdminServiceError',
        statusCode: 404,
      })
      throw error
    })
    mockedResolveSecurityUsersContext.mockResolvedValue({
      auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-1' },
      container: {
        resolve: (name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'em' || name === 'rbacService') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
      commandContext: {} as never,
      mfaAdminService: {} as never,
    } as never)

    const req = new Request(`https://example.test/api/security/users/${userId}/mfa/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sudo-token': 'sudo-token' },
      body: JSON.stringify({ reason: 'security incident' }),
    })

    const response = await POST(req, {
      params: Promise.resolve({ id: userId }),
    })

    expect(response.status).toBe(404)
    expect(execute).toHaveBeenCalledWith('security.admin.mfa.reset', expect.any(Object))
  })

  test('returns 403 when sudo validation fails', async () => {
    mockedResolveSecurityUsersContext.mockResolvedValue({
      auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-1' },
      container: { resolve: jest.fn() },
      commandContext: {} as never,
      mfaAdminService: {} as never,
    } as never)
    mockedRequireSudo.mockRejectedValueOnce(new SudoRequiredError('security.admin.mfa.reset') as never)

    const req = new Request(`https://example.test/api/security/users/${userId}/mfa/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'security incident' }),
    })

    const response = await POST(req, {
      params: Promise.resolve({ id: userId }),
    })

    expect(response.status).toBe(403)
  })

  test('returns 404 for a cross-tenant target even with valid sudo', async () => {
    const execute = jest.fn(async () => ({ result: { ok: true } }))
    mockedResolveSecurityUsersContext.mockResolvedValue({
      auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-1' },
      container: {
        resolve: (name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'em' || name === 'rbacService') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
      commandContext: {} as never,
      mfaAdminService: {} as never,
    } as never)
    mockedAssertActorCanAccessSecurityUserTarget.mockRejectedValueOnce(
      new CrudHttpError(404, { error: 'User not found' }),
    )

    const req = new Request(`https://example.test/api/security/users/${userId}/mfa/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sudo-token': 'sudo-token' },
      body: JSON.stringify({ reason: 'security incident' }),
    })

    const response = await POST(req, {
      params: Promise.resolve({ id: userId }),
    })

    expect(response.status).toBe(404)
    expect(execute).not.toHaveBeenCalled()
  })

  test('returns 403 before sudo when target holds privileges the actor lacks', async () => {
    const execute = jest.fn(async () => ({ result: { ok: true } }))
    mockedResolveSecurityUsersContext.mockResolvedValue({
      auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-1' },
      container: {
        resolve: (name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'em' || name === 'rbacService') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
      commandContext: {} as never,
      mfaAdminService: {} as never,
    } as never)
    mockedAssertActorCanManageUserTarget.mockRejectedValueOnce(
      new CrudHttpError(403, { error: 'Cannot grant feature wildcard auth.*.' }),
    )

    const req = new Request(`https://example.test/api/security/users/${userId}/mfa/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'helpdesk reset attempt' }),
    })

    const response = await POST(req, {
      params: Promise.resolve({ id: userId }),
    })

    expect(response.status).toBe(403)
    expect(mockedRequireSudo).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  test('passes authorized context.organizationId rather than raw home auth.orgId to assertActorCanModifySuperAdminUserTarget', async () => {
    const execute = jest.fn(async () => ({ result: { ok: true } }))
    const commandContext = {
      selectedOrganizationId: 'org-b',
      organizationIds: ['org-b'],
    }
    mockedResolveSecurityUsersContext.mockResolvedValue({
      auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-a' },
      organizationId: 'org-b',
      organizationScope: { selectedId: 'org-b', filterIds: ['org-b'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
      container: {
        resolve: (name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'em' || name === 'rbacService') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        },
      },
      commandContext: commandContext as never,
      mfaAdminService: {} as never,
    } as never)

    const req = new Request(`https://example.test/api/security/users/${userId}/mfa/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sudo-token': 'sudo-token' },
      body: JSON.stringify({ reason: 'cross-org authorized reset' }),
    })

    const response = await POST(req, {
      params: Promise.resolve({ id: userId }),
    })

    expect(response.status).toBe(200)
    expect(mockedAssertActorCanModifySuperAdminUserTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin-1',
        tenantId: 'tenant-1',
        organizationId: 'org-b',
        targetUserId: userId,
      }),
    )
    expect(execute).toHaveBeenCalledWith('security.admin.mfa.reset', {
      input: { userId, reason: 'cross-org authorized reset' },
      ctx: commandContext,
    })
  })
})
