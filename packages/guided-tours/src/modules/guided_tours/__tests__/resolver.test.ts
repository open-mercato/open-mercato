/**
 * @jest-environment jsdom
 */
import { resolveAnchor, scrollAnchorIntoView } from '../runtime/core/resolver'
import { trackElementRect } from '../runtime/core/tracker'
import { prefersReducedMotion } from '../runtime/core/reduced-motion'

function addAnchor(id: string, params?: Record<string, string | number>, visible = true): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute('data-tour', id)
  if (params) el.setAttribute('data-tour-params', JSON.stringify(params))
  el.getBoundingClientRect = () =>
    ({ top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0, width: visible ? 10 : 0, height: visible ? 10 : 0, toJSON: () => ({}) }) as DOMRect
  document.body.appendChild(el)
  return el
}

describe('resolveAnchor', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    document.body.innerHTML = ''
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('resolves immediately when the anchor is present', async () => {
    const el = addAnchor('customers.list.table')
    const result = await resolveAnchor({ anchor: 'customers.list.table', timeoutMs: 1000 })
    expect(result).toEqual({ status: 'found', element: el })
  })

  it('resolves when the element appears later', async () => {
    const promise = resolveAnchor({ anchor: 'customers.list.table', timeoutMs: 1000 })
    const el = addAnchor('customers.list.table')
    await expect(promise).resolves.toEqual({ status: 'found', element: el })
  })

  it('matches requested params as a subset and picks the right candidate', async () => {
    addAnchor('customers.list.row', { id: 'a', kind: 'x' })
    const wanted = addAnchor('customers.list.row', { id: 'b', kind: 'x' })
    addAnchor('customers.list.row', { id: 'c' })
    const result = await resolveAnchor({ anchor: 'customers.list.row', params: { id: 'b' }, timeoutMs: 1000 })
    expect(result).toEqual({ status: 'found', element: wanted })
  })

  it('reports missing when only invisible candidates exist at timeout', async () => {
    addAnchor('customers.list.table', undefined, false)
    const promise = resolveAnchor({ anchor: 'customers.list.table', timeoutMs: 500 })
    jest.advanceTimersByTime(500)
    await expect(promise).resolves.toEqual({ status: 'missing' })
  })

  it('ignores candidates inside hidden ancestors', async () => {
    const wrapper = document.createElement('div')
    wrapper.setAttribute('hidden', '')
    document.body.appendChild(wrapper)
    const el = addAnchor('customers.list.table')
    wrapper.appendChild(el)
    const promise = resolveAnchor({ anchor: 'customers.list.table', timeoutMs: 100 })
    jest.advanceTimersByTime(100)
    await expect(promise).resolves.toEqual({ status: 'missing' })
  })

  it('reports missing when aborted', async () => {
    const controller = new AbortController()
    const promise = resolveAnchor({ anchor: 'customers.list.table', timeoutMs: 1000, signal: controller.signal })
    controller.abort()
    await expect(promise).resolves.toEqual({ status: 'missing' })
  })

  it('reports missing when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      resolveAnchor({ anchor: 'customers.list.table', timeoutMs: 1000, signal: controller.signal }),
    ).resolves.toEqual({ status: 'missing' })
  })
})

describe('scrollAnchorIntoView', () => {
  it('uses smooth behavior unless reduced motion is requested', () => {
    const el = document.createElement('div')
    el.scrollIntoView = jest.fn()
    scrollAnchorIntoView(el, { reducedMotion: false })
    expect(el.scrollIntoView).toHaveBeenLastCalledWith({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    scrollAnchorIntoView(el, { reducedMotion: true })
    expect(el.scrollIntoView).toHaveBeenLastCalledWith({ block: 'center', inline: 'nearest', behavior: 'auto' })
  })
})

describe('prefersReducedMotion', () => {
  it('is false when matchMedia is unavailable', () => {
    expect(prefersReducedMotion()).toBe(false)
  })

  it('reads the media query', () => {
    window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
    expect(prefersReducedMotion()).toBe(true)
    Reflect.deleteProperty(window, 'matchMedia')
  })
})

describe('trackElementRect', () => {
  const observe = jest.fn()
  const disconnect = jest.fn()
  const originalRo = window.ResizeObserver
  let rafCallbacks: FrameRequestCallback[] = []

  beforeEach(() => {
    observe.mockClear()
    disconnect.mockClear()
    rafCallbacks = []
    window.ResizeObserver = jest.fn().mockImplementation(() => ({ observe, disconnect, unobserve: jest.fn() })) as unknown as typeof ResizeObserver
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
  })
  afterEach(() => {
    window.ResizeObserver = originalRo
    jest.restoreAllMocks()
  })

  it('emits an initial rect, throttles through rAF and cleans up', () => {
    const el = addAnchor('customers.list.table')
    const onRect = jest.fn()
    const addSpy = jest.spyOn(window, 'addEventListener')
    const removeSpy = jest.spyOn(window, 'removeEventListener')
    const stop = trackElementRect(el, onRect)
    expect(onRect).toHaveBeenCalledTimes(1)
    expect(observe).toHaveBeenCalledWith(el)
    expect(observe).toHaveBeenCalledWith(document.documentElement)
    expect(addSpy).toHaveBeenCalledWith('scroll', expect.any(Function), true)

    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('resize'))
    expect(rafCallbacks).toHaveLength(1)
    rafCallbacks[0](0)
    expect(onRect).toHaveBeenCalledTimes(2)

    stop()
    expect(disconnect).toHaveBeenCalled()
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function), true)
    expect(removeSpy).toHaveBeenCalledWith('resize', expect.any(Function))
    window.dispatchEvent(new Event('resize'))
    expect(rafCallbacks).toHaveLength(1)
  })
})
