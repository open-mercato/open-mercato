/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useScopeGrants } from '../components/useScopeGrants'
import type { ScopeGrantPayload, ScopeGrantRecord, ScopeGrantWrite } from '../lib/scopeDraft'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (_headers: Record<string, string>, run: () => Promise<unknown>) => run()),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock

const USER_ID = '00000000-0000-4000-8000-000000000010'
const NORTH = '00000000-0000-4000-8000-0000000000a1'
const SOUTH = '00000000-0000-4000-8000-0000000000b2'

const payload = (organizationId: string): ScopeGrantPayload => ({
  level: 'view_edit',
  featurePatterns: null,
  organizationIds: [organizationId],
  includeDescendants: false,
  replacesGeneral: false,
  restrictions: {},
})

const storedGrant: ScopeGrantRecord = {
  id: '00000000-0000-4000-8000-000000000040',
  subjectKind: 'user',
  subjectId: USER_ID,
  featurePatterns: null,
  organizationIds: [NORTH],
  includeDescendants: false,
  replacesGeneral: false,
  restrictions: {},
  source: 'manual',
  note: null,
  updatedAt: '2026-12-01T00:00:00.000Z',
}

describe('useScopeGrants.applyWrites', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    readMock.mockReset()
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [storedGrant] } })
  })

  async function renderLoaded() {
    const hook = renderHook(() => useScopeGrants('user', USER_ID, 'test-context'))
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    apiCallMock.mockClear()
    return hook
  }

  it('reloads the stored grants when a save fails after earlier writes were applied', async () => {
    const hook = await renderLoaded()
    readMock.mockResolvedValueOnce({ id: 'created' }).mockRejectedValueOnce(new Error('denied'))
    const writes: ScopeGrantWrite[] = [
      { kind: 'create', payload: payload(SOUTH) },
      { kind: 'update', grant: storedGrant, payload: payload(SOUTH) },
    ]
    await act(async () => {
      await expect(hook.result.current.applyWrites(writes)).rejects.toThrow('denied')
    })
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('does not reload when the first write fails', async () => {
    const hook = await renderLoaded()
    readMock.mockRejectedValueOnce(new Error('denied'))
    const writes: ScopeGrantWrite[] = [{ kind: 'create', payload: payload(SOUTH) }]
    await act(async () => {
      await expect(hook.result.current.applyWrites(writes)).rejects.toThrow('denied')
    })
    expect(apiCallMock).not.toHaveBeenCalled()
  })
})
