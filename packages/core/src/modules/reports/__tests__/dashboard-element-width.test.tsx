/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import { useElementWidth } from '../backend/reports/dashboards/[id]/DashboardGrid'
import { nextElementSize, useElementSize } from '../backend/reports/dashboards/[id]/useElementSize'

type Callback = (entries: Array<{ contentRect: { width: number; height?: number } }>) => void

const observers: Array<{ callback: Callback; nodes: Element[]; disconnected: boolean }> = []
const frames: Array<FrameRequestCallback> = []

class FakeResizeObserver {
  private readonly entry: { callback: Callback; nodes: Element[]; disconnected: boolean }
  constructor(callback: Callback) {
    this.entry = { callback, nodes: [], disconnected: false }
    observers.push(this.entry)
  }
  observe(node: Element) { this.entry.nodes.push(node) }
  disconnect() { this.entry.disconnected = true }
  unobserve() {}
}

function flushFrames() {
  act(() => {
    while (frames.length) frames.shift()!(0)
  })
}

function Probe({ ready }: { ready: boolean }) {
  const [ref, width] = useElementWidth<HTMLDivElement>()
  if (!ready) return <p>loading</p>
  return <div ref={ref} data-testid="grid">{width}</div>
}

function SizeProbe({ onRender }: { onRender: () => void }) {
  const [ref, size] = useElementSize<HTMLDivElement>()
  React.useEffect(() => onRender(), [onRender, size])
  return <div ref={ref} data-testid="size">{`${size.width}x${size.height}`}</div>
}

describe('useElementWidth (DASH-03)', () => {
  const original = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
  const originalFrame = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  beforeEach(() => {
    observers.length = 0
    frames.length = 0
    Object.assign(globalThis, {
      ResizeObserver: FakeResizeObserver,
      requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
      cancelAnimationFrame: () => { frames.length = 0 },
    })
  })
  afterEach(() => {
    Object.assign(globalThis, { ResizeObserver: original, requestAnimationFrame: originalFrame, cancelAnimationFrame: originalCancel })
  })

  it('measures an element that mounts after a loading state', () => {
    const { rerender } = render(<Probe ready={false} />)
    expect(observers).toHaveLength(0)
    rerender(<Probe ready />)
    const grid = screen.getByTestId('grid')
    const live = observers.find((entry) => entry.nodes.includes(grid) && !entry.disconnected)
    expect(live).toBeDefined()
    act(() => live!.callback([{ contentRect: { width: 420 } }]))
    flushFrames()
    expect(grid.textContent).toBe('420')
  })

  it('disconnects the observer when the element unmounts', () => {
    const { unmount } = render(<Probe ready />)
    expect(observers).toHaveLength(1)
    unmount()
    expect(observers[0].disconnected).toBe(true)
  })

  it('batches observations into one update per frame and ignores sub-pixel jitter (round 2, #10)', () => {
    const onRender = jest.fn()
    render(<SizeProbe onRender={onRender} />)
    const live = observers[0]
    const renders = onRender.mock.calls.length
    act(() => {
      live.callback([{ contentRect: { width: 600.2, height: 300.4 } }])
      live.callback([{ contentRect: { width: 585, height: 300 } }])
      live.callback([{ contentRect: { width: 600.4, height: 299.6 } }])
    })
    expect(frames).toHaveLength(1)
    flushFrames()
    expect(screen.getByTestId('size').textContent).toBe('600x300')
    expect(onRender.mock.calls.length).toBe(renders + 1)
    act(() => live.callback([{ contentRect: { width: 600.45, height: 300.3 } }]))
    flushFrames()
    expect(onRender.mock.calls.length).toBe(renders + 1)
  })
})

describe('nextElementSize', () => {
  it('rounds and keeps the previous object for changes under one pixel', () => {
    const previous = { width: 600, height: 300 }
    expect(nextElementSize(previous, { width: 600.4, height: 299.7 })).toBe(previous)
    expect(nextElementSize(previous, { width: 585.6, height: 300 })).toEqual({ width: 586, height: 300 })
    expect(nextElementSize(previous, { width: Number.NaN, height: 300 })).toEqual({ width: 0, height: 300 })
  })
})
