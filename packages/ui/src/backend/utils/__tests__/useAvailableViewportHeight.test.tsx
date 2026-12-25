/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react'
import {
  DEFAULT_AVAILABLE_VIEWPORT_MIN_HEIGHT,
  resolveAvailableViewportHeight,
  useAvailableViewportHeight,
} from '../useAvailableViewportHeight'

describe('resolveAvailableViewportHeight', () => {
  it('subtracts the element top and trailing space from the viewport height', () => {
    expect(resolveAvailableViewportHeight({ viewportHeight: 1000, elementTop: 200, trailingSpace: 100 })).toBe(700)
  })

  it('floors fractional results', () => {
    expect(resolveAvailableViewportHeight({ viewportHeight: 1000, elementTop: 200.4, trailingSpace: 100.2 })).toBe(699)
  })

  it('clamps to the default minimum height', () => {
    expect(resolveAvailableViewportHeight({ viewportHeight: 500, elementTop: 400, trailingSpace: 100 }))
      .toBe(DEFAULT_AVAILABLE_VIEWPORT_MIN_HEIGHT)
  })

  it('clamps to a custom minimum height', () => {
    expect(resolveAvailableViewportHeight({ viewportHeight: 500, elementTop: 300, trailingSpace: 100, minHeight: 150 }))
      .toBe(150)
  })
})

describe('useAvailableViewportHeight', () => {
  it('returns null when disabled', () => {
    const element = document.createElement('div')
    document.body.appendChild(element)
    const { result } = renderHook(() => useAvailableViewportHeight(element, { enabled: false }))
    expect(result.current).toBeNull()
    element.remove()
  })

  it('returns null when the element is missing', () => {
    const { result } = renderHook(() => useAvailableViewportHeight(null))
    expect(result.current).toBeNull()
  })
})
