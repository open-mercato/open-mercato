/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ProjectTeamDrawer } from '../ProjectTeamDrawer'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { createCrud, deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { resolveDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/resolve'
import { setClientDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-store'
import { todayInZone } from '@open-mercato/ui/primitives/date-format'

const mockConfirm = jest.fn(async () => true)
const mockRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (
    params[key] === undefined ? match : String(params[key])
  ))
}

const mockTranslate = (
  key: string,
  fallbackOrParams?: string | Record<string, string | number>,
  params?: Record<string, string | number>,
): string => {
  if (typeof fallbackOrParams === 'string') return interpolate(fallbackOrParams, params)
  return interpolate(key, fallbackOrParams)
}

let mockTranslator = mockTranslate

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslator,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'user-tl',
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: mockRunMutation,
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (_headers: unknown, run: () => Promise<unknown>) => run()),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(async () => ({ ok: true, result: { id: 'created' } })),
  updateCrud: jest.fn(async () => ({ ok: true, result: { id: 'updated' } })),
  deleteCrud: jest.fn(async () => ({ ok: true, result: { ok: true } })),
}))

const mockFlash = flash as jest.MockedFunction<typeof flash>
const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const mockCreateCrud = createCrud as jest.MockedFunction<typeof createCrud>
const mockUpdateCrud = updateCrud as jest.MockedFunction<typeof updateCrud>
const mockDeleteCrud = deleteCrud as jest.MockedFunction<typeof deleteCrud>

const PROJECT_ID = 'project-1'

const memberships = [
  {
    id: 'membership-anna',
    staff_member_id: 'anna',
    role: null,
    status: 'active',
    assigned_start_date: '2026-01-05',
    assigned_end_date: null,
  },
  {
    id: 'membership-paulina',
    staff_member_id: 'paulina',
    role: null,
    status: 'active',
    assigned_start_date: '2026-01-05',
    assigned_end_date: '2026-01-31',
  },
  {
    id: 'membership-marek',
    staff_member_id: 'marek',
    role: null,
    status: 'active',
    assigned_start_date: '2026-01-05',
    assigned_end_date: null,
  },
]

const directory = [
  { id: 'anna', display_name: 'Anna Nowak', user_id: 'user-anna' },
  { id: 'paulina', display_name: 'Paulina Zych', user_id: 'user-paulina' },
  { id: 'marek', display_name: 'Marek Wójcik', user_id: 'user-tl' },
  { id: 'tomasz', display_name: 'Tomasz Iwan', user_id: 'user-tomasz' },
]

const entries = [
  { id: 'entry-1', staff_member_id: 'anna', duration_minutes: 4700 },
  { id: 'entry-2', staff_member_id: 'paulina', duration_minutes: 735 },
]

function installApiRoutes() {
  mockApiCall.mockImplementation(async (url: string) => {
    if (url.includes('/employees')) return { ok: true, result: { items: memberships } } as never
    if (url.includes('/team-members/self')) {
      return {
        ok: true,
        result: { member: { id: 'marek', displayName: 'Marek Wójcik', userId: 'user-tl' } },
      } as never
    }
    if (url.includes('/timesheets/settings')) {
      return { ok: true, result: { access: { assignmentGraceDays: 14 } } } as never
    }
    if (url.includes('/team-members?')) {
      return { ok: true, result: { items: directory, total: directory.length } } as never
    }
    if (url.includes('/time-entries?')) {
      return { ok: true, result: { items: entries, total: entries.length } } as never
    }
    return { ok: true, result: {} } as never
  })
}

function renderDrawer(overrides: Partial<React.ComponentProps<typeof ProjectTeamDrawer>> = {}) {
  return render(
    <ProjectTeamDrawer
      projectId={PROJECT_ID}
      projectName="Nordvik — migracja B2B"
      open
      onOpenChange={jest.fn()}
      onSaved={jest.fn()}
      {...overrides}
    />,
  )
}

describe('ProjectTeamDrawer', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockTranslator = mockTranslate
    mockConfirm.mockResolvedValue(true)
    mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
    installApiRoutes()
  })

  it('renders the assigned group with per-member hours logged in this project', async () => {
    renderDrawer()
    expect(await screen.findByText('Anna Nowak')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText('Team Member, 78:20 in this project')).toBeInTheDocument()
    })
    expect(screen.getByText('Assigned (3)')).toBeInTheDocument()
    expect(screen.getByText('Tomasz Iwan')).toBeInTheDocument()
  })

  it('locks the Team Leader row instead of letting it be unchecked', async () => {
    renderDrawer()
    const leaderCheckbox = await screen.findByRole('checkbox', { name: /Assign Marek Wójcik/ })
    expect(leaderCheckbox).toBeDisabled()
    expect(leaderCheckbox).toBeChecked()
    expect(screen.getByText('always')).toBeInTheDocument()
    expect(screen.getByText('Team Leader, access from role')).toBeInTheDocument()
  })

  it('marks an assignment whose window has expired', async () => {
    renderDrawer()
    expect(await screen.findByText('expired 2026-01-31')).toBeInTheDocument()
    expect(
      screen.getByText('The assignment expired — this person no longer has access to the project.'),
    ).toBeInTheDocument()
  })

  it('asks for confirmation naming the logged hours before unchecking someone', async () => {
    renderDrawer()
    const annaCheckbox = await screen.findByRole('checkbox', { name: /Assign Anna Nowak/ })
    await waitFor(() => {
      expect(screen.getByText('Team Member, 78:20 in this project')).toBeInTheDocument()
    })
    fireEvent.click(annaCheckbox)
    await waitFor(() => {
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'Anna Nowak has 78:20 in this project — revoke access?',
          variant: 'destructive',
        }),
      )
    })
  })

  it('keeps the row checked when the removal confirmation is declined', async () => {
    mockConfirm.mockResolvedValue(false)
    renderDrawer()
    const annaCheckbox = await screen.findByRole('checkbox', { name: /Assign Anna Nowak/ })
    await waitFor(() => {
      expect(screen.getByText('Team Member, 78:20 in this project')).toBeInTheDocument()
    })
    fireEvent.click(annaCheckbox)
    await waitFor(() => { expect(mockConfirm).toHaveBeenCalled() })
    expect(annaCheckbox).toBeChecked()
  })

  it('preserves and saves a pending assignment when the translator changes', async () => {
    const onOpenChange = jest.fn()
    const onSaved = jest.fn()
    const view = renderDrawer({ onOpenChange, onSaved })
    fireEvent.click(await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ }))
    expect(await screen.findByText('1 change to save')).toBeInTheDocument()

    mockTranslator = (...args: Parameters<typeof mockTranslate>) => mockTranslate(...args)
    await act(async () => {
      view.rerender(
        <ProjectTeamDrawer
          projectId={PROJECT_ID}
          projectName="Nordvik — migracja B2B"
          open
          onOpenChange={onOpenChange}
          onSaved={onSaved}
        />,
      )
    })

    expect(screen.getByRole('checkbox', { name: /Assign Tomasz Iwan/ })).toBeChecked()
    expect(screen.getByText('1 change to save')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(mockCreateCrud).toHaveBeenCalledWith(
        `staff/timesheets/time-projects/${PROJECT_ID}/employees`,
        expect.objectContaining({ staffMemberId: 'tomasz', timeProjectId: PROJECT_ID }),
        expect.anything(),
      )
    })
    await waitFor(() => { expect(onSaved).toHaveBeenCalled() })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('saves additions and removals through the guarded mutation', async () => {
    const onOpenChange = jest.fn()
    const onSaved = jest.fn()
    renderDrawer({ onOpenChange, onSaved })

    const tomaszCheckbox = await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ })
    fireEvent.click(tomaszCheckbox)
    await waitFor(() => { expect(screen.getByText('being added')).toBeInTheDocument() })

    const paulinaCheckbox = screen.getByRole('checkbox', { name: /Assign Paulina Zych/ })
    fireEvent.click(paulinaCheckbox)
    await waitFor(() => { expect(screen.getByText('being removed')).toBeInTheDocument() })

    expect(screen.getByText('2 changes to save')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => { expect(mockRunMutation).toHaveBeenCalledTimes(1) })
    expect(mockCreateCrud).toHaveBeenCalledWith(
      `staff/timesheets/time-projects/${PROJECT_ID}/employees`,
      expect.objectContaining({ staffMemberId: 'tomasz', timeProjectId: PROJECT_ID }),
      expect.anything(),
    )
    expect(mockDeleteCrud).toHaveBeenCalledWith(
      `staff/timesheets/time-projects/${PROJECT_ID}/employees`,
      'membership-paulina',
      expect.anything(),
    )
    await waitFor(() => { expect(onSaved).toHaveBeenCalled() })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('starts a new assignment on the browser day, not the configured zone day', async () => {
    const now = new Date('2026-07-20T22:30:00.000Z')
    const browserDay = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('-')
    const configuredZone = browserDay === '2026-07-20' ? 'Asia/Tokyo' : 'Pacific/Honolulu'
    const noEnv = { locale: null, dateFormat: null, dateTimeFormat: null, timeFormat: null, timeZone: null, firstDayOfWeek: null }
    jest.useFakeTimers({ now, doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'queueMicrotask', 'nextTick'] })
    setClientDateLocaleSettings(resolveDateLocaleSettings({ tenant: { timeZone: configuredZone }, env: noEnv }))
    try {
      expect(todayInZone(configuredZone, now)).not.toBe(browserDay)
      renderDrawer()

      fireEvent.click(await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ }))
      await waitFor(() => { expect(screen.getByText('being added')).toBeInTheDocument() })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))

      await waitFor(() => { expect(mockCreateCrud).toHaveBeenCalled() })
      expect(mockCreateCrud).toHaveBeenCalledWith(
        `staff/timesheets/time-projects/${PROJECT_ID}/employees`,
        expect.objectContaining({ staffMemberId: 'tomasz', assignedStartDate: browserDay }),
        expect.anything(),
      )
    } finally {
      jest.useRealTimers()
      setClientDateLocaleSettings(null)
    }
  })

  // T2.12: re-dating updates the membership row in place. The create+delete pair
  // it replaced was functionally correct but wrote "member removed, member added"
  // into the audit trail — a history that misstates what happened.
  it('re-dates an assignment with a single update and saves on Cmd+Enter', async () => {
    renderDrawer()
    const endDateInput = await screen.findByLabelText('Assignment end', { selector: '#team-end-date-anna' })
    fireEvent.change(endDateInput, { target: { value: '2026-12-31' } })

    await waitFor(() => { expect(screen.getByText('1 change to save')).toBeInTheDocument() })
    expect(mockConfirm).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true })

    await waitFor(() => { expect(mockUpdateCrud).toHaveBeenCalled() })
    expect(mockUpdateCrud).toHaveBeenCalledTimes(1)
    expect(mockUpdateCrud).toHaveBeenCalledWith(
      `staff/timesheets/time-projects/${PROJECT_ID}/employees`,
      { id: 'membership-anna', assignedEndDate: '2026-12-31' },
      expect.anything(),
    )
    // No replacement row, no unassign — the row keeps its identity.
    expect(mockCreateCrud).not.toHaveBeenCalled()
    expect(mockDeleteCrud).not.toHaveBeenCalled()
  })

  it('clears an assignment end date through the same update path', async () => {
    renderDrawer()
    const endDateInput = await screen.findByLabelText('Assignment end', { selector: '#team-end-date-paulina' })
    fireEvent.change(endDateInput, { target: { value: '' } })

    await waitFor(() => { expect(screen.getByText('1 change to save')).toBeInTheDocument() })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => { expect(mockUpdateCrud).toHaveBeenCalled() })
    expect(mockUpdateCrud).toHaveBeenCalledWith(
      `staff/timesheets/time-projects/${PROJECT_ID}/employees`,
      { id: 'membership-paulina', assignedEndDate: null },
      expect.anything(),
    )
    expect(mockDeleteCrud).not.toHaveBeenCalled()
  })

  /**
   * The drawer writes nothing until Save, so the footer's change count is the
   * only record that the batch exists. Every way out of the drawer has to ask
   * before throwing it away.
   */
  describe('unsaved changes', () => {
    async function stageOneChange() {
      const tomaszCheckbox = await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ })
      fireEvent.click(tomaszCheckbox)
      await waitFor(() => { expect(screen.getByText('1 change to save')).toBeInTheDocument() })
    }

    it('asks before discarding staged changes and keeps them when declined', async () => {
      const onOpenChange = jest.fn()
      renderDrawer({ onOpenChange })
      await stageOneChange()
      mockConfirm.mockResolvedValue(false)

      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

      await waitFor(() => {
        expect(mockConfirm).toHaveBeenCalledWith(
          expect.objectContaining({ variant: 'destructive' }),
        )
      })
      expect(onOpenChange).not.toHaveBeenCalled()
      expect(screen.getByText('1 change to save')).toBeInTheDocument()
    })

    it('closes once the discard is confirmed', async () => {
      const onOpenChange = jest.fn()
      renderDrawer({ onOpenChange })
      await stageOneChange()

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      await waitFor(() => { expect(onOpenChange).toHaveBeenCalledWith(false) })
      expect(mockConfirm).toHaveBeenCalled()
    })

    it('closes without a prompt when nothing is staged', async () => {
      const onOpenChange = jest.fn()
      renderDrawer({ onOpenChange })
      await screen.findByText('Anna Nowak')

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      await waitFor(() => { expect(onOpenChange).toHaveBeenCalledWith(false) })
      expect(mockConfirm).not.toHaveBeenCalled()
    })
  })

  /**
   * C6 — the save loop is sequential and not transactional, so a failure
   * part-way through leaves the writes that already landed committed. The
   * drawer must not keep showing the optimistic snapshot it staged.
   */
  it('reloads the team before reporting a mid-batch failure', async () => {
    const onOpenChange = jest.fn()
    const onSaved = jest.fn()
    renderDrawer({ onOpenChange, onSaved })

    const tomaszCheckbox = await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ })
    fireEvent.click(tomaszCheckbox)
    await waitFor(() => { expect(screen.getByText('being added')).toBeInTheDocument() })
    const paulinaCheckbox = screen.getByRole('checkbox', { name: /Assign Paulina Zych/ })
    fireEvent.click(paulinaCheckbox)
    await waitFor(() => { expect(screen.getByText('being removed')).toBeInTheDocument() })

    const employeeReadsBefore = mockApiCall.mock.calls.filter(([url]) =>
      String(url).includes('/employees'),
    ).length
    // The addition lands, the removal does not: the team is now half-applied.
    mockDeleteCrud.mockRejectedValueOnce(new Error('Membership already removed'))

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => { expect(mockCreateCrud).toHaveBeenCalled() })
    await waitFor(() => {
      const employeeReadsAfter = mockApiCall.mock.calls.filter(([url]) =>
        String(url).includes('/employees'),
      ).length
      expect(employeeReadsAfter).toBeGreaterThan(employeeReadsBefore)
    })

    expect(mockFlash).toHaveBeenCalledWith(
      expect.stringContaining('Membership already removed'),
      'error',
    )
    expect(mockFlash).toHaveBeenCalledWith(
      expect.stringContaining('reloaded from the server'),
      'error',
    )
    expect(onSaved).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    // The staged batch is gone — what is on screen is what the server holds.
    await waitFor(() => { expect(screen.getByText('No changes')).toBeInTheDocument() })
  })

  it('keeps a declined requester unchecked when search refreshes the directory', async () => {
    renderDrawer({ preselectUserId: 'user-tomasz' })
    const requester = await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ })
    await waitFor(() => expect(requester).toBeChecked())
    fireEvent.click(requester)
    fireEvent.change(screen.getByPlaceholderText(/Search for a person/), { target: { value: 'Tomasz' } })
    await waitFor(() => expect(mockApiCall.mock.calls.some(([url]) => String(url).includes('search=Tomasz'))).toBe(true))
    expect(screen.getByRole('checkbox', { name: /Assign Tomasz Iwan/ })).not.toBeChecked()
  })

  it('pre-selects the requester from an access-request deep link', async () => {
    renderDrawer({ preselectUserId: 'user-tomasz' })
    const tomaszCheckbox = await screen.findByRole('checkbox', { name: /Assign Tomasz Iwan/ })
    await waitFor(() => { expect(tomaszCheckbox).toBeChecked() })
    expect(screen.getByText('being added')).toBeInTheDocument()
  })
})
