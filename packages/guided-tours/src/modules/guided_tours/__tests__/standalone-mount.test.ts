/**
 * @jest-environment jsdom
 */
import type { GuidedToursConfigResponse } from '../data/validators'

let framed = false
const apiCallMock = jest.fn()

jest.mock('../runtime/core/framing', () => ({
  isFramed: () => framed,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: async <T,>(_headers: Record<string, string>, run: () => Promise<T>) => run(),
}))

import { mountStandaloneRuntime, shouldMountStandalone } from '../runtime/standalone/mount'
import { resetGuidedTourAutoStartForTests } from '../runtime/standalone/launchers'

function makeConfig(overrides: Partial<GuidedToursConfigResponse> = {}): GuidedToursConfigResponse {
  return {
    enabled: true,
    embedded: { enabled: false, allowedOrigins: [], navAllowlist: [] },
    standalone: { enabled: true },
    anchorTimeoutMs: 500,
    moduleVersion: '0.11.0',
    ...overrides,
  }
}

async function flush() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

const ROOT_SELECTOR = '[data-slot="guided-tour-standalone-root"]'

describe('mountStandaloneRuntime', () => {
  beforeEach(() => {
    framed = false
    resetGuidedTourAutoStartForTests()
    apiCallMock.mockReset().mockResolvedValue({ ok: true, status: 200, result: { items: [] } })
    window.history.replaceState(null, '', '/backend')
  })

  it('never mounts when framed with embedded mode enabled', () => {
    framed = true
    const config = makeConfig({ embedded: { enabled: true, allowedOrigins: ['https://academy.example.com'], navAllowlist: [] } })
    expect(shouldMountStandalone(config, true)).toBe(false)
    const cleanup = mountStandaloneRuntime(config, { runMutation: (input) => input.operation() })
    expect(document.querySelector(ROOT_SELECTOR)).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
    cleanup()
  })

  it('mounts when framed but embedded mode is off, and not when standalone is off', () => {
    expect(shouldMountStandalone(makeConfig(), true)).toBe(true)
    expect(shouldMountStandalone(makeConfig({ standalone: { enabled: false } }), false)).toBe(false)
    expect(shouldMountStandalone(makeConfig({ enabled: false }), false)).toBe(false)
  })

  it('mounts a root, restores history and listeners on cleanup', async () => {
    const originalPush = window.history.pushState
    const addSpy = jest.spyOn(window, 'addEventListener')
    const removeSpy = jest.spyOn(window, 'removeEventListener')
    const cleanup = mountStandaloneRuntime(makeConfig(), { navigate: jest.fn(), runMutation: (input) => input.operation() })
    await flush()
    expect(document.querySelector(ROOT_SELECTOR)).not.toBeNull()
    expect(apiCallMock).toHaveBeenCalledWith('/api/guided_tours/tours', { cache: 'no-store' })
    expect(window.history.pushState).not.toBe(originalPush)
    const added = addSpy.mock.calls.map((call) => call[0])
    cleanup()
    cleanup()
    expect(document.querySelector(ROOT_SELECTOR)).toBeNull()
    expect(window.history.pushState).toBe(originalPush)
    const removed = removeSpy.mock.calls.map((call) => call[0])
    for (const name of ['popstate', 'om:guided-tours:start']) {
      expect(added).toContain(name)
      expect(removed).toContain(name)
    }
    addSpy.mockRestore()
    removeSpy.mockRestore()
  })
})
