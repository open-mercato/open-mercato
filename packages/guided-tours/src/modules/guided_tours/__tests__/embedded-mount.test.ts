/**
 * @jest-environment jsdom
 */
import {
  registerGuidedTourRegistryLoader,
  resetGuidedTourRegistryLoaderForTests,
} from '@open-mercato/shared/lib/guided-tours/registry-loader'
import { mountEmbeddedRuntime } from '../runtime/embedded/mount'
import type { GuidedToursConfigResponse } from '../data/validators'

const HOST = 'https://demo.example.com'

const config: GuidedToursConfigResponse = {
  enabled: true,
  embedded: { enabled: true, allowedOrigins: [HOST], navAllowlist: ['/backend/customers/:id'] },
  standalone: { enabled: false },
  anchorTimeoutMs: 1000,
  moduleVersion: '0.11.0',
}

function hello(id = 'h-1') {
  return { protocol: 'om-guided-tour', v: 1, id, type: 'tour.hello', payload: { hostVersion: '1.0.0' } }
}

async function flush() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

describe('mountEmbeddedRuntime', () => {
  let postMessage: jest.SpyInstance

  beforeEach(() => {
    window.history.replaceState(null, '', '/backend/customers')
    resetGuidedTourRegistryLoaderForTests()
    registerGuidedTourRegistryLoader(async () => ({
      tourAnchorEntries: [
        {
          moduleId: 'customers',
          anchors: [{ id: 'customers.list.create-button', description: 'Create', routes: ['/backend/customers'] }],
        },
      ],
      guidedTourEntries: [],
    }))
    postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined)
  })

  afterEach(() => {
    postMessage.mockRestore()
    resetGuidedTourRegistryLoaderForTests()
  })

  it('completes the handshake, reports route changes without query or hash and cleans up fully', async () => {
    const originalPush = window.history.pushState
    const originalReplace = window.history.replaceState
    const addSpy = jest.spyOn(window, 'addEventListener')
    const removeSpy = jest.spyOn(window, 'removeEventListener')

    const cleanup = mountEmbeddedRuntime(config, { labels: { close: 'Close' } })
    expect(document.querySelector('[data-slot="guided-tour-embedded-root"]')).not.toBeNull()
    expect(window.history.pushState).not.toBe(originalPush)

    window.dispatchEvent(new MessageEvent('message', { data: hello(), origin: HOST, source: window.parent }))
    await flush()
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tour.ready',
        replyTo: 'h-1',
        payload: { moduleVersion: '0.11.0', route: '/backend/customers', anchors: ['customers.list.create-button'] },
      }),
      HOST,
    )

    window.history.pushState(null, '', '/backend/customers/c-1?search=jane#notes')
    expect(postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'tour.routeChanged',
        payload: { route: '/backend/customers/:id', path: '/backend/customers/c-1' },
      }),
      HOST,
    )
    window.history.replaceState(null, '', '/backend/customers/c-1?search=other')
    expect(postMessage.mock.calls.filter((call) => call[0].type === 'tour.routeChanged')).toHaveLength(1)
    expect(postMessage.mock.calls.every((call) => call[1] === HOST)).toBe(true)

    cleanup()
    await flush()
    expect(window.history.pushState).toBe(originalPush)
    expect(window.history.replaceState).toBe(originalReplace)
    expect(document.querySelector('[data-slot="guided-tour-embedded-root"]')).toBeNull()
    const added = addSpy.mock.calls.map((call) => [call[0], call[1]])
    const removed = removeSpy.mock.calls.map((call) => [call[0], call[1]])
    for (const entry of added) expect(removed).toContainEqual(entry)

    postMessage.mockClear()
    window.dispatchEvent(new MessageEvent('message', { data: hello('h-2'), origin: HOST, source: window.parent }))
    window.history.pushState(null, '', '/backend/customers')
    await flush()
    expect(postMessage).not.toHaveBeenCalled()
    addSpy.mockRestore()
    removeSpy.mockRestore()
  })
})
