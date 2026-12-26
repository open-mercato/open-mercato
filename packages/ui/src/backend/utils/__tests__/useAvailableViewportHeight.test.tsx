/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react'
import {
  DEFAULT_AVAILABLE_VIEWPORT_MIN_HEIGHT,
  measureTrailingSpace,
  resolveAvailableViewportHeight,
  useAvailableViewportHeight,
} from '../useAvailableViewportHeight'

function setRect(element: Element, top: number, bottom: number) {
  element.getBoundingClientRect = () => ({
    top,
    bottom,
    left: 0,
    right: 0,
    width: 0,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect
}

function buildLayout() {
  const wrapper = document.createElement('div')
  const table = document.createElement('div')
  const footer = document.createElement('div')
  wrapper.append(table, footer)
  document.body.style.margin = '0'
  document.body.appendChild(wrapper)
  setRect(table, 100, 500)
  setRect(footer, 500, 560)
  setRect(wrapper, 100, 560)
  return { wrapper, table, footer }
}

function setViewportHeight(height: number) {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
}

afterEach(() => {
  document.body.innerHTML = ''
  jest.restoreAllMocks()
})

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

describe('measureTrailingSpace', () => {
  it('counts in-flow content below the element and the parent bottom padding', () => {
    const { wrapper, table } = buildLayout()
    wrapper.style.paddingBottom = '16px'
    expect(measureTrailingSpace(table)).toBe(76)
  })

  it('skips siblings placed beside the element instead of below it', () => {
    const { table, footer } = buildLayout()
    setRect(footer, 100, 300)
    expect(measureTrailingSpace(table)).toBe(0)
  })

  it('skips out-of-flow siblings', () => {
    const { table, footer } = buildLayout()
    footer.style.position = 'absolute'
    expect(measureTrailingSpace(table)).toBe(0)
  })

  it('returns null inside a scrollable ancestor', () => {
    const { wrapper, table } = buildLayout()
    wrapper.style.overflowY = 'auto'
    expect(measureTrailingSpace(table)).toBeNull()
  })
})

describe('useAvailableViewportHeight', () => {
  it('returns null when disabled', () => {
    const element = document.createElement('div')
    document.body.appendChild(element)
    const { result } = renderHook(() => useAvailableViewportHeight(element, { enabled: false }))
    expect(result.current).toBeNull()
  })

  it('returns null when the element is missing', () => {
    const { result } = renderHook(() => useAvailableViewportHeight(null))
    expect(result.current).toBeNull()
  })

  it('measures the space left below the element and re-measures on resize', () => {
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0)
      return 1
    })
    setViewportHeight(800)
    const { table } = buildLayout()
    const { result } = renderHook(() => useAvailableViewportHeight(table))
    expect(result.current).toBe(640)

    setViewportHeight(900)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current).toBe(740)
  })

  it('returns null when the element sits in a scrollable ancestor', () => {
    setViewportHeight(800)
    const { wrapper, table } = buildLayout()
    wrapper.style.overflowY = 'scroll'
    const { result } = renderHook(() => useAvailableViewportHeight(table))
    expect(result.current).toBeNull()
  })
})
