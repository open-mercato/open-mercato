/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { TourRuntimeHost, type TourHighlightState } from '../runtime/core/runtime-host'

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const highlight: TourHighlightState = {
  anchor: 'planner.rulesets.create-button',
  rect: { top: 100, left: 100, width: 120, height: 40 },
  title: 'Create a ruleset',
  body: 'Click **here**',
  placement: 'bottom',
  block: 'none',
  variant: 'spotlight',
}

describe('TourRuntimeHost', () => {
  beforeAll(() => {
    window.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  })

  it('renders overlay and popover into a portal outside the host tree', () => {
    const { container } = render(
      <div data-testid="tree">
        <TourRuntimeHost highlight={highlight} onDismiss={jest.fn()} labels={{ close: 'Close' }} />
      </div>,
    )
    const host = document.body.querySelector('[data-slot="guided-tour-host"]')
    expect(host).not.toBeNull()
    expect(container.querySelector('[data-slot="guided-tour-host"]')).toBeNull()
    expect(host?.getAttribute('data-anchor')).toBe('planner.rulesets.create-button')
    expect(host?.querySelector('[data-slot="guided-tour-overlay"]')).not.toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('renders into a provided container', () => {
    const target = document.createElement('div')
    document.body.appendChild(target)
    render(<TourRuntimeHost highlight={highlight} onDismiss={jest.fn()} labels={{ close: 'Close' }} container={target} />)
    expect(target.querySelector('[data-slot="guided-tour-overlay"]')).not.toBeNull()
    target.remove()
  })

  it('renders nothing without a highlight', () => {
    render(<TourRuntimeHost highlight={null} onDismiss={jest.fn()} labels={{ close: 'Close' }} />)
    expect(document.body.querySelector('[data-slot="guided-tour-host"]')).toBeNull()
  })

  it('omits the popover when the step has no content', () => {
    render(
      <TourRuntimeHost
        highlight={{ ...highlight, title: undefined, body: undefined }}
        onDismiss={jest.fn()}
        labels={{ close: 'Close' }}
      />,
    )
    expect(document.body.querySelector('[data-slot="guided-tour-overlay"]')).not.toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
