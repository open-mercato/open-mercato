/** @jest-environment jsdom */
import * as React from 'react'
import { act, render, screen } from '@testing-library/react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

import { RecordConflictBanner } from '../RecordConflictBanner'
import { dismissRecordConflict, showRecordConflict } from '../store'

describe('RecordConflictBanner', () => {
  beforeEach(() => dismissRecordConflict())
  afterEach(() => dismissRecordConflict())

  it('renders nothing when there is no active conflict', () => {
    const { container } = render(<RecordConflictBanner />)
    expect(container.querySelector('[data-testid="record-conflict-banner"]')).toBeNull()
  })

  it('renders the localized message + Refresh/Dismiss as an alert when a conflict is active', () => {
    render(<RecordConflictBanner />)
    act(() => {
      showRecordConflict({
        message: 'This record was modified by someone else. Refresh and try again.',
      })
    })
    const banner = screen.getByTestId('record-conflict-banner')
    expect(banner.getAttribute('role')).toBe('alert')
    expect(banner.getAttribute('data-placement')).toBe('page')
    expect(banner.className).toContain('pointer-events-auto')
    expect(banner.className).not.toContain('mb-4')
    expect(banner.textContent).toContain('Record changed')
    expect(banner.textContent).toContain('This record was modified by someone else. Refresh and try again.')
    expect(screen.getByRole('button', { name: 'Refresh' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Dismiss' })).not.toBeNull()
  })

  it('invokes a custom onRefresh and clears the bar when Refresh is clicked', () => {
    const onRefresh = jest.fn()
    render(<RecordConflictBanner />)
    act(() => {
      showRecordConflict({ message: 'Changed', onRefresh })
    })
    act(() => {
      screen.getByRole('button', { name: 'Refresh' }).click()
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('record-conflict-banner')).toBeNull()
  })

  it('Dismiss clears the bar without refreshing', () => {
    const onRefresh = jest.fn()
    render(<RecordConflictBanner />)
    act(() => {
      showRecordConflict({ message: 'Changed', onRefresh })
    })
    act(() => {
      screen.getByRole('button', { name: 'Dismiss' }).click()
    })
    expect(onRefresh).not.toHaveBeenCalled()
    expect(screen.queryByTestId('record-conflict-banner')).toBeNull()
  })

  describe('while a modal is open', () => {
    function mountModalContent(slot: string, state = 'open'): HTMLElement {
      const element = document.createElement('div')
      element.setAttribute('data-slot', slot)
      element.setAttribute('data-state', state)
      document.body.appendChild(element)
      return element
    }

    afterEach(() => {
      document.body.querySelectorAll('[data-slot]').forEach((node) => node.remove())
    })

    it('renders the bar inside the open dialog instead of behind its overlay', () => {
      const dialog = mountModalContent('dialog-content')
      const { container } = render(<RecordConflictBanner />)
      act(() => {
        showRecordConflict({ message: 'Changed' })
      })
      const banner = screen.getByTestId('record-conflict-banner')
      expect(dialog.contains(banner)).toBe(true)
      expect(container.contains(banner)).toBe(false)
      expect(banner.getAttribute('data-placement')).toBe('modal')
    })

    it('targets the topmost of several open modals and keeps Refresh working', () => {
      mountModalContent('dialog-content')
      const drawer = mountModalContent('drawer-content')
      const onRefresh = jest.fn()
      render(<RecordConflictBanner />)
      act(() => {
        showRecordConflict({ message: 'Changed', onRefresh })
      })
      expect(drawer.contains(screen.getByTestId('record-conflict-banner'))).toBe(true)
      act(() => {
        screen.getByRole('button', { name: 'Refresh' }).click()
      })
      expect(onRefresh).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('record-conflict-banner')).toBeNull()
    })

    it('ignores closed modals and moves back inline once the dialog closes', async () => {
      mountModalContent('sheet-content', 'closed')
      const dialog = mountModalContent('dialog-content')
      const { container } = render(<RecordConflictBanner />)
      act(() => {
        showRecordConflict({ message: 'Changed' })
      })
      expect(dialog.contains(screen.getByTestId('record-conflict-banner'))).toBe(true)
      await act(async () => {
        dialog.remove()
        await Promise.resolve()
      })
      const banner = screen.getByTestId('record-conflict-banner')
      expect(container.contains(banner)).toBe(true)
      expect(banner.getAttribute('data-placement')).toBe('page')
    })
  })
})
