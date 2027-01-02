const mockAuth = jest.fn()
const mockResolveScope = jest.fn()
const mockExecute = jest.fn()
const mockFindOne = jest.fn()
const mockToday = jest.fn()
const mockGuard = jest.fn()
const mockAfterSuccess = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'commandBus') return { execute: (...args: unknown[]) => mockExecute(...args) }
      if (name === 'em') return { findOne: (...args: unknown[]) => mockFindOne(...args) }
      return {}
    },
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockResolveScope(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback: string) => `${key}|${fallback}` }),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockGuard(...args),
}))

jest.mock('../../../../../lib/accountBalances', () => ({
  readSnapshotUtcDay: (...args: unknown[]) => mockToday(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST, metadata, openApi } from '../route'

const ENTRY_ID = '11111111-1111-4111-8111-111111111111'
const REVERSAL_ID = '22222222-2222-4222-8222-222222222222'

function call(body?: unknown, id = ENTRY_ID) {
  const init: RequestInit = { method: 'POST' }
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body)
  return POST(new Request(`http://localhost/api/ledger/journal-entries/${id}/reverse`, init), {
    params: Promise.resolve({ id }),
  })
}

function rejectWith(status: number, error: string, code?: string) {
  mockExecute.mockRejectedValue(new CrudHttpError(status, code ? { error, code } : { error }))
}

beforeEach(() => {
  jest.resetAllMocks()
  mockAuth.mockResolvedValue({ sub: 'user-1', tenantId: 'home-tenant', orgId: 'home-org' })
  mockResolveScope.mockResolvedValue({ selectedId: 'selected-org', tenantId: 'resolved-tenant', filterIds: ['selected-org'] })
  mockGuard.mockResolvedValue({ ok: true, runAfterSuccess: mockAfterSuccess })
  mockToday.mockResolvedValue('2026-12-02')
  mockExecute.mockResolvedValue({ result: { journalEntryId: REVERSAL_ID, sequenceNumber: 7, lines: [] } })
})

describe('POST /api/ledger/journal-entries/:id/reverse', () => {
  it('requires ledger.entries.post and documents the route', () => {
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['ledger.entries.post'] })
    expect(openApi.methods.POST?.responses?.[0]?.status).toBe(201)
  })

  it('reverses in the selected organization on the database UTC day, not in the home organization', async () => {
    const response = await call()

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({
      journalEntryId: REVERSAL_ID,
      sequenceNumber: 7,
      reversedEntryId: ENTRY_ID,
      operationDate: '2026-12-02',
    })
    expect(mockExecute).toHaveBeenCalledWith('ledger.reverseJournalEntry', {
      input: { organizationId: 'selected-org', tenantId: 'resolved-tenant', journalEntryId: ENTRY_ID, operationDate: '2026-12-02' },
      ctx: expect.objectContaining({ selectedOrganizationId: 'selected-org', organizationIds: ['selected-org'] }),
    })
    expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('passes a trimmed description through', async () => {
    await call({ description: '  Correction  ' })
    expect(mockExecute.mock.calls[0][1].input.description).toBe('Correction')
  })

  it('refuses "All organizations" with 422 instead of falling back to auth.orgId', async () => {
    mockResolveScope.mockResolvedValue({ selectedId: null, tenantId: 'resolved-tenant', filterIds: null })

    const response = await call()

    expect(response.status).toBe(422)
    expect((await response.json()).error).toBe('organization_required')
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers 404 without reversing when the selected organization is outside the allowed scope', async () => {
    mockResolveScope.mockResolvedValue({ selectedId: 'other-org', tenantId: 'resolved-tenant', filterIds: ['selected-org'] })

    const response = await call()

    expect(response.status).toBe(404)
    expect((await response.json()).error).toBe('journal_entry_not_found')
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers 404 for an entry missing in the selected organization (another organization included)', async () => {
    rejectWith(404, 'Journal entry not found.', 'journal_entry_not_found')

    const response = await call()

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'journal_entry_not_found', message: 'Journal entry not found.' })
  })

  it('answers 409 with the existing reversal id when the entry is already reversed (double click, retry)', async () => {
    rejectWith(409, 'This journal entry has already been reversed.', 'journal_entry_already_reversed')
    mockFindOne.mockResolvedValue({ id: REVERSAL_ID })

    const response = await call()

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'journal_entry_already_reversed',
      message: 'This journal entry has already been reversed.',
      reversalEntryId: REVERSAL_ID,
    })
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: 'resolved-tenant', organizationId: 'selected-org', type: 'REVERSAL', referenceType: 'journal_entry', referenceId: ENTRY_ID },
      { fields: ['id'] },
    )
  })

  it('answers 409 cannot_reverse_reversal for a reversal entry', async () => {
    rejectWith(409, 'This journal entry is itself a reversal and cannot be reversed.', 'cannot_reverse_reversal')

    const response = await call()

    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe('cannot_reverse_reversal')
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('answers 422 fiscal_period_locked when today falls in a locked period', async () => {
    rejectWith(422, 'The fiscal period covering this operation date is locked.', 'fiscal_period_locked')

    const response = await call()

    expect(response.status).toBe(422)
    expect((await response.json()).error).toBe('fiscal_period_locked')
  })

  it('answers 422 no_fiscal_period when no period covers today', async () => {
    rejectWith(422, 'No fiscal period covers this operation date. Create one before posting.', 'no_fiscal_period')

    const response = await call()

    expect(response.status).toBe(422)
    expect((await response.json()).error).toBe('no_fiscal_period')
  })

  it('answers 400 reversal_date_before_original for an entry dated after today', async () => {
    rejectWith(400, 'The reversal date cannot be earlier than the date of the entry it reverses (2026-12-24).', 'reversal_date_before_original')

    const response = await call()

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('reversal_date_before_original')
  })

  it('keeps the status of a command error without a known code', async () => {
    rejectWith(422, 'Account is not active.')

    const response = await call()

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'reversal_rejected', message: 'Account is not active.' })
  })

  it('refuses an unknown body field with a translated detail', async () => {
    const response = await call({ operationDate: '2020-01-01' })

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('invalid_input')
    expect(body.details[0].message).toMatch(/^ledger\.journal_entries\.reverse\.errors\.unknownField\|/)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('refuses a blank description with its translated zod message', async () => {
    const response = await call({ description: '   ' })

    expect(response.status).toBe(400)
    expect((await response.json()).details[0].message).toMatch(/^ledger\.journal_entries\.reverse\.errors\.descriptionLength\|/)
  })

  it('refuses a body that is not JSON', async () => {
    const response = await call('{not json')
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_input')
  })

  it('refuses a malformed entry id with 400', async () => {
    const response = await call(undefined, 'not-a-uuid')
    expect(response.status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers 401 without an authenticated user', async () => {
    mockAuth.mockResolvedValue(null)
    const response = await call()
    expect(response.status).toBe(401)
  })

  it('returns the mutation guard response and does not reverse when a guard blocks', async () => {
    mockGuard.mockResolvedValue({ ok: false, response: new Response(JSON.stringify({ error: 'blocked' }), { status: 423 }) })

    const response = await call()

    expect(response.status).toBe(423)
    expect(mockExecute).not.toHaveBeenCalled()
  })
})
