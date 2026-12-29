/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { GuidedTourListItem } from '../data/validators'

const apiCallMock = jest.fn()
const startGuidedTourMock = jest.fn()
let mockOrgScopeVersion = 0

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockOrgScopeVersion,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../runtime/standalone/start-event', () => ({
  startGuidedTour: (...args: unknown[]) => startGuidedTourMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, unknown>) => {
    let text = typeof fallback === 'string' ? fallback : key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
    return text
  },
}))

import GuidedToursDialog from '../components/GuidedToursDialog'

function step(key: string) {
  return { key, anchor: `a.${key}`, titleKey: `t.${key}`, advanceOn: { type: 'next' as const } }
}

function tour(id: string, state: GuidedTourListItem['state']): GuidedTourListItem {
  return {
    id,
    version: 1,
    titleKey: `tour.${id}`,
    autoStart: false,
    stepCount: 4,
    steps: [step('s1'), step('s2'), step('s3'), step('s4')],
    state,
  }
}

function savedState(status: 'in_progress' | 'completed' | 'dismissed', stepKey: string | null): GuidedTourListItem['state'] {
  return {
    tourId: 'tour',
    status,
    stepKey,
    tourVersion: 1,
    startedAt: '2026-12-10T10:00:00.000Z',
    completedAt: null,
    dismissedAt: null,
    updatedAt: '2026-12-10T10:00:00.000Z',
  }
}

function ok(items: GuidedTourListItem[]) {
  return { ok: true, status: 200, result: { items } }
}

describe('GuidedToursDialog', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    startGuidedTourMock.mockReset()
    mockOrgScopeVersion = 0
  })

  it('shows loading and then the tour list with status badges and actions', async () => {
    let resolveCall: (value: unknown) => void = () => undefined
    apiCallMock.mockReturnValue(new Promise((resolve) => { resolveCall = resolve }))
    render(<GuidedToursDialog open onOpenChange={jest.fn()} />)
    expect(screen.getByText('Loading guided tours...')).toBeTruthy()
    await act(async () => {
      resolveCall(ok([
        tour('wf', savedState('in_progress', 's2')),
        tour('new', null),
        tour('done', savedState('completed', null)),
      ]))
    })
    expect(screen.getByText('In progress')).toBeTruthy()
    expect(screen.getByText('Step 2 of 4')).toBeTruthy()
    expect(screen.getByText('New')).toBeTruthy()
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Continue/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Start/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Restart/ })).toBeTruthy()
  })

  it('starts, continues and restarts tours and closes the dialog', async () => {
    apiCallMock.mockResolvedValue(ok([
      tour('wf', savedState('in_progress', 's2')),
      tour('new', null),
      tour('done', savedState('dismissed', 's1')),
    ]))
    const onOpenChange = jest.fn()
    render(<GuidedToursDialog open onOpenChange={onOpenChange} />)
    await screen.findByText('In progress')

    fireEvent.click(screen.getByRole('button', { name: /Continue/ }))
    expect(startGuidedTourMock).toHaveBeenLastCalledWith('wf')
    fireEvent.click(screen.getByRole('button', { name: /Start/ }))
    expect(startGuidedTourMock).toHaveBeenLastCalledWith('new')
    fireEvent.click(screen.getByRole('button', { name: /Restart/ }))
    expect(startGuidedTourMock).toHaveBeenLastCalledWith('done', { restart: true })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onOpenChange).toHaveBeenCalledTimes(3)
  })

  it('shows the empty state on 404', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 404, result: null })
    render(<GuidedToursDialog open onOpenChange={jest.fn()} />)
    expect(await screen.findByText('No tours for your role yet')).toBeTruthy()
  })

  it('shows an error message when loading fails', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 500, result: null })
    render(<GuidedToursDialog open onOpenChange={jest.fn()} />)
    expect(await screen.findByText('Could not load guided tours.')).toBeTruthy()
  })

  it('closes on Escape', async () => {
    apiCallMock.mockResolvedValue(ok([tour('new', null)]))
    const onOpenChange = jest.fn()
    render(<GuidedToursDialog open onOpenChange={onOpenChange} />)
    await screen.findByText('New')
    fireEvent.keyDown(screen.getByTestId('guided-tours-dialog'), { key: 'Escape' })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it.each([
    ['ctrlKey', { ctrlKey: true }],
    ['metaKey', { metaKey: true }],
  ])('starts the first tour on %s+Enter', async (_name, modifier) => {
    apiCallMock.mockResolvedValue(ok([tour('first', null), tour('second', null)]))
    const onOpenChange = jest.fn()
    render(<GuidedToursDialog open onOpenChange={onOpenChange} />)
    await screen.findAllByText('New')
    fireEvent.keyDown(screen.getByTestId('guided-tours-dialog'), { key: 'Enter', ...modifier })
    expect(startGuidedTourMock).toHaveBeenCalledWith('first')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('refetches tours when organization scope version changes while open', async () => {
    apiCallMock
      .mockResolvedValueOnce(ok([tour('wf', savedState('in_progress', 's2'))]))
      .mockResolvedValueOnce(ok([tour('wf', null)]))
    const { rerender } = render(<GuidedToursDialog open onOpenChange={jest.fn()} />)
    expect(await screen.findByText('In progress')).toBeTruthy()
    expect(apiCallMock).toHaveBeenCalledTimes(1)

    mockOrgScopeVersion = 1
    rerender(<GuidedToursDialog open onOpenChange={jest.fn()} />)
    expect(await screen.findByText('New')).toBeTruthy()
    expect(apiCallMock).toHaveBeenCalledTimes(2)
  })
})

describe('GuidedToursDialogHost focus return', () => {
  it.each(['Escape', 'Close'])('returns focus to the connected profile trigger after %s', async (action) => {
    apiCallMock.mockResolvedValue(ok([]))
    const { default: GuidedToursDialogHost } = await import('../widgets/injection/dialog-host/widget.client')
    const { openGuidedToursDialog } = await import('../lib/dialog-event')
    const trigger = document.createElement('button')
    trigger.dataset.testid = 'profile-dropdown-trigger'
    const menu = document.createElement('div')
    menu.dataset.testid = 'profile-dropdown'
    const menuItem = document.createElement('button')
    menu.append(menuItem)
    document.body.append(trigger, menu)
    try {
      render(<GuidedToursDialogHost context={{}} data={{}} />)
      menuItem.focus()
      await act(async () => {
        openGuidedToursDialog()
        menu.remove()
      })
      const dialog = await screen.findByTestId('guided-tours-dialog')
      if (action === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' })
      else fireEvent.click(screen.getAllByRole('button', { name: 'Close', exact: true })[0])
      await waitFor(() => expect(document.activeElement).toBe(trigger))
      expect(trigger.isConnected).toBe(true)
    } finally {
      trigger.remove()
      menu.remove()
    }
  })
})
