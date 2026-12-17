/**
 * @jest-environment node
 * @jest-environment-options {"customExportConditions":["react-server","node","node-addons"]}
 */
import { Writable } from 'node:stream'
import { createElement, Fragment, type ReactNode } from 'react'
import {
  getSupportedLocales,
  registerSupportedLocalesResolver,
  resolveSupportedLocalesForRequest,
} from '@open-mercato/shared/lib/i18n/locale-registry'
import { resolveSupportedLocalesForServerRender } from '@open-mercato/shared/lib/i18n/server-render'
import type { resolveTenantSupportedLocales } from '../supported-locales'

const getValue = jest.fn()
const getAuthFromCookies = jest.fn()
const resolveAuthFromCookiesDetailed = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: () => getAuthFromCookies(),
  resolveAuthFromCookiesDetailed: () => resolveAuthFromCookiesDetailed(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ getValue }) }),
}))

const { renderToPipeableStream } = jest.requireActual<{
  renderToPipeableStream: (
    root: ReactNode,
    manifest: Record<string, unknown>,
    options: { onError: (error: unknown) => void },
  ) => { pipe: (destination: Writable) => void }
}>('next/dist/compiled/react-server-dom-webpack/server.node')

function renderFlight(root: ReactNode): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = new Writable({ write: (_chunk, _encoding, done) => done() })
    output.on('finish', resolve)
    output.on('error', reject)
    renderToPipeableStream(root, {}, { onError: reject }).pipe(output)
  })
}

async function renderTwoLocaleConsumers(expected: readonly string[]) {
  async function Consumer() {
    expect(await resolveSupportedLocalesForServerRender()).toEqual(expected)
    return null
  }

  await renderFlight(createElement(Fragment, null, createElement(Consumer), createElement(Consumer)))
}

beforeEach(() => {
  jest.clearAllMocks()
  getAuthFromCookies.mockResolvedValue({ tenantId: 'tenant-api' })
  getValue.mockImplementation(async (_module, _name, { scope }) => {
    if (scope.tenantId === 'tenant-pl') return ['pl']
    if (scope.tenantId === 'tenant-de') return ['de']
    return ['es']
  })
})

afterEach(() => registerSupportedLocalesResolver(null))

it('shares one tenant lookup per Flight render with a separately loaded API resolver', async () => {
  // Load the registered resolver and its dependencies as a separate server bundle
  // whose React cache is a no-op, as when an API route initializes DI last.
  jest.doMock('react', () => ({ cache: (load: () => unknown) => load }))
  try {
    jest.isolateModules(() => {
      const api = jest.requireActual<{ resolveTenantSupportedLocales: typeof resolveTenantSupportedLocales }>('../supported-locales')
      registerSupportedLocalesResolver(api.resolveTenantSupportedLocales)
    })
  } finally {
    jest.dontMock('react')
  }
  await expect(resolveSupportedLocalesForRequest()).resolves.toEqual(['en', 'es'])
  expect(getAuthFromCookies).toHaveBeenCalledTimes(1)
  expect(getValue).toHaveBeenCalledTimes(1)

  for (const locale of ['pl', 'de']) {
    getValue.mockClear()
    resolveAuthFromCookiesDetailed.mockResolvedValue({
      auth: { sub: 'staff', tenantId: `tenant-${locale}`, orgId: null },
      status: 'authenticated',
    })
    await renderTwoLocaleConsumers(['en', locale])
    expect(getValue).toHaveBeenCalledTimes(1)
    expect(getValue).toHaveBeenCalledWith('translations', 'supported_locales', {
      defaultValue: null,
      scope: { tenantId: `tenant-${locale}` },
    })
  }
  expect(getAuthFromCookies).toHaveBeenCalledTimes(1)
  expect(resolveAuthFromCookiesDetailed).toHaveBeenCalledTimes(2)
})

it('honors the registered overlay and the disabled resolver without changing their contract', async () => {
  const overlay = jest.fn(async () => ['pl'])
  registerSupportedLocalesResolver(overlay)
  await renderTwoLocaleConsumers(['en', 'pl'])
  expect(overlay.mock.calls).toEqual([[], []])

  registerSupportedLocalesResolver(null)
  await renderTwoLocaleConsumers(getSupportedLocales())
  expect(resolveAuthFromCookiesDetailed).not.toHaveBeenCalled()
  expect(getValue).not.toHaveBeenCalled()
})
