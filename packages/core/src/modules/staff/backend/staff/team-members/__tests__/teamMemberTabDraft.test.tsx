/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import StaffTeamMemberDetailPage from '../[id]/page'

const pushMock = jest.fn()
const confirmMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()
const updateCrudMock = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/staff/team-members/member-1',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ spotId, context }: { spotId: string; context: { recordId?: string } }) =>
    spotId === 'crud-form:staff.staff_team_member:header' ? <span data-testid="member-header">{context.recordId}</span> : null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: jest.fn(async () => ({ ok: true })) }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: { staff: { staff_team_member: 'staff:staff_team_member' } },
}), { virtual: true })

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  apiCall: async () => ({ ok: true, result: { items: [] } }),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/crud'),
  updateCrud: (...args: unknown[]) => updateCrudMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [], metadata: {} }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldDefs'),
  fetchCustomFieldDefs: async () => [],
}))

jest.mock('@open-mercato/ui/backend/inputs/MarkdownField', () => ({ __esModule: true, default: () => null }))
jest.mock('@open-mercato/ui/backend/version-history/VersionHistoryAction', () => ({ VersionHistoryAction: () => null }))
jest.mock('@open-mercato/core/modules/dictionaries/components/AppearanceSelector', () => ({ AppearanceSelector: () => null }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/detail'),
  NotesSection: () => null,
  ActivitiesSection: () => null,
  AddressesSection: () => null,
  TagsSection: () => null,
  AttachmentsSection: () => null,
}))
jest.mock('@open-mercato/core/modules/staff/components/MemberAvailabilityRulesEditor', () => ({
  MemberAvailabilityRulesEditor: () => <div>Availability panel</div>,
}))
jest.mock('@open-mercato/core/modules/staff/components/detail/JobHistorySection', () => ({
  JobHistorySection: () => <div>Job history panel</div>,
}))
jest.mock('@open-mercato/core/modules/staff/components/detail/dictionaries', () => ({
  loadStaffDictionary: async () => ({ entries: [] }),
  createStaffDictionaryEntry: async () => null,
}))
jest.mock('@open-mercato/ui/backend/messages', () => ({
  SendObjectMessageDialog: () => null,
}))

describe('StaffTeamMemberDetailPage panel switching (UI-02)', () => {
  beforeEach(() => {
    pushMock.mockReset()
    confirmMock.mockReset()
    updateCrudMock.mockReset()
    readApiResultOrThrowMock.mockReset().mockResolvedValue({
      items: [{ id: 'member-1', displayName: 'Staff member' }],
    })
  })

  async function clickTab(view: ReturnType<typeof renderWithProviders>, label: string) {
    const tab = view.getByRole('tab', { name: label })
    await act(async () => {
      fireEvent.mouseDown(tab, { button: 0 })
      fireEvent.click(tab)
    })
  }

  it('stays on Details for edits made during save and redirects after saving the newer draft', async () => {
    let finishSave!: () => void
    updateCrudMock.mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve }))
    const view = renderWithProviders(<StaffTeamMemberDetailPage params={{ id: 'member-1' }} />)
    const input = await view.findByDisplayValue('Staff member')
    const form = input.closest('form')!
    fireEvent.change(input, { target: { value: 'First edit' } })
    fireEvent.submit(form)
    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: 'Second edit' } })
    await act(async () => { finishSave() })
    expect(pushMock).not.toHaveBeenCalled()
    expect(input).toHaveValue('Second edit')
    fireEvent.submit(form)
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/staff/team-members'))
    expect(updateCrudMock.mock.calls[1][1]).toMatchObject({ displayName: 'Second edit' })
  })

  it('offers the current record to optional member header actions', async () => {
    const view = renderWithProviders(<StaffTeamMemberDetailPage params={{ id: 'member-1' }} />)
    await view.findByDisplayValue('Staff member')
    expect(view.getByTestId('member-header').textContent).toBe('member-1')
    await clickTab(view, 'Job history')
    expect(view.getByTestId('member-header').textContent).toBe('member-1')
  })

  it('switches immediately without prompting when Details is clean', async () => {
    const view = renderWithProviders(<StaffTeamMemberDetailPage params={{ id: 'member-1' }} />)
    await view.findByDisplayValue('Staff member')

    await clickTab(view, 'Availability')
    expect(view.getByText('Availability panel')).toBeInTheDocument()
    expect(confirmMock).not.toHaveBeenCalled()

    await clickTab(view, 'Job history')
    expect(view.getByText('Job history panel')).toBeInTheDocument()
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('prompts on dirty switch to Availability or Job history, preserves draft on Cancel, and restores original on Discard', async () => {
    confirmMock.mockResolvedValue(false)
    const view = renderWithProviders(<StaffTeamMemberDetailPage params={{ id: 'member-1' }} />)
    const nameInput = (await view.findByDisplayValue('Staff member')) as HTMLInputElement

    fireEvent.change(nameInput, { target: { value: 'Draft member' } })

    // Mouse switch to Availability -> Cancel keeps draft
    await clickTab(view, 'Availability')
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(view.queryByText('Availability panel')).not.toBeInTheDocument()
    expect((view.container.querySelector('[data-crud-field-id="displayName"] input') as HTMLInputElement).value).toBe('Draft member')

    // Mouse switch to Job history -> Cancel keeps draft
    await clickTab(view, 'Job history')
    expect(confirmMock).toHaveBeenCalledTimes(2)
    expect(view.queryByText('Job history panel')).not.toBeInTheDocument()
    expect((view.container.querySelector('[data-crud-field-id="displayName"] input') as HTMLInputElement).value).toBe('Draft member')

    // Keyboard ArrowRight from Details tab -> prompts and retains draft on cancel
    const detailsTab = view.getByRole('tab', { name: 'Details' })
    detailsTab.focus()
    await act(async () => {
      fireEvent.keyDown(detailsTab, { key: 'ArrowRight' })
    })
    expect(confirmMock).toHaveBeenCalledTimes(3)
    expect(view.queryByText('Availability panel')).not.toBeInTheDocument()

    // Explicit Discard switches panel, and returning to Details restores original
    confirmMock.mockResolvedValueOnce(true)
    await clickTab(view, 'Availability')
    await waitFor(() => {
      expect(view.getByText('Availability panel')).toBeInTheDocument()
    })

    await clickTab(view, 'Details')
    expect((view.container.querySelector('[data-crud-field-id="displayName"] input') as HTMLInputElement).value).toBe('Staff member')
  })
})
