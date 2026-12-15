/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { TourOverlay } from '../runtime/core/overlay'

const rect = { top: 100, left: 100, width: 100, height: 50 }

function click(x: number, y: number, target: Element = document.body) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y })
  const handler = jest.fn()
  document.body.addEventListener('click', handler)
  target.dispatchEvent(event)
  document.body.removeEventListener('click', handler)
  return handler
}

describe('TourOverlay', () => {
  it('renders an evenodd scrim path and ring for spotlight', () => {
    const { container } = render(<TourOverlay rect={rect} variant="spotlight" block="none" />)
    const scrim = container.querySelector('[data-slot="guided-tour-scrim"]')
    expect(scrim?.getAttribute('fill-rule')).toBe('evenodd')
    expect(scrim?.getAttribute('class')).toContain('fill-black/50')
    expect(container.querySelector('[data-slot="guided-tour-scrim"]')?.getAttribute('class')).toContain('pointer-events-none')
    expect(container.querySelector<SVGPathElement>('[data-slot="guided-tour-ring"]')?.style.stroke).toBe('var(--accent-indigo)')
  })

  it('does not dim for pulse', () => {
    const { container } = render(<TourOverlay rect={rect} variant="pulse" block="none" />)
    expect(container.querySelector('[data-slot="guided-tour-scrim"]')).toBeNull()
    expect(container.querySelector('[data-slot="guided-tour-ring"]')?.getAttribute('class')).toContain('animate-pulse')
  })

  it('does not swallow events in none mode', () => {
    render(<TourOverlay rect={rect} variant="spotlight" block="none" />)
    expect(click(10, 10)).toHaveBeenCalled()
  })

  it('swallows only outside events in outside mode', () => {
    render(<TourOverlay rect={rect} variant="spotlight" block="outside" />)
    expect(click(10, 10)).not.toHaveBeenCalled()
    expect(click(150, 125)).toHaveBeenCalled()
  })

  it('swallows everything in all mode but lets tour UI through', () => {
    const { container } = render(<TourOverlay rect={rect} variant="spotlight" block="all" />)
    expect(container.querySelector('[data-slot="guided-tour-catcher"]')).not.toBeNull()
    expect(click(150, 125)).not.toHaveBeenCalled()
    const ui = document.createElement('button')
    ui.setAttribute('data-guided-tour-ui', '')
    document.body.appendChild(ui)
    expect(click(10, 10, ui)).toHaveBeenCalled()
    ui.remove()
  })

  it('removes listeners on unmount', () => {
    const { unmount } = render(<TourOverlay rect={rect} variant="spotlight" block="all" />)
    unmount()
    expect(click(10, 10)).toHaveBeenCalled()
  })
})
