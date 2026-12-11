/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { PageAccessProvider, type PageAccessContextValue } from '@open-mercato/ui/backend/access/PageAccessContext'
import { usePathname } from 'next/navigation'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import {
  createAccessScopedOrganizationSwitcher,
  resetAcknowledgedOrganizationAdjustments,
} from '../components/AccessScopedOrganizationSwitcher'
import { componentOverrides, ORGANIZATION_SWITCHER_COMPONENT_ID } from '../widgets/components'

jest.mock('next/navigation', () => ({ usePathname: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const apiCallMock = apiCall as jest.Mock
const usePathnameMock = usePathname as jest.Mock

const NORTH = '00000000-0000-4000-8000-0000000000a1'
const SOUTH = '00000000-0000-4000-8000-0000000000b2'

const UNADJUSTED: PageAccessContextValue = { effectiveOrganizationId: NORTH, requiredFeatures: ['customers.people.view'] }
const ADJUSTED: PageAccessContextValue = { effectiveOrganizationId: SOUTH, requiredFeatures: ['transport.tours.view'], adjusted: true }

function OssSwitcher({ initialOrganizationId }: { initialOrganizationId?: string }) {
  return <div data-testid="oss-switcher">{initialOrganizationId ?? 'none'}</div>
}

const Switcher = createAccessScopedOrganizationSwitcher(OssSwitcher)

function Layout({ page }: { page: PageAccessContextValue | null }) {
  return (
    <>
      <Switcher initialOrganizationId={NORTH} />
      {page ? <PageAccessProvider value={page}><span data-testid="page" /></PageAccessProvider> : null}
    </>
  )
}

function respondWithOrganizations() {
  apiCallMock.mockResolvedValue({
    ok: true,
    status: 200,
    result: {
      items: [{ id: NORTH, name: 'North Retail', depth: 0, selectable: true, children: [{ id: SOUTH, name: 'South Retail', depth: 1, selectable: true, children: [] }] }],
      selectedId: NORTH,
    },
    response: {},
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
    document.cookie = `om_selected_org=${NORTH}; path=/`
  })

  test('wraps the organization switcher handle', () => {
    expect(ORGANIZATION_SWITCHER_COMPONENT_ID).toBe('section:backend.organization-switcher')
    expect(ORGANIZATION_SWITCHER_COMPONENT_ID).toBe(ComponentReplacementHandles.section('backend', 'organization-switcher'))
    expect(componentOverrides).toHaveLength(3)
    expect(componentOverrides[0].target.componentId).toBe(ORGANIZATION_SWITCHER_COMPONENT_ID)
    expect('wrapper' in componentOverrides[0]).toBe(true)
  })

  test('without an adjusted page renders exactly the OSS switcher and loads nothing', async () => {
    usePathnameMock.mockReturnValue('/backend/customers')
    const plain = renderWithProviders(<OssSwitcher initialOrganizationId={NORTH} />)
    const plainHtml = plain.container.innerHTML
    plain.unmount()

    const wrapped = renderWithProviders(<Switcher initialOrganizationId={NORTH} />)
    await act(async () => {})
    expect(wrapped.container.innerHTML).toBe(plainHtml)
    wrapped.unmount()

    const withPage = renderWithProviders(<Layout page={UNADJUSTED} />)
    await act(async () => {})
    expect(screen.getByTestId('oss-switcher').textContent).toBe(NORTH)
    expect(screen.queryByTestId('access-scopes-effective-organization')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
    withPage.unmount()
  })

  test('shows the acknowledgment dialog once per adjusted page and keeps the preferred cookie', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(<Layout page={ADJUSTED} />)

    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('In this area you work in South Retail. Your choice North Retail is kept for other areas.'))
    expect(apiCallMock).toHaveBeenCalledWith('/api/directory/organization-switcher')
    expect(screen.getByTestId('oss-switcher').textContent).toBe(NORTH)
    expect(screen.getByTestId('access-scopes-effective-organization').textContent).toContain('South Retail')

    fireEvent.keyDown(dialog, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readSelectedOrganizationCookie()).toBe(NORTH)

    usePathnameMock.mockReturnValue('/backend/customers')
    view.rerender(<Layout page={UNADJUSTED} />)
    await waitFor(() => expect(screen.queryByTestId('access-scopes-effective-organization')).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()

    usePathnameMock.mockReturnValue('/backend/transport/tours')
    view.rerender(<Layout page={ADJUSTED} />)
    await screen.findByTestId('access-scopes-effective-organization')
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(readSelectedOrganizationCookie()).toBe(NORTH)
    view.unmount()
  })

  test('drops the hint as soon as the adjusted page unmounts', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(<Layout page={ADJUSTED} />)
    await screen.findByTestId('access-scopes-effective-organization')

    usePathnameMock.mockReturnValue('/backend/settings')
    view.rerender(<Layout page={null} />)
    await waitFor(() => expect(screen.queryByTestId('access-scopes-effective-organization')).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
    view.unmount()
  })

  test('names the All organizations preference', async () => {
    document.cookie = 'om_selected_org=__all__; path=/'
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(<Layout page={ADJUSTED} />)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('Your choice All organizations is kept for other areas.'))
    view.unmount()
  })

  test('names the area from the translated page title key', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(
      <Layout page={{ ...ADJUSTED, pageTitle: 'Tours', pageTitleKey: 'transport.tours.title' }} />,
      { dict: { 'transport.tours.title': 'Transport' } },
    )
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('In Transport you work in South Retail.'))
    view.unmount()
  })

  test('falls back to the page title when the title key has no translation', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(<Layout page={{ ...ADJUSTED, pageTitle: 'Tours', pageTitleKey: 'transport.tours.title' }} />)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('In Tours you work in South Retail.'))
    view.unmount()
  })

  test('names the area from a translated key even without a plain title', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(
      <Layout page={{ ...ADJUSTED, pageTitleKey: 'transport.tours.title' }} />,
      { dict: { 'transport.tours.title': 'Transport' } },
    )
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('In Transport you work in South Retail.'))
    view.unmount()
  })

  test('keeps the generic area wording when the key is untranslated and there is no title', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(<Layout page={{ ...ADJUSTED, pageTitleKey: 'transport.tours.title' }} />)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('In this area you work in South Retail.'))
    expect(dialog.textContent).not.toContain('transport.tours.title')
    view.unmount()
  })

  test('Escape acknowledges the dialog', async () => {
    respondWithOrganizations()
    usePathnameMock.mockReturnValue('/backend/transport/tours')
    const view = renderWithProviders(<Layout page={ADJUSTED} />)

    const dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    view.unmount()
  })
})
