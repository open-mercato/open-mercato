/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { TourPopover } from '../runtime/core/popover'

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const rect = { top: 100, left: 100, width: 100, height: 50 }

describe('TourPopover', () => {
  beforeAll(() => {
    window.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  })

  function setup(onDismiss = jest.fn()) {
    render(
      <TourPopover
        rect={rect}
        placement="auto"
        title="Welcome"
        body="Use **this** table"
        footer={<button type="button">Next</button>}
        onDismiss={onDismiss}
        labels={{ close: 'Close tour' }}
      />,
    )
    return onDismiss
  }

  it('exposes accessible dialog attributes', () => {
    setup()
    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('false')
    expect(document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('Welcome')
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Use this table')
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe('Welcome')
    expect(screen.getByRole('button', { name: 'Close tour' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next' })).toBeTruthy()
  })

  it('does not steal focus', () => {
    const outside = document.createElement('input')
    document.body.appendChild(outside)
    outside.focus()
    setup()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('dismisses on Escape and close button', () => {
    const onDismiss = setup()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close tour' }))
    expect(onDismiss).toHaveBeenCalledTimes(2)
  })
})
