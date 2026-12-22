/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { calendarEventTypes } from '../../../calendar-event-types'
import translations from '../../../i18n/en.json'
import { CalendarEventEditor } from '../CalendarEventEditor'
import { buildCalendarItem } from './fixtures'

const confirmMock = jest.fn()
const resolveRelatedMock = jest.fn()
const resolveDealMock = jest.fn()
const resolveAssigneeMock = jest.fn()
const overlapWarning = jest.fn<string | null, []>()
const staffAvailability = jest.fn()
const triggerEventMock = jest.fn(async (_event: string, data: unknown) => ({ ok: true, data }))
const catalog = calendarEventTypes.map((definition) => ({ ...definition, selectable: true, historical: false }))
let activeOrgId = 'org-1'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/backend/calendar',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useCurrentOrganization: () => ({ id: activeOrgId }) }))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: triggerEventMock }),
}))
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))
jest.mock('../editor/useEventTypeCatalog', () => ({
  ...jest.requireActual('../editor/useEventTypeCatalog'),
  useEventTypeCatalog: () => ({ status: 'ready', items: catalog, retry: jest.fn() }),
}))
jest.mock('../editor/useCalendarCustomFields', () => ({
  ...jest.requireActual('../editor/useCalendarCustomFields'),
  useCalendarCustomFields: () => ({ status: 'ready', fields: [], definitions: [] }),
}))
jest.mock('../editor/hooks', () => ({
  ...jest.requireActual('../editor/hooks'),
  useConflictProbe: () => overlapWarning(),
}))
jest.mock('../useStaffAvailability', () => ({ useStaffAvailability: (...args: unknown[]) => staffAvailability(...args) }))
jest.mock('../editor/lookups', () => ({
  fetchRelatedEntityById: (...args: unknown[]) => resolveRelatedMock(...args),
  fetchDealById: (...args: unknown[]) => resolveDealMock(...args),
  findStaffMemberName: (...args: unknown[]) => resolveAssigneeMock(...args),
}))
jest.mock('../editor/EventTypePanel', () => ({ EventTypePanel: () => null }))
jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <>{children}</> : null,
  DialogContent: ({ children, onKeyDown }: { children: React.ReactNode; onKeyDown: React.KeyboardEventHandler }) =>
    <div role="dialog" onKeyDown={onKeyDown}>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

type ResolvedPerson = { id: string; kind: 'person'; label: string }

function pendingLookup<Result = ResolvedPerson>() {
  let resolve: (result: Result) => void = () => {}
  const promise = new Promise<Result>((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

function editor(item = buildCalendarItem({ entityId: 'person-1' }), onOpenChange = jest.fn()) {
  return <CalendarEventEditor open mode="edit" item={item} onOpenChange={onOpenChange} onSaved={() => {}} />
}

beforeEach(() => {
  confirmMock.mockReset().mockResolvedValue(false)
  resolveRelatedMock.mockReset().mockResolvedValue(null)
  resolveDealMock.mockReset().mockResolvedValue(null)
  resolveAssigneeMock.mockReset().mockResolvedValue(null)
  overlapWarning.mockReset().mockReturnValue(null)
  staffAvailability.mockReset().mockReturnValue(new Map())
  triggerEventMock.mockClear()
  activeOrgId = 'org-1'
})

it('starts all missing labels once and only replaces the changed assignee lookup', async () => {
  const related = pendingLookup()
  const deal = pendingLookup<{ id: string; label: string }>()
  resolveRelatedMock.mockReturnValue(related.promise)
  resolveDealMock.mockReturnValue(deal.promise)
  resolveAssigneeMock.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce('New assignee')
  const item = buildCalendarItem({ entityId: 'person-1', dealId: 'deal-1', ownerUserId: 'first' })
  const rendered = renderWithProviders(editor(item), { dict: translations })
  expect(resolveRelatedMock).toHaveBeenCalledTimes(1)
  expect(resolveDealMock).toHaveBeenCalledTimes(1)
  expect(resolveAssigneeMock).toHaveBeenCalledTimes(1)
  const firstSignal = resolveAssigneeMock.mock.calls[0][1] as AbortSignal

  await act(async () => { related.resolve({ id: 'person-1', kind: 'person', label: 'Customer' }) })
  rendered.rerender(editor({ ...item, ownerUserId: 'second' }))
  expect(firstSignal.aborted).toBe(true)
  expect(resolveAssigneeMock).toHaveBeenLastCalledWith('second', expect.any(AbortSignal), 'org-1')
  await act(async () => { deal.resolve({ id: 'deal-1', label: 'Linked deal' }) })
  expect(resolveRelatedMock).toHaveBeenCalledTimes(1)
  expect(resolveDealMock).toHaveBeenCalledTimes(1)
  expect(resolveAssigneeMock).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Customer')).toBeInTheDocument()
})

it('keeps the unknown entity fallback when its lookup fails independently', async () => {
  resolveRelatedMock.mockRejectedValue(new Error('lookup failed'))
  resolveDealMock.mockResolvedValue({ id: 'deal-1', label: 'Linked deal' })
  const item = buildCalendarItem({ entityId: 'person-1', dealId: 'deal-1' })
  renderWithProviders(editor(item), { dict: translations })
  await screen.findByText('Deal: Linked deal')
  expect(screen.getByText('person-1')).toBeInTheDocument()
  expect(resolveDealMock).toHaveBeenCalledTimes(1)
  expect(resolveRelatedMock).toHaveBeenCalledTimes(1)
})

it('keeps an untouched edit pristine when its related record label resolves late, so Escape closes it', async () => {
  const lookup = pendingLookup()
  resolveRelatedMock.mockReturnValue(lookup.promise)
  const onOpenChange = jest.fn()
  renderWithProviders(editor(undefined, onOpenChange), { dict: translations })
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Quarterly review'))
  await act(async () => { lookup.resolve({ id: 'person-1', kind: 'person', label: 'Alice Customer' }) })
  await screen.findByText('Alice Customer')
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  expect(confirmMock).not.toHaveBeenCalled()
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it('preserves an actual title edit while the lookup resolves and still asks before discarding it', async () => {
  const lookup = pendingLookup()
  resolveRelatedMock.mockReturnValue(lookup.promise)
  const onOpenChange = jest.fn()
  renderWithProviders(editor(undefined, onOpenChange), { dict: translations })
  const title = screen.getByRole('textbox', { name: 'Title' })
  await act(async () => { fireEvent.change(title, { target: { value: 'My unsaved draft' } }) })
  await act(async () => { lookup.resolve({ id: 'person-1', kind: 'person', label: 'Alice Customer' }) })
  await screen.findByText('Alice Customer')
  expect(title).toHaveValue('My unsaved draft')
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  expect(confirmMock).toHaveBeenCalledTimes(1)
  expect(onOpenChange).not.toHaveBeenCalled()
})

it('keeps a user-cleared related record cleared when the original label lookup resolves', async () => {
  const lookup = pendingLookup()
  resolveRelatedMock.mockReturnValue(lookup.promise)
  const onOpenChange = jest.fn()
  renderWithProviders(editor(undefined, onOpenChange), { dict: translations })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear related record' })) })
  await act(async () => { lookup.resolve({ id: 'person-1', kind: 'person', label: 'Alice Customer' }) })
  expect(screen.queryByText('Alice Customer')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Clear related record' })).not.toBeInTheDocument()
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  expect(confirmMock).toHaveBeenCalledTimes(1)
  expect(onOpenChange).not.toHaveBeenCalled()
})

it('does not apply a stale label response after switching the edited record', async () => {
  const firstLookup = pendingLookup()
  const secondLookup = pendingLookup()
  resolveRelatedMock.mockImplementation((id: string) => id === 'person-1' ? firstLookup.promise : secondLookup.promise)
  const onOpenChange = jest.fn()
  const rendered = renderWithProviders(editor(undefined, onOpenChange), { dict: translations })
  rendered.rerender(editor(buildCalendarItem({ id: 'item-2', title: 'Second record', entityId: 'person-2' }), onOpenChange))
  await act(async () => { firstLookup.resolve({ id: 'person-1', kind: 'person', label: 'First Customer' }) })
  await act(async () => { secondLookup.resolve({ id: 'person-2', kind: 'person', label: 'Second Customer' }) })
  await screen.findByText('Second Customer')
  expect(screen.queryByText('First Customer')).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Second record')
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  expect(confirmMock).not.toHaveBeenCalled()
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it('resolves a changed related identity on the same record without reusing the previous label', async () => {
  const firstLookup = pendingLookup()
  const secondLookup = pendingLookup()
  resolveRelatedMock.mockImplementation((id: string) => id === 'person-1' ? firstLookup.promise : secondLookup.promise)
  const onOpenChange = jest.fn()
  const rendered = renderWithProviders(editor(undefined, onOpenChange), { dict: translations })
  await act(async () => { firstLookup.resolve({ id: 'person-1', kind: 'person', label: 'Previous Customer' }) })
  await screen.findByText('Previous Customer')
  rendered.rerender(editor(buildCalendarItem({ entityId: 'person-2' }), onOpenChange))
  expect(screen.queryByText('Previous Customer')).not.toBeInTheDocument()
  await act(async () => { secondLookup.resolve({ id: 'person-2', kind: 'person', label: 'Current Customer' }) })
  await screen.findByText('Current Customer')
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  expect(confirmMock).not.toHaveBeenCalled()
  expect(onOpenChange).toHaveBeenCalledWith(false)
})

it('drops resolved labels and rejects a stale lookup when the organization changes', async () => {
  const firstLookup = pendingLookup()
  const secondLookup = pendingLookup()
  const thirdLookup = pendingLookup()
  resolveRelatedMock.mockImplementation(() => activeOrgId === 'org-1'
    ? firstLookup.promise
    : activeOrgId === 'org-2' ? secondLookup.promise : thirdLookup.promise)
  const onOpenChange = jest.fn()
  const item = buildCalendarItem({ entityId: 'person-1' })
  const rendered = renderWithProviders(editor(item, onOpenChange), { dict: translations })
  await act(async () => { firstLookup.resolve({ id: 'person-1', kind: 'person', label: 'First organization label' }) })
  await screen.findByText('First organization label')
  activeOrgId = 'org-2'
  rendered.rerender(editor(item, onOpenChange))
  expect(screen.queryByText('First organization label')).not.toBeInTheDocument()
  activeOrgId = 'org-3'
  rendered.rerender(editor(item, onOpenChange))
  await act(async () => { secondLookup.resolve({ id: 'person-1', kind: 'person', label: 'Stale organization label' }) })
  await act(async () => { thirdLookup.resolve({ id: 'person-1', kind: 'person', label: 'Current organization label' }) })
  await screen.findByText('Current organization label')
  expect(screen.queryByText('Stale organization label')).not.toBeInTheDocument()
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  expect(confirmMock).not.toHaveBeenCalled()
  expect(onOpenChange).toHaveBeenCalledWith(false)
})


it('adds a Staff warning to the existing overlap alert without disabling save', async () => {
  const organizationId = 'a9f03a91-8db8-4328-be75-5fda5ae8e643'
  const userId = '4faecbdc-e480-4195-a80e-694c98872801'
  const customerId = 'd2602511-06cb-40eb-a1b1-58be93b49496'
  const item = buildCalendarItem({
    raw: { id: 'item-1', interactionType: 'meeting', status: 'planned', timezone: 'UTC', organizationId },
    start: new Date('2026-08-10T12:00:00Z'),
    end: new Date('2026-08-10T13:00:00Z'),
    participants: [
      { userId, name: 'Jamie Staff' },
      { userId: customerId, name: 'Taylor Customer', status: 'customer' },
      { email: 'guest@example.org', name: 'External Guest' },
    ],
  })
  overlapWarning.mockReturnValue('Overlaps with: Team meeting')
  staffAvailability.mockReturnValue(new Map([[
    `${organizationId}:${userId}`,
    [{ start: Date.parse('2026-08-10T11:30:00Z'), end: Date.parse('2026-08-10T12:30:00Z'), kind: 'leave' }],
  ]]))
  const { rerender } = renderWithProviders(editor(item), { dict: translations })
  const leaveWarning = await screen.findByText('Jamie Staff is on leave')
  expect(leaveWarning.closest('[role="alert"]')).toBe(screen.getByText('Overlaps with: Team meeting').closest('[role="alert"]'))
  expect(screen.getByRole('button', { name: 'Save event' })).toBeEnabled()
  expect(staffAvailability).toHaveBeenCalledWith(expect.objectContaining({
    organizationId,
    userIds: [userId],
    range: { from: new Date('2026-08-10T12:00:00Z'), to: new Date('2026-08-10T13:00:00Z') },
  }))

  staffAvailability.mockReturnValue(new Map())
  rerender(editor(item))
  expect(screen.queryByText('Jamie Staff is on leave')).not.toBeInTheDocument()
  expect(screen.getByText('Overlaps with: Team meeting')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Save event' })).toBeEnabled()
})
