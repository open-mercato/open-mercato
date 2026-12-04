import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getAllOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { resolveRecordLocksApiContext } from '../utils'
import { POST } from '../validate/route'

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-store', () => ({ getAllOptimisticLockReaders: jest.fn() }))
jest.mock('../utils', () => ({ resolveRecordLocksApiContext: jest.fn() }))

const tenantId = '20000000-0000-4000-8000-000000000001'
const organizationId = '30000000-0000-4000-8000-000000000001'
const userId = '40000000-0000-4000-8000-000000000001'
const resourceId = '50000000-0000-4000-8000-000000000001'
const conflictId = '60000000-0000-4000-8000-000000000001'
const version = '2026-12-02T10:00:00.000Z'
const readVersion = jest.fn()
const canKeepMineOverrideStaleVersion = jest.fn()
const userHasAllFeatures = jest.fn()
const validateMutation = jest.fn()
const em = {}
const context = {
  auth: { sub: userId, tenantId },
  organizationId,
  recordLockService: { canKeepMineOverrideStaleVersion, validateMutation },
  container: {
    resolve(key: string) {
      if (key === 'em') return { fork: () => em }
      if (key === 'rbacService') return { userHasAllFeatures }
      throw new Error(`[internal] Unexpected service ${key}`)
    },
  },
}
const conflict = {
  id: conflictId,
  resourceKind: 'sales.order',
  resourceId,
  canOverrideIncoming: true,
}
const failure = { ok: false, code: 'record_lock_conflict', status: 409, conflict, lock: null }

function makeRequest() {
  return new Request('http://localhost/api/record_locks/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resourceKind: 'sales.order', resourceId }),
  })
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(resolveRecordLocksApiContext).mockImplementation(async () => (
    context as unknown as Awaited<ReturnType<typeof resolveRecordLocksApiContext>>
  ))
  jest.mocked(getAllOptimisticLockReaders).mockReturnValue({ 'sales.order': readVersion })
  readVersion.mockResolvedValue(version)
  canKeepMineOverrideStaleVersion.mockResolvedValue(true)
  userHasAllFeatures.mockResolvedValue(true)
  validateMutation.mockResolvedValue(failure)
})

test('returns only the authorized parent version for the recorded incoming change', async () => {
  const response = await POST(makeRequest())

  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(version)
  expect(await response.json()).toEqual(failure)
  expect(userHasAllFeatures).toHaveBeenCalledWith(userId, ['sales.orders.view'], { tenantId, organizationId })
  expect(readVersion).toHaveBeenCalledWith(em, { tenantId, organizationId, resourceKind: 'sales.order', resourceId })
  expect(canKeepMineOverrideStaleVersion).toHaveBeenCalledWith(expect.objectContaining({
    userId, tenantId, organizationId, resourceKind: 'sales.order', resourceId,
    headers: expect.objectContaining({ conflictId, resolution: 'accept_mine' }),
  }), version)
})

test('does not read the record version without permission to view the parent', async () => {
  userHasAllFeatures.mockResolvedValue(false)

  const response = await POST(makeRequest())

  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
  expect(readVersion).not.toHaveBeenCalled()
})

test('does not expose a version that the recorded conflict did not review', async () => {
  canKeepMineOverrideStaleVersion.mockResolvedValue(false)

  const response = await POST(makeRequest())

  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
})

test.each([
  { ...failure, conflict: { ...conflict, resourceId: tenantId } },
  { ...failure, conflict: { ...conflict, canOverrideIncoming: false } },
  { ok: true, lock: null },
])('does not read a version without a matching, overridable conflict', async (result) => {
  validateMutation.mockResolvedValue(result)

  const response = await POST(makeRequest())

  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
  expect(readVersion).not.toHaveBeenCalled()
})
