/**
 * @jest-environment jsdom
 */
import type { TourAnchorDefinition } from '@open-mercato/shared/lib/guided-tours/registry'
import { BLOCKING_SAFETY_TIMEOUT_MS, createEmbeddedRouter, type EmbeddedRouter } from '../runtime/embedded/router'
import type { InboundMessage, OutboundMessage } from '../lib/protocol'
import type { TourHighlightState } from '../runtime/core/runtime-host'

const SLOT = 'planner.schedule.slot'
const BUTTON = 'customers.list.create-button'

const definitions: TourAnchorDefinition[] = [
  { id: SLOT, description: 'Slot', routes: ['/backend/planner/:id'], params: { weekday: 'number', time: 'string' } },
  { id: BUTTON, description: 'Create', routes: ['/backend/customers'] },
]

function addAnchor(id: string, params?: Record<string, string | number>): HTMLElement {
  const el = document.createElement('button')
  el.setAttribute('data-tour', id)
  if (params) el.setAttribute('data-tour-params', JSON.stringify(params))
  el.getBoundingClientRect = () =>
    ({ top: 5, left: 5, right: 15, bottom: 15, x: 5, y: 5, width: 10, height: 10, toJSON: () => ({}) }) as DOMRect
  document.body.appendChild(el)
  return el
}

function inbound(message: { id?: string; type: InboundMessage['type']; payload: unknown }): InboundMessage {
  return { id: message.id ?? 'h-1', type: message.type, payload: message.payload } as InboundMessage
}

async function flush() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

describe('embedded protocol router', () => {
  let sent: OutboundMessage[]
  let rendered: Array<TourHighlightState | null>
  let navigate: jest.Mock
  let router: EmbeddedRouter

  beforeEach(() => {
    jest.useFakeTimers()
    window.history.replaceState(null, '', '/backend/planner/abc?q=secret#frag')
    document.body.innerHTML = ''
    sent = []
    rendered = []
    navigate = jest.fn()
    router = createEmbeddedRouter({
      win: window,
      registry: new Map(definitions.map((definition) => [definition.id, definition])),
      navAllowlist: ['/backend/customers', '/backend/customers/:id'],
      anchorTimeoutMs: 1000,
      moduleVersion: '0.11.0',
      send: (message) => sent.push(message),
      navigate,
      render: (state) => rendered.push(state),
      reducedMotion: () => true,
      onError: (error) => {
        throw error
      },
    })
  })

  afterEach(() => {
    router.dispose()
    jest.useRealTimers()
  })

  const lastSent = () => sent[sent.length - 1]

  it('answers hello with ready listing anchors for the current route pattern', () => {
    router.handle(inbound({ type: 'tour.hello', payload: { hostVersion: '1' } }))
    expect(lastSent()).toMatchObject({
      type: 'tour.ready',
      replyTo: 'h-1',
      payload: { moduleVersion: '0.11.0', route: '/backend/planner/:id', anchors: [SLOT] },
    })
  })

  it('highlights a found anchor and reports only declared params', async () => {
    addAnchor(SLOT, { weekday: 1, time: '10:00' })
    router.handle(inbound({ type: 'tour.highlight', payload: { anchor: SLOT, params: { weekday: 1, extra: 'x' }, title: 'Pick' } }))
    await flush()
    expect(lastSent()).toMatchObject({ type: 'tour.highlighted', replyTo: 'h-1', payload: { anchor: SLOT, params: { weekday: 1 } } })
    expect(rendered[rendered.length - 1]).toMatchObject({ anchor: SLOT, title: 'Pick', block: 'none', variant: 'spotlight' })
  })

  it('reports anchorMissing after the timeout', async () => {
    router.handle(inbound({ type: 'tour.highlight', payload: { anchor: SLOT } }))
    jest.advanceTimersByTime(1000)
    await flush()
    expect(lastSent()).toMatchObject({
      type: 'tour.anchorMissing',
      payload: { anchor: SLOT, params: {}, route: '/backend/planner/:id' },
    })
  })

  it('rejects anchors that are not registered', () => {
    router.handle(inbound({ type: 'tour.highlight', payload: { anchor: 'unknown.module.anchor' } }))
    expect(lastSent()).toMatchObject({ type: 'tour.error', payload: { code: 'unknown_anchor', replyTo: 'h-1' } })
  })

  it('replaces a pending highlight and aborts its resolution (GT-E6)', async () => {
    router.handle(inbound({ id: 'first', type: 'tour.highlight', payload: { anchor: BUTTON } }))
    router.handle(inbound({ id: 'second', type: 'tour.highlight', payload: { anchor: SLOT } }))
    addAnchor(BUTTON)
    addAnchor(SLOT)
    await flush()
    jest.advanceTimersByTime(2000)
    await flush()
    expect(sent.map((message) => message.replyTo)).toEqual(['second'])
    expect(lastSent().type).toBe('tour.highlighted')
  })

  it('navigates only to allowlisted routes after param substitution', () => {
    router.handle(inbound({ type: 'tour.navigate', payload: { route: '/backend/customers/:id', params: { id: 'c1' } } }))
    expect(navigate).toHaveBeenCalledWith('/backend/customers/c1')
    router.handle(inbound({ id: 'h-2', type: 'tour.navigate', payload: { route: '/backend/users' } }))
    router.handle(inbound({ id: 'h-3', type: 'tour.navigate', payload: { route: '/backend/customers/:id', params: { id: '..' } } }))
    router.handle(inbound({ id: 'h-4', type: 'tour.navigate', payload: { route: '//evil.example/backend/customers' } }))
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(sent.map((message) => (message.payload as { code?: string }).code)).toEqual([
      'route_not_allowed',
      'route_not_allowed',
      'route_not_allowed',
    ])
  })

  it('sends anchorClicked after the default click action ran (GT-E9)', async () => {
    const el = addAnchor(BUTTON)
    const order: string[] = []
    el.addEventListener('click', () => order.push('app-handler'))
    router.handle(inbound({ type: 'tour.highlight', payload: { anchor: BUTTON, advanceOn: 'click' } }))
    await flush()
    sent.length = 0
    el.click()
    order.push('after-dispatch')
    expect(sent).toHaveLength(0)
    jest.advanceTimersByTime(0)
    expect(order).toEqual(['app-handler', 'after-dispatch'])
    expect(lastSent()).toMatchObject({ type: 'tour.anchorClicked', payload: { anchor: BUTTON, params: {} } })
  })

  it('emits routeChanged with the pathname only and clears highlights not on the new route (GT-E7)', async () => {
    addAnchor(SLOT)
    router.handle(inbound({ type: 'tour.highlight', payload: { anchor: SLOT } }))
    await flush()
    router.handleRouteChange('/backend/customers')
    expect(lastSent()).toMatchObject({ type: 'tour.routeChanged', payload: { route: '/backend/customers', path: '/backend/customers' } })
    expect(rendered[rendered.length - 1]).toBeNull()
  })

  it('lifts blocking all after 60 s without host messages', async () => {
    addAnchor(BUTTON)
    router.handle(inbound({ type: 'tour.highlight', payload: { anchor: BUTTON, block: 'all' } }))
    await flush()
    jest.advanceTimersByTime(BLOCKING_SAFETY_TIMEOUT_MS - 1)
    router.handle(inbound({ id: 'ping', type: 'tour.ping', payload: {} }))
    jest.advanceTimersByTime(BLOCKING_SAFETY_TIMEOUT_MS - 1)
    expect(sent.some((message) => message.type === 'tour.error')).toBe(false)
    jest.advanceTimersByTime(1)
    expect(lastSent()).toMatchObject({ type: 'tour.error', payload: { code: 'blocking_timeout' } })
    expect(rendered[rendered.length - 1]).toMatchObject({ block: 'none' })
  })

  it('acknowledges clear, setBlocking and ping, and reports dismissals', async () => {
    addAnchor(BUTTON)
    router.handle(inbound({ id: 'a', type: 'tour.highlight', payload: { anchor: BUTTON } }))
    await flush()
    router.handle(inbound({ id: 'b', type: 'tour.setBlocking', payload: { block: 'outside' } }))
    router.handle(inbound({ id: 'c', type: 'tour.ping', payload: {} }))
    router.dismiss()
    router.handle(inbound({ id: 'd', type: 'tour.clear', payload: {} }))
    expect(sent.map((message) => message.type)).toEqual([
      'tour.highlighted',
      'tour.blockingChanged',
      'tour.pong',
      'tour.dismissed',
      'tour.cleared',
    ])
    expect(sent[3].payload).toEqual({ anchor: BUTTON })
  })
})
