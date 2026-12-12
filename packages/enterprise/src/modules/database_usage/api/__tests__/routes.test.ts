import { GET as getOverview } from '../overview/route'
import { GET as getEntityDetail } from '../entities/[id]/route'
import { POST as postRefresh } from '../refresh/route'
import * as authModule from '../../lib/authorization'
import {
  DatabaseUsageCooldownError,
  DatabaseUsageUnavailableError,
} from '../../lib/snapshotService'

jest.mock('../../lib/authorization', () => {
  const actual = jest.requireActual('../../lib/authorization')
  return {
    ...actual,
    authorizeDatabaseUsageRequest: jest.fn(),
  }
})

const mockedAuthorize = authModule.authorizeDatabaseUsageRequest as jest.MockedFunction<
  typeof authModule.authorizeDatabaseUsageRequest
>

describe('database_usage API routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns 403 with Cache-Control: private, no-store before resolving service when unauthorized', async () => {
    mockedAuthorize.mockResolvedValue({ ok: false, status: 403, reason: 'forbidden' })

    const res1 = await getOverview(new Request('http://localhost/api/database_usage/overview'))
    expect(res1.status).toBe(403)
    expect(res1.headers.get('Cache-Control')).toBe('private, no-store')

    const res2 = await getEntityDetail(new Request('http://localhost/api/database_usage/entities/ent_aaaaaaaaaaaaaaaaaaaaaaaa'), {
      params: { id: 'ent_aaaaaaaaaaaaaaaaaaaaaaaa' },
    })
    expect(res2.status).toBe(403)
    expect(res2.headers.get('Cache-Control')).toBe('private, no-store')

    const res3 = await postRefresh(new Request('http://localhost/api/database_usage/refresh', { method: 'POST' }))
    expect(res3.status).toBe(403)
    expect(res3.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('validates overview query params and returns 400 on pageSize > 100', async () => {
    const service = { getOverview: jest.fn() }
    mockedAuthorize.mockResolvedValue({
      ok: true,
      auth: { sub: 'u1' } as never,
      ownerTenantId: 't1',
      principalKind: 'interactive',
      container: { resolve: () => service } as never,
    })

    const res = await getOverview(new Request('http://localhost/api/database_usage/overview?pageSize=200'))
    expect(res.status).toBe(400)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(service.getOverview).not.toHaveBeenCalled()
  })

  it('rejects malformed entity IDs with 404 without calling service', async () => {
    const service = { getEntityDetail: jest.fn() }
    mockedAuthorize.mockResolvedValue({
      ok: true,
      auth: { sub: 'u1' } as never,
      ownerTenantId: 't1',
      principalKind: 'interactive',
      container: { resolve: () => service } as never,
    })

    const res = await getEntityDetail(
      new Request('http://localhost/api/database_usage/entities/public.users;DROP'),
      { params: { id: 'public.users;DROP' } },
    )
    expect(res.status).toBe(404)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(service.getEntityDetail).not.toHaveBeenCalled()
  })

  it('rejects non-empty POST /refresh body with 400 and returns 429 + Retry-After on cooldown', async () => {
    const service = {
      refresh: jest.fn().mockRejectedValue(new DatabaseUsageCooldownError(42)),
    }
    mockedAuthorize.mockResolvedValue({
      ok: true,
      auth: { sub: 'u1' } as never,
      ownerTenantId: 't1',
      principalKind: 'interactive',
      container: { resolve: () => service } as never,
    })

    const badBody = await postRefresh(
      new Request('http://localhost/api/database_usage/refresh', {
        method: 'POST',
        body: JSON.stringify({ force: true }),
      }),
    )
    expect(badBody.status).toBe(400)
    expect(service.refresh).not.toHaveBeenCalled()

    const cooldown = await postRefresh(
      new Request('http://localhost/api/database_usage/refresh', { method: 'POST', body: '{}' }),
    )
    expect(cooldown.status).toBe(429)
    expect(cooldown.headers.get('Retry-After')).toBe('42')
    expect(cooldown.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('returns sanitized 503 when snapshot is unavailable', async () => {
    const service = {
      getOverview: jest.fn().mockRejectedValue(new DatabaseUsageUnavailableError()),
    }
    mockedAuthorize.mockResolvedValue({
      ok: true,
      auth: { sub: 'u1' } as never,
      ownerTenantId: 't1',
      principalKind: 'interactive',
      container: { resolve: () => service } as never,
    })

    const res = await getOverview(new Request('http://localhost/api/database_usage/overview'))
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    const json = await res.json()
    expect(json.error).toBe('Database usage snapshot is currently unavailable.')
  })

  it('recognizes cooldown and refresh-disabled errors by code across separate bundle chunks', async () => {
    const crossChunkCooldown = Object.assign(new Error('cooldown'), {
      code: 'DATABASE_USAGE_COOLDOWN',
      retryAfterSeconds: 31,
    })
    const crossChunkDisabled = Object.assign(new Error('disabled'), {
      code: 'DATABASE_USAGE_REFRESH_DISABLED',
      retryAfterSeconds: 60,
    })
    const service = {
      refresh: jest
        .fn()
        .mockRejectedValueOnce(crossChunkCooldown)
        .mockRejectedValueOnce(crossChunkDisabled),
    }
    mockedAuthorize.mockResolvedValue({
      ok: true,
      auth: { sub: 'u1' } as never,
      ownerTenantId: 't1',
      principalKind: 'interactive',
      container: { resolve: () => service } as never,
    })

    const cooldownRes = await postRefresh(
      new Request('http://localhost/api/database_usage/refresh', { method: 'POST', body: '{}' }),
    )
    expect(cooldownRes.status).toBe(429)
    expect(cooldownRes.headers.get('Retry-After')).toBe('31')
    expect((await cooldownRes.json()).code).toBe('cooldown')

    const disabledRes = await postRefresh(
      new Request('http://localhost/api/database_usage/refresh', { method: 'POST', body: '{}' }),
    )
    expect(disabledRes.status).toBe(429)
    expect(disabledRes.headers.get('Retry-After')).toBe('60')
    expect((await disabledRes.json()).code).toBe('refresh_disabled')
  })
})
