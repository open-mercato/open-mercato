/**
 * Phase 2 (record-locks customers): Notes (customer_comment) merge-dialog surface.
 *
 * The notes adapter writes through the makeCrudRoute `customers/comments` route
 * (server-side optimistic-lock guard auto-covered by the CRUD mutation-guard
 * decorator), so the client gap was that the adapter never sent the expected-version
 * header. This test asserts the update/delete adapter calls attach the
 * `x-om-ext-optimistic-lock-expected-updated-at` header derived from the note's
 * loaded `updatedAt`. The guarded runner (useGuardedMutation) routes the resulting
 * 409 through surfaceRecordConflict, so no per-adapter conflict handling is needed.
 */
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const apiCallOrThrowMock = jest.fn(async () => ({ ok: true, response: new Response(), result: {} }))
const withScopedApiRequestHeadersMock = jest.fn(
  async (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
)

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...(args as [])),
  readApiResultOrThrow: jest.fn(async () => ({})),
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => Promise<unknown>) =>
    withScopedApiRequestHeadersMock(headers, run),
}))

jest.mock('@open-mercato/ui/backend/detail/NotesSection', () => ({
  mapCommentSummary: (input: unknown) => input,
}))

import { createCustomerNotesAdapter } from '../notesAdapter'

const translator = (key: string, fallback?: string) => fallback ?? key
const UPDATED_AT = '2026-06-01T00:00:00.000Z'

beforeEach(() => {
  apiCallOrThrowMock.mockClear()
  withScopedApiRequestHeadersMock.mockClear()
})

describe('createCustomerNotesAdapter — optimistic-lock header', () => {
  test('passes the saved version from a guarded update response to the caller', async () => {
    const savedVersion = '2026-06-02T00:00:00.000Z'
    apiCallOrThrowMock.mockResolvedValueOnce({ ok: true, response: new Response(), result: { updatedAt: savedVersion } })
    const onSavedVersion = jest.fn()
    const adapter = createCustomerNotesAdapter(translator, { runMutation: (runner) => runner() })

    await adapter.update({ id: 'note-1', patch: { body: 'edited' }, updatedAt: UPDATED_AT, onSavedVersion })

    expect(onSavedVersion).toHaveBeenCalledWith(savedVersion)
  })

  test('reports the saved version when the guard replays a failed write', async () => {
    const failure = new Error('Record changed')
    const savedVersion = '2026-06-02T00:00:00.000Z'
    apiCallOrThrowMock.mockRejectedValueOnce(failure).mockResolvedValueOnce({
      ok: true, response: new Response(), result: { updatedAt: savedVersion },
    })
    const onSavedVersion = jest.fn()
    const runMutation = jest.fn(async (runner: () => Promise<unknown>) => runner())
    const adapter = createCustomerNotesAdapter(translator, { runMutation })

    await expect(adapter.update({ id: 'note-1', patch: { body: 'edited' }, updatedAt: UPDATED_AT, onSavedVersion })).rejects.toBe(failure)
    expect(onSavedVersion).not.toHaveBeenCalled()
    await runMutation.mock.calls[0][0]()

    expect(onSavedVersion).toHaveBeenCalledTimes(1)
    expect(onSavedVersion).toHaveBeenCalledWith(savedVersion)
  })

  test('update attaches the version header derived from the note updatedAt', async () => {
    const adapter = createCustomerNotesAdapter(translator, { runMutation: (runner) => runner() })
    await adapter.update({ id: 'note-1', patch: { body: 'edited' }, updatedAt: UPDATED_AT })

    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledTimes(1)
    expect(withScopedApiRequestHeadersMock.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: UPDATED_AT })
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
  })

  test('delete attaches the version header derived from the note updatedAt', async () => {
    const adapter = createCustomerNotesAdapter(translator, { runMutation: (runner) => runner() })
    await adapter.delete({ id: 'note-1', updatedAt: UPDATED_AT })

    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledTimes(1)
    expect(withScopedApiRequestHeadersMock.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: UPDATED_AT })
  })

  test('a missing updatedAt sends no header value (strictly additive — no lock)', async () => {
    const adapter = createCustomerNotesAdapter(translator, { runMutation: (runner) => runner() })
    await adapter.update({ id: 'note-1', patch: { body: 'edited' }, updatedAt: null })

    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledTimes(1)
    expect(withScopedApiRequestHeadersMock.mock.calls[0][0]).toEqual({})
  })

  test('create, update, and delete route through the required guarded runner', async () => {
    const runMutation = jest.fn(async (runner: () => Promise<unknown>) => runner())
    const adapter = createCustomerNotesAdapter(translator, { runMutation })

    await adapter.create({ entityId: 'person-1', body: 'new note' })
    await adapter.update({ id: 'note-1', patch: { body: 'edited' }, updatedAt: UPDATED_AT })
    await adapter.delete({ id: 'note-1', updatedAt: UPDATED_AT })

    expect(runMutation).toHaveBeenCalledTimes(3)
    expect(runMutation).toHaveBeenNthCalledWith(1, expect.any(Function), expect.objectContaining({ operation: 'createNote', entityId: 'person-1' }))
    expect(runMutation).toHaveBeenNthCalledWith(2, expect.any(Function), expect.objectContaining({ operation: 'updateNote', id: 'note-1' }))
    expect(runMutation).toHaveBeenNthCalledWith(3, expect.any(Function), expect.objectContaining({ operation: 'deleteNote', id: 'note-1' }))
    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledTimes(2)
  })
})
