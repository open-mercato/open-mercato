/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { registerApiRequestHeaderProvider } from '@open-mercato/ui/backend/utils/api'
import { usePathname } from 'next/navigation'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import {
  createAccessScopedOrganizationSwitcher,
  resetAcknowledgedOrganizationAdjustments,
} from '../components/AccessScopedOrganizationSwitcher'
import { componentOverrides, ORGANIZATION_SWITCHER_COMPONENT_ID } from '../widgets/components'

jest.mock('next/navigation', () => ({ usePathname: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/api', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/api')
  return { ...actual, registerApiRequestHeaderProvider: jest.fn(actual.registerApiRequestHeaderProvider) }
})

const apiCallMock = apiCall as jest.Mock
const usePathnameMock = usePathname as jest.Mock
const registerHeaderMock = registerApiRequestHeaderProvider as jest.Mock

const NORTH = '00000000-0000-4000-8000-0000000000a1'
const SOUTH = '00000000-0000-4000-8000-0000000000b2'

const UNADJUSTED = {
  adjusted: false,
  effectiveOrganizationId: null,
  effectiveOrganizationName: null,
  preferredOrganizationId: null,
  preferredOrganizationName: null,
  areaLabel: null,
  requiredFeatures: [],
}

const ADJUSTED = {
  adjusted: true,
  effectiveOrganizationId: SOUTH,
  effectiveOrganizationName: 'South Retail',
  preferredOrganizationId: NORTH,
  preferredOrganizationName: 'North Retail',
  areaLabel: 'Transport',
  requiredFeatures: ['transport.tours.view'],
}

function OssSwitcher({ initialOrganizationId }: { initialOrganizationId?: string }) {
  return <div data-testid="oss-switcher">{initialOrganizationId ?? 'none'}</div>
}

const Switcher = createAccessScopedOrganizationSwitcher(OssSwitcher)

function respondFor(pages: Record<string, unknown>) {
  apiCallMock.mockImplementation(async (url: string) => {
    const path = decodeURIComponent(new URL(url, 'http://localhost').searchParams.get('path') ?? '')
    return { ok: true, status: 200, result: pages[path] ?? UNADJUSTED, response: {} }
  })
}

function readSelectedOrganizationCookie(): string | null {
  const entry = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('om_selected_org='))
  return entry ? entry.slice('om_selected_org='.length) : null
}

describe('access scoped organization switcher', () => {
  beforeEach(() => {
    resetAcknowledgedOrganizationAdjustments()
    apiCallMock.mockReset()
    registerHeaderMock.mockClear()
    document.cookie = `om_selected_org=${NORTH}; path=/`
  })

  test('wraps the organization switcher handle', () => {
    expect(ORGANIZATION_SWITCHER_COMPONENT_ID).toBe('section:backend.organization-switcher')
    expect(ORGANIZATION_SWITCHER_COMPONENT_ID).toBe(ComponentReplacementHandles.section('backend', 'organization-switcher'))
    expect(componentOverrides).toHaveLength(1)
    expect(componentOverrides[0].target.componentId).toBe(ORGANIZATION_SWITCHER_COMPONENT_ID)
    expect('wrapper' in componentOverrides[0]).toBe(true)
  })

  test('without an adjustment renders exactly the OSS switcher and sends no header', async () => {
    usePathnameMock.mockReturnValue('/backend/customers')
    respondFor({})
    const plain = renderWithProviders(<OssSwitcher initialOrganizationId={NORTH} />)
    const plainHtml = plain.container.innerHTML
    plain.unmount()

    const wrapped = renderWithProviders(<Switcher initialOrganizationId={NORTH} />)
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    await act(async () => {})

    expect(wrapped.container.innerHTML).toBe(plainHtml)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(registerHeaderMock).not.toHaveBeenCalled()
  })

  test('shows the acknowledgment dialog once per adjusted page and keeps the preferred cookie', async () => {
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    respondFor({ '/backend/transport/tours': ADJUSTED })
    const view = renderWithProviders(<Switcher initialOrganizationId={NORTH} />)

    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('In Transport you work in South Retail. Your choice North Retail is kept for other areas.')
    expect(screen.getByTestId('oss-switcher').textContent).toBe(NORTH)
    expect(registerHeaderMock).toHaveBeenCalledWith('page-access:effective-organization', expect.any(Function))
    const provider = registerHeaderMock.mock.calls[registerHeaderMock.mock.calls.length - 1][1] as () => Record<string, string>
    expect(provider()).toEqual({ 'x-om-effective-organization': SOUTH })

    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readSelectedOrganizationCookie()).toBe(NORTH)

    usePathnameMock.mockReturnValue('/backend/customers')
    view.rerender(<Switcher initialOrganizationId={NORTH} />)
    await waitFor(() => expect(screen.queryByTestId('access-scopes-effective-organization')).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()

    usePathnameMock.mockReturnValue('/backend/transport/tours')
    view.rerender(<Switcher initialOrganizationId={NORTH} />)
    await screen.findByTestId('access-scopes-effective-organization')
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(readSelectedOrganizationCookie()).toBe(NORTH)
  })

  test('drops the previous page organization header as soon as the page changes', async () => {
    const actual = jest.requireActual('@open-mercato/ui/backend/utils/api') as {
      registerApiRequestHeaderProvider: typeof registerApiRequestHeaderProvider
    }
    const active = new Set<string>()
    registerHeaderMock.mockImplementation((id: string, provider: Parameters<typeof registerApiRequestHeaderProvider>[1]) => {
      active.add(id)
      const unregister = actual.registerApiRequestHeaderProvider(id, provider)
      return () => {
        active.delete(id)
        unregister()
      }
    })
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    respondFor({ '/backend/transport/tours': ADJUSTED })
    const view = renderWithProviders(<Switcher initialOrganizationId={NORTH} />)
    await screen.findByTestId('access-scopes-effective-organization')
    expect(active.has('page-access:effective-organization')).toBe(true)

    apiCallMock.mockImplementation(() => new Promise(() => undefined))
    usePathnameMock.mockReturnValue('/backend/customers')
    view.rerender(<Switcher initialOrganizationId={NORTH} />)

    expect(active.has('page-access:effective-organization')).toBe(false)
    expect(screen.queryByTestId('access-scopes-effective-organization')).toBeNull()
    registerHeaderMock.mockImplementation(actual.registerApiRequestHeaderProvider)
  })

  test('Escape acknowledges the dialog', async () => {
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    respondFor({ '/backend/transport/tours': ADJUSTED })
    renderWithProviders(<Switcher />)

    const dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  test('no dialog when the page is valid for the preferred selection', async () => {
    usePathnameMock.mockReturnValue('/backend/customers')
    respondFor({})
    renderWithProviders(<Switcher initialOrganizationId={NORTH} />)
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('access-scopes-effective-organization')).toBeNull()
  })
})
