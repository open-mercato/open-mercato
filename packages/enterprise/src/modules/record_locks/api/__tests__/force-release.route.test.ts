import { POST } from '@open-mercato/enterprise/modules/record_locks/api/force-release/route'
import { resolveRecordLocksApiContext } from '@open-mercato/enterprise/modules/record_locks/api/utils'
import { recordLockForceReleaseResponseSchema } from '@open-mercato/enterprise/modules/record_locks/data/validators'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

jest.mock('@open-mercato/enterprise/modules/record_locks/api/utils', () => {
  const actual = jest.requireActual('@open-mercato/enterprise/modules/record_locks/api/utils')
  return {
    ...actual,
    resolveRecordLocksApiContext: jest.fn(),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

const USER_ID = '10000000-0000-4000-8000-000000000001'
const OWNER_ID = '10000000-0000-4000-8000-000000000002'
const TENANT_ID = '20000000-0000-4000-8000-000000000001'
const ORG_ID = '30000000-0000-4000-8000-000000000001'
const RESOURCE_ID = '40000000-0000-4000-8000-000000000001'

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/record_locks/force-release', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function makeContext(overrides: Record<string, unknown> = {}) {
  const forkedEm = { find: jest.fn() }
  return {
    auth: { sub: USER_ID, tenantId: TENANT_ID },
    organizationId: ORG_ID,
    hasReadScope: true,
    container: { resolve: jest.fn(() => ({ fork: jest.fn(() => forkedEm) })) },
    recordLockService: { forceRelease: jest.fn() },
    ...overrides,
  }
}

describe('record_locks force-release route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(findWithDecryption).mockResolvedValue([])
  })

  test('returns 404 record_not_found when hasReadScope is false without calling service', async () => {
    const forceRelease = jest.fn()
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(
      makeContext({ hasReadScope: false, recordLockService: { forceRelease } }) as never,
    )

    const response = await POST(makeRequest({ resourceKind: 'sales.quote', resourceId: RESOURCE_ID }))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Record not found',
      code: 'record_not_found',
      allowForceUnlock: false,
      lock: null,
    })
    expect(forceRelease).not.toHaveBeenCalled()
  })

  test('returns 404 record_not_found when target cannot be read', async () => {
    const forceRelease = jest.fn().mockResolvedValue({
      ok: true,
      released: false,
      lock: null,
      code: 'record_not_found',
    })
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(
      makeContext({ recordLockService: { forceRelease } }) as never,
    )

    const response = await POST(makeRequest({ resourceKind: 'sales.quote', resourceId: RESOURCE_ID }))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Record not found',
      code: 'record_not_found',
      allowForceUnlock: false,
      lock: null,
    })
  })

  test('returns 409 when target is readable but force release is unavailable', async () => {
    const forceRelease = jest.fn().mockResolvedValue({ ok: true, released: false, lock: null })
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(
      makeContext({ recordLockService: { forceRelease } }) as never,
    )

    const response = await POST(makeRequest({ resourceKind: 'sales.quote', resourceId: RESOURCE_ID }))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Force release unavailable',
      code: 'record_force_release_unavailable',
    })
  })

  test('redacts personal data from the returned next-in-queue lock on success', async () => {
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: OWNER_ID, email: 'alice.smith@example.com' },
    ] as never)
    const forceRelease = jest.fn().mockResolvedValue({
      ok: true,
      released: true,
      lock: {
        id: '50000000-0000-4000-8000-000000000001',
        resourceKind: 'sales.quote',
        resourceId: RESOURCE_ID,
        token: null,
        strategy: 'pessimistic',
        status: 'active',
        lockedByUserId: OWNER_ID,
        lockedByIp: '10.0.0.5',
        baseActionLogId: null,
        lockedAt: '2026-12-18T10:00:00.000Z',
        lastHeartbeatAt: '2026-12-18T10:00:00.000Z',
        expiresAt: '2026-12-18T10:05:00.000Z',
        participants: [{
          userId: OWNER_ID,
          lockedByIp: '10.0.0.5',
          lockedAt: '2026-12-18T10:00:00.000Z',
          lastHeartbeatAt: '2026-12-18T10:00:00.000Z',
          expiresAt: '2026-12-18T10:05:00.000Z',
        }],
        activeParticipantCount: 1,
      },
    })
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(
      makeContext({ recordLockService: { forceRelease } }) as never,
    )

    const response = await POST(makeRequest({ resourceKind: 'sales.quote', resourceId: RESOURCE_ID }))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(recordLockForceReleaseResponseSchema.parse(body)).toBeDefined()
    expect(body.lock.lockedByUserId).toBe(OWNER_ID)
    expect(body.lock.lockedByIp).toBeNull()
    expect(body.lock.lockedByName).toBeNull()
    expect(body.lock.lockedByEmail).toBe('al**@exam**.com')
    expect(body.lock.participants[0].lockedByIp).toBeUndefined()
    expect(body.lock.participants[0].lockedByEmail).toBe('al**@exam**.com')
  })

  test('returns 200 with redacted lock and reports error when post-release user lookup fails', async () => {
    const lookupError = new Error('KMS unavailable')
    jest.mocked(findWithDecryption).mockRejectedValue(lookupError)
    const forceRelease = jest.fn().mockResolvedValue({
      ok: true,
      released: true,
      lock: {
        id: '50000000-0000-4000-8000-000000000001',
        resourceKind: 'sales.quote',
        resourceId: RESOURCE_ID,
        token: null,
        strategy: 'pessimistic',
        status: 'active',
        lockedByUserId: OWNER_ID,
        lockedByName: 'Alice Smith',
        lockedByEmail: 'alice.smith@example.com',
        lockedByIp: '10.0.0.5',
        baseActionLogId: null,
        lockedAt: '2026-12-18T10:00:00.000Z',
        lastHeartbeatAt: '2026-12-18T10:00:00.000Z',
        expiresAt: '2026-12-18T10:05:00.000Z',
        participants: [{
          userId: OWNER_ID,
          lockedByName: 'Alice Smith',
          lockedByEmail: 'alice.smith@example.com',
          lockedByIp: '10.0.0.5',
          lockedAt: '2026-12-18T10:00:00.000Z',
          lastHeartbeatAt: '2026-12-18T10:00:00.000Z',
          expiresAt: '2026-12-18T10:05:00.000Z',
        }],
        activeParticipantCount: 1,
      },
    })
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(
      makeContext({ recordLockService: { forceRelease } }) as never,
    )

    const response = await POST(makeRequest({ resourceKind: 'sales.quote', resourceId: RESOURCE_ID }))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(recordLockForceReleaseResponseSchema.parse(body)).toBeDefined()
    expect(body.ok).toBe(true)
    expect(body.released).toBe(true)
    expect(body.lock.lockedByUserId).toBe(OWNER_ID)
    expect(body.lock.lockedByIp).toBeNull()
    expect(body.lock.lockedByName).toBeNull()
    expect(body.lock.lockedByEmail).toBeNull()
    expect(body.lock.participants[0].lockedByIp).toBeUndefined()
    expect(body.lock.participants[0].lockedByName).toBeUndefined()
    expect(body.lock.participants[0].lockedByEmail).toBeUndefined()
    expect(reportTelemetryError).toHaveBeenCalledWith(lookupError, {
      module: 'record_locks',
      code: 'record_locks.force_release.redaction_lookup_failed',
      attributes: {
        resourceKind: 'sales.quote',
        resourceId: RESOURCE_ID,
      },
    })
  })

  test('skips user lookup when force release succeeds with no queued lock', async () => {
    const forceRelease = jest.fn().mockResolvedValue({ ok: true, released: true, lock: null })
    const ctx = makeContext({ recordLockService: { forceRelease } })
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(ctx as never)

    const response = await POST(makeRequest({ resourceKind: 'sales.quote', resourceId: RESOURCE_ID }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, released: true, lock: null })
    expect(ctx.container.resolve).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})
