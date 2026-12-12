/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import plDict from '../i18n/pl.json'
import GdprSubjectExportPage from '../backend/config/data-exit/subject/page'

const mockPush = jest.fn()
const mockTriggerEvent = jest.fn()

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerEvent }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

if (typeof window !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => undefined
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined
  }
}

const DEFAULT_OPTIONS = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  isSuperAdmin: false,
  tenants: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Acme' }],
  organizations: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Acme EU' }],
  capabilities: {
    exportOrganization: false,
    exportTenant: false,
    exportPlain: false,
    download: true,
    subjectExport: true,
    subjectExportTenantWide: true,
  },
  modules: ['customers', 'customer_accounts', 'auth'],
  schedulerAvailable: true,
  retention: { days: 7, plainHours: 24 },
  partSize: { defaultBytes: 100 * 1024 * 1024, minBytes: 1024 * 1024, maxBytes: 1024 * 1024 * 1024 },
}

const DEFAULT_KINDS = {
  items: [
    { kind: 'email', label: 'Email', normalize: 'email', modules: ['customers', 'customer_accounts', 'auth'] },
    { kind: 'national_id', label: 'National ID', normalize: 'upper_alnum', modules: ['entities'] },
  ],
}

describe('GdprSubjectExportPage', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockTriggerEvent.mockResolvedValue({ ok: true })
  })

  it('validates email format locally before calling /subjects/resolve', async () => {
    ;(apiCall as jest.Mock).mockImplementation((url: string) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: DEFAULT_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') {
        return Promise.resolve({ ok: true, status: 200, result: DEFAULT_KINDS })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<GdprSubjectExportPage />)

    const input = await screen.findByTestId('subject-identifier-value')
    fireEvent.change(input, { target: { value: 'not-an-email' } })
    fireEvent.click(screen.getByTestId('subject-dry-run-button'))

    expect(await screen.findByText('Enter a valid email address.')).toBeTruthy()
    expect(apiCall).not.toHaveBeenCalledWith('/api/data_exit/subjects/resolve', expect.anything(), expect.anything())
  })

  it('runs resolve + estimate, leaves secondary staff unchecked by default, re-estimates on toggle, and queues export', async () => {
    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: { body?: string }) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: DEFAULT_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') {
        return Promise.resolve({ ok: true, status: 200, result: DEFAULT_KINDS })
      }
      if (url === '/api/data_exit/subjects/resolve') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            subjects: [
              {
                kind: 'customers:person',
                id: 'person-1',
                maskedLabel: 'Anna K. (a***@example.com)',
                matchedBy: [{ kind: 'email', moduleId: 'customers' }],
                defaultSelected: true,
              },
              {
                kind: 'customer_accounts:user',
                id: 'portal-1',
                maskedLabel: 'a***@example.com',
                matchedBy: [{ kind: 'email', moduleId: 'customer_accounts' }],
                defaultSelected: true,
              },
              {
                kind: 'auth:user',
                id: 'user-1',
                maskedLabel: 'a***@example.com',
                matchedBy: [{ kind: 'email', moduleId: 'auth' }],
                defaultSelected: false,
              },
            ],
            unmatchedKinds: [],
            scanIncomplete: false,
          },
        })
      }
      if (url === '/api/data_exit/subjects/estimate') {
        const body = JSON.parse(init?.body ?? '{}') as { subjects: Array<{ kind: string }> }
        const count = body.subjects.length
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            classes: [
              {
                classId: 'customers.person',
                moduleId: 'customers',
                sections: [{ key: 'person', records: 1 }, { key: 'notes', records: 4 }],
                records: 5,
                files: 2,
                bytes: 2048,
                method: 'count',
                capped: false,
                status: 'ok',
              },
              {
                classId: 'customer_accounts.user',
                moduleId: 'customer_accounts',
                sections: [{ key: 'portal_user', records: 1 }],
                records: count >= 3 ? 2 : 1,
                files: 0,
                bytes: null,
                method: 'full_read',
                capped: false,
                status: 'ok',
              },
            ],
            totals: { records: count >= 3 ? 7 : 6, files: 2, bytes: 2048 },
            notCovered: [{ moduleId: 'webhooks', reason: 'no_subject_exporter' }],
          },
        })
      }
      if (url === '/api/data_exit/runs') {
        return Promise.resolve({
          ok: true,
          status: 202,
          result: { runId: '99999999-9999-4999-8999-999999999999', status: 'queued' },
        })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<GdprSubjectExportPage />)

    const input = await screen.findByTestId('subject-identifier-value')
    fireEvent.change(input, { target: { value: 'anna@example.com' } })
    fireEvent.click(screen.getByTestId('subject-dry-run-button'))

    expect(await screen.findByTestId('subject-matched-people')).toBeTruthy()
    expect(screen.getByText('Unchecked by default — secondary staff match')).toBeTruthy()
    expect((await screen.findByTestId('subject-estimate-total-records')).textContent).toContain('6')
    expect(screen.getByTestId('subject-not-covered').textContent).toContain('webhooks')
    expect(screen.getByTestId('subject-export-button').textContent).toContain('Export 2 people')

    // Toggle the secondary auth:user match ON -> triggers re-estimate and updates count to 3 people
    const matchedSection = screen.getByTestId('subject-matched-people')
    const checkboxes = Array.from(matchedSection.querySelectorAll('[role="checkbox"]'))
    expect(checkboxes).toHaveLength(3)
    fireEvent.click(checkboxes[2])

    await waitFor(() => {
      expect(screen.getByTestId('subject-estimate-total-records').textContent).toContain('7')
    })
    expect(screen.getByTestId('subject-export-button').textContent).toContain('Export 3 people')

    mockTriggerEvent.mockResolvedValueOnce({ ok: false, message: 'Export blocked' })
    fireEvent.click(screen.getByTestId('subject-export-button'))
    expect(await screen.findByText('Export blocked')).toBeTruthy()
    expect(apiCall).not.toHaveBeenCalledWith('/api/data_exit/runs', expect.anything(), expect.anything())
    const [event, payload, context] = mockTriggerEvent.mock.calls[0]
    expect(event).toBe('onBeforeSave')
    expect(payload).toEqual({
      kind: 'subject',
      organizationId: null,
      subjectCount: 3,
      identifierKinds: ['email'],
      includeFiles: true,
      archiveEncrypted: false,
    })
    await act(async () => {
      expect(await context.retryLastMutation()).toBe(true)
    })
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/backend/config/data-exit/99999999-9999-4999-8999-999999999999')
    })
  })

  it('displays the empty state when no enabled module matches the identifier', async () => {
    ;(apiCall as jest.Mock).mockImplementation((url: string) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: DEFAULT_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') {
        return Promise.resolve({ ok: true, status: 200, result: DEFAULT_KINDS })
      }
      if (url === '/api/data_exit/subjects/resolve') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: { subjects: [], unmatchedKinds: ['email'], scanIncomplete: false },
        })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<GdprSubjectExportPage />)

    const input = await screen.findByTestId('subject-identifier-value')
    fireEvent.change(input, { target: { value: 'nobody@example.com' } })
    fireEvent.click(screen.getByTestId('subject-dry-run-button'))

    const emptyState = await screen.findByTestId('subject-empty-state')
    expect(emptyState.textContent).toContain('No enabled module holds data for this identifier')
    expect(screen.queryByTestId('subject-export-button')).toBeNull()
  })

  it.each([0, 1])('shows an incomplete lookup and allows retry with %i matches', async (matchCount) => {
    const subjects = matchCount === 0 ? [] : [{
      id: 'person-1',
      kind: 'customers:person',
      maskedLabel: 'A***',
      matchedBy: [{ kind: 'email', moduleId: 'customers' }],
      defaultSelected: true,
    }]
    const resolveLookup = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        result: {
          subjects,
          unmatchedKinds: [],
          scanIncomplete: true,
          lookupFailures: [{ classId: 'auth.user', moduleId: 'auth' }],
        },
      })
      .mockResolvedValue({
        ok: true,
        result: { subjects: [], unmatchedKinds: ['email'], scanIncomplete: false, lookupFailures: [] },
      })
    ;(apiCall as jest.Mock).mockImplementation((url: string) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, result: DEFAULT_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') return Promise.resolve({ ok: true, result: DEFAULT_KINDS })
      if (url === '/api/data_exit/subjects/resolve') return resolveLookup()
      return Promise.resolve({
        ok: true,
        result: { classes: [], totals: { records: 0, files: 0, bytes: 0 }, notCovered: [] },
      })
    })

    renderWithProviders(<GdprSubjectExportPage />)
    const input = await screen.findByTestId('subject-identifier-value')
    fireEvent.change(input, { target: { value: 'anna@example.com' } })
    const dryRun = screen.getByTestId('subject-dry-run-button') as HTMLButtonElement
    fireEvent.click(dryRun)

    expect(await screen.findByTestId('subject-lookup-incomplete')).toBeTruthy()
    expect(screen.queryByTestId('subject-empty-state')).toBeNull()
    expect(Boolean(screen.queryByTestId('subject-matched-people'))).toBe(matchCount === 1)
    await waitFor(() => expect(dryRun.disabled).toBe(false))
    fireEvent.click(dryRun)

    expect(await screen.findByTestId('subject-empty-state')).toBeTruthy()
    expect(screen.queryByTestId('subject-lookup-incomplete')).toBeNull()
    expect(resolveLookup).toHaveBeenCalledTimes(2)
  })

  it('uses Polish plural rules for 0, 1, 2, and 5 selected people and disables export at 0 records (#12008, #12007)', async () => {
    const fiveSubjects = Array.from({ length: 5 }, (_, idx) => ({
      kind: 'customers:person',
      id: `person-${idx + 1}`,
      maskedLabel: `Person ${idx + 1}`,
      matchedBy: [{ kind: 'email', moduleId: 'customers' }],
      defaultSelected: true,
    }))

    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: { body?: string }) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: DEFAULT_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') {
        return Promise.resolve({ ok: true, status: 200, result: DEFAULT_KINDS })
      }
      if (url === '/api/data_exit/subjects/resolve') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: { subjects: fiveSubjects, unmatchedKinds: [], scanIncomplete: false },
        })
      }
      if (url === '/api/data_exit/subjects/estimate') {
        const body = JSON.parse(init?.body ?? '{}') as { subjects: Array<{ id: string }> }
        const onlyLast = body.subjects.length === 1 && body.subjects[0].id === 'person-5'
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            classes: onlyLast
              ? []
              : [
                  {
                    classId: 'customers.people',
                    moduleId: 'customers',
                    sections: [{ key: 'person', records: body.subjects.length }],
                    records: body.subjects.length,
                    files: 0,
                    bytes: 0,
                    method: 'count',
                    capped: false,
                    status: 'ok',
                  },
                ],
            totals: { records: onlyLast ? 0 : body.subjects.length, files: 0, bytes: 0 },
            notCovered: [],
          },
        })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<GdprSubjectExportPage />, { locale: 'pl', dict: plDict })

    const input = await screen.findByTestId('subject-identifier-value')
    fireEvent.change(input, { target: { value: 'anna@example.com' } })
    fireEvent.click(screen.getByTestId('subject-dry-run-button'))

    const exportButton = (await screen.findByTestId('subject-export-button')) as HTMLButtonElement
    await waitFor(() => expect(exportButton.textContent).toBe('Eksportuj 5 osób'))
    expect(exportButton.disabled).toBe(false)

    const checkboxes = screen.getAllByRole('checkbox')
    // Uncheck 3 -> 2 selected ("few" -> "osoby")
    fireEvent.click(checkboxes[0])
    fireEvent.click(checkboxes[1])
    fireEvent.click(checkboxes[2])
    await waitFor(() => expect(exportButton.textContent).toBe('Eksportuj 2 osoby'))

    // Uncheck 1 more -> 1 selected (only person-5 left, whose dry run returns 0 records -> button disabled)
    fireEvent.click(checkboxes[3])
    await waitFor(() => expect(exportButton.textContent).toBe('Eksportuj 1 osobę'))
    await waitFor(() => expect(exportButton.disabled).toBe(true))

    // Uncheck last -> 0 selected ("many" -> "0 osób", disabled)
    fireEvent.click(checkboxes[4])
    await waitFor(() => expect(exportButton.textContent).toBe('Eksportuj 0 osób'))
    expect(exportButton.disabled).toBe(true)
  })

  it('validates archive password when encryption is enabled and omits password from guard payload', async () => {
    const postedBodies: Array<Record<string, unknown>> = []
    ;(apiCall as jest.Mock).mockImplementation((url: string, init?: { body?: string }) => {
      if (url === '/api/data_exit/options') return Promise.resolve({ ok: true, status: 200, result: DEFAULT_OPTIONS })
      if (url === '/api/data_exit/subjects/identifier-kinds') {
        return Promise.resolve({ ok: true, status: 200, result: DEFAULT_KINDS })
      }
      if (url === '/api/data_exit/subjects/resolve') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            subjects: [
              {
                kind: 'customers:person',
                id: 'person-1',
                maskedLabel: 'Anna K. (a***@example.com)',
                matchedBy: [{ kind: 'email', moduleId: 'customers' }],
                defaultSelected: true,
              },
            ],
            unmatchedKinds: [],
            scanIncomplete: false,
          },
        })
      }
      if (url === '/api/data_exit/subjects/estimate') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            classes: [
              {
                classId: 'customers.people',
                moduleId: 'customers',
                sections: [{ key: 'person', records: 1 }],
                records: 1,
                files: 0,
                bytes: 200,
                method: 'count',
                capped: false,
                status: 'ok',
              },
            ],
            totals: { records: 1, files: 0, bytes: 200 },
            notCovered: [],
          },
        })
      }
      if (url === '/api/data_exit/runs') {
        postedBodies.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>)
        return Promise.resolve({ ok: true, status: 202, result: { runId: 'run-enc-99', status: 'queued' } })
      }
      return Promise.resolve({ ok: false, status: 404, result: null })
    })

    renderWithProviders(<GdprSubjectExportPage />)

    fireEvent.change(await screen.findByTestId('subject-identifier-value'), {
      target: { value: 'anna@example.com' },
    })
    fireEvent.click(screen.getByTestId('subject-dry-run-button'))

    const exportButton = (await screen.findByTestId('subject-export-button')) as HTMLButtonElement
    await waitFor(() => expect(exportButton.disabled).toBe(false))

    fireEvent.click(screen.getByTestId('archive-encrypt-toggle'))
    fireEvent.change(screen.getByTestId('archive-password-input'), { target: { value: 'short' } })
    fireEvent.change(screen.getByTestId('archive-password-confirm'), { target: { value: 'mismatch' } })
    fireEvent.click(exportButton)

    expect(await screen.findByText('Use at least 8 characters.')).toBeTruthy()
    expect(screen.getByText('Passwords do not match.')).toBeTruthy()
    expect(postedBodies).toHaveLength(0)

    const validPassword = 'Secure-Archive-Password-2026!'
    fireEvent.change(screen.getByTestId('archive-password-input'), { target: { value: validPassword } })
    fireEvent.change(screen.getByTestId('archive-password-confirm'), { target: { value: validPassword } })
    fireEvent.click(exportButton)

    await waitFor(() => expect(postedBodies).toHaveLength(1))
    expect(postedBodies[0].archivePassword).toBe(validPassword)
    expect(mockTriggerEvent).toHaveBeenCalled()
    expect(JSON.stringify(mockTriggerEvent.mock.calls)).not.toContain(validPassword)
    expect(mockPush).toHaveBeenCalledWith('/backend/config/data-exit/run-enc-99')
  })
})
