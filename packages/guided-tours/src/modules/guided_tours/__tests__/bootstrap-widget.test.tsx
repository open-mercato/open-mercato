/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import type { GuidedToursConfigResponse } from '../data/validators'

const apiCallMock = jest.fn()
const mountEmbeddedRuntime = jest.fn()
const mountStandaloneRuntime = jest.fn()
const reportTelemetryError = jest.fn()
let framed = false

const routerPush = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPush }),
}))

jest.mock('../runtime/core/framing', () => ({
  isFramed: () => framed,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args),
}))

jest.mock('../runtime/embedded/mount', () => ({
  mountEmbeddedRuntime: (...args: unknown[]) => mountEmbeddedRuntime(...args),
}))

jest.mock('../runtime/standalone/mount', () => ({
  mountStandaloneRuntime: (...args: unknown[]) => mountStandaloneRuntime(...args),
}))

import GuidedToursBootstrapWidget, {
  resetGuidedToursConfigForTests,
  resolveGuidedTourDriver,
} from '../widgets/injection/guided-tours-bootstrap/widget.client'

function makeConfig(overrides: Partial<GuidedToursConfigResponse> = {}): GuidedToursConfigResponse {
  return {
    enabled: true,
    embedded: { enabled: false, allowedOrigins: [], navAllowlist: [] },
    standalone: { enabled: false },
    anchorTimeoutMs: 5000,
    moduleVersion: '0.11.0',
    ...overrides,
  }
}

const widgetProps = { context: {}, data: {} } as unknown as React.ComponentProps<typeof GuidedToursBootstrapWidget>

function setFramed(value: boolean) {
  framed = value
}

async function flush() {
  await act(async () => {
    jest.runOnlyPendingTimers()
    for (let index = 0; index < 10; index += 1) await Promise.resolve()
  })
}

describe('GuidedToursBootstrapWidget', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    apiCallMock.mockReset()
    mountEmbeddedRuntime.mockReset().mockReturnValue(jest.fn())
    mountStandaloneRuntime.mockReset().mockReturnValue(jest.fn())
    reportTelemetryError.mockReset()
    resetGuidedToursConfigForTests()
    setFramed(false)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('renders nothing and does not fetch when unmounted before the deferred start', () => {
    const { container, unmount } = render(<GuidedToursBootstrapWidget {...widgetProps} />)
    expect(container.innerHTML).toBe('')
    unmount()
    jest.runOnlyPendingTimers()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('does not load any runtime when the module is disabled', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: makeConfig({ enabled: false, standalone: { enabled: true } }),
    })
    render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(apiCallMock).toHaveBeenCalledWith('/api/guided_tours/config', { cache: 'no-store' })
    expect(mountEmbeddedRuntime).not.toHaveBeenCalled()
    expect(mountStandaloneRuntime).not.toHaveBeenCalled()
  })

  it('mounts the embedded runtime when framed with embedded mode enabled and cleans up on unmount', async () => {
    setFramed(true)
    const cleanup = jest.fn()
    mountEmbeddedRuntime.mockReturnValue(cleanup)
    const config = makeConfig({
      embedded: { enabled: true, allowedOrigins: ['https://academy.example.com'], navAllowlist: [] },
      standalone: { enabled: true },
    })
    apiCallMock.mockResolvedValue({ ok: true, result: config })
    const { unmount } = render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(mountEmbeddedRuntime).toHaveBeenCalledWith(config, expect.objectContaining({ labels: { close: 'Close' } }))
    const options = mountEmbeddedRuntime.mock.calls[0][1] as { navigate: (path: string) => void }
    options.navigate('/backend/customers')
    expect(routerPush).toHaveBeenCalledWith('/backend/customers')
    expect(mountStandaloneRuntime).not.toHaveBeenCalled()
    unmount()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('mounts the standalone runtime when not framed', async () => {
    const config = makeConfig({
      embedded: { enabled: true, allowedOrigins: ['https://academy.example.com'], navAllowlist: [] },
      standalone: { enabled: true },
    })
    apiCallMock.mockResolvedValue({ ok: true, result: config })
    render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(mountStandaloneRuntime).toHaveBeenCalledWith(config, expect.objectContaining({ labels: { close: 'Close' } }))
    const options = mountStandaloneRuntime.mock.calls[0][1] as {
      translate: (key: string, fallback?: string) => string
      runMutation: (input: { operation: () => Promise<string>; context: Record<string, unknown> }) => Promise<string>
    }
    expect(options.translate('guided_tours.standalone.next', 'Next')).toBe('Next')
    const operation = jest.fn(async () => 'done')
    const pending = options.runMutation({ operation, context: {} }).catch((error: unknown) => error)
    await flush()
    expect(operation).not.toHaveBeenCalled()
    await expect(pending).resolves.toBeInstanceOf(Error)
    expect(mountEmbeddedRuntime).not.toHaveBeenCalled()
  })

  it('stops the old runtime and reloads availability when the scope changes', async () => {
    const cleanup = jest.fn()
    mountStandaloneRuntime.mockReturnValue(cleanup)
    apiCallMock.mockResolvedValue({ ok: true, result: makeConfig({ standalone: { enabled: true } }) })
    const { unmount } = render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(mountStandaloneRuntime).toHaveBeenCalledTimes(1)

    apiCallMock.mockResolvedValue({ ok: true, result: makeConfig({ enabled: false }) })
    await act(async () => {
      emitOrganizationScopeChanged({ tenantId: 'bootstrap-tenant', organizationId: 'disabled-org' })
    })
    await flush()
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(mountStandaloneRuntime).toHaveBeenCalledTimes(1)

    apiCallMock.mockResolvedValue({ ok: true, result: makeConfig({ standalone: { enabled: true } }) })
    await act(async () => {
      emitOrganizationScopeChanged({ tenantId: 'bootstrap-tenant', organizationId: 'enabled-org' })
    })
    await flush()
    expect(apiCallMock).toHaveBeenCalledTimes(3)
    expect(mountStandaloneRuntime).toHaveBeenCalledTimes(2)
    unmount()
    expect(cleanup).toHaveBeenCalledTimes(2)
  })

  it('fetches the config once per scope across remounts', async () => {
    apiCallMock.mockResolvedValue({ ok: true, result: makeConfig({ standalone: { enabled: true } }) })
    const first = render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    first.unmount()
    render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(mountStandaloneRuntime).toHaveBeenCalledTimes(2)
  })

  it('stays inert and reports when the config request fails', async () => {
    apiCallMock.mockRejectedValue(new Error('network down'))
    const { container } = render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(container.innerHTML).toBe('')
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'guided_tours.bootstrap_failed' }),
    )
    expect(mountStandaloneRuntime).not.toHaveBeenCalled()
  })

  it('stays inert without reporting when the config endpoint denies access', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 403, result: null })
    render(<GuidedToursBootstrapWidget {...widgetProps} />)
    await flush()
    expect(reportTelemetryError).not.toHaveBeenCalled()
    expect(mountStandaloneRuntime).not.toHaveBeenCalled()
  })
})

describe('resolveGuidedTourDriver', () => {
  it('prefers embedded only when framed', () => {
    const config = makeConfig({
      embedded: { enabled: true, allowedOrigins: [], navAllowlist: [] },
      standalone: { enabled: true },
    })
    expect(resolveGuidedTourDriver(config, true)).toBe('embedded')
    expect(resolveGuidedTourDriver(config, false)).toBe('standalone')
  })

  it('falls back to standalone when framed without embedded mode', () => {
    expect(resolveGuidedTourDriver(makeConfig({ standalone: { enabled: true } }), true)).toBe('standalone')
  })

  it('returns null when nothing is active', () => {
    expect(resolveGuidedTourDriver(makeConfig(), false)).toBeNull()
  })
})
