/**
 * @jest-environment jsdom
 *
 * The switcher asks the registered organization-switch guards (unsaved forms, running bulk
 * operations) before it changes the selected organization, and changes nothing when one cancels.
 */
import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const apiCallMock = jest.fn()
const confirmOrganizationSwitchMock = jest.fn()
const emitOrganizationScopeChangedMock = jest.fn()

const router = { refresh: jest.fn(), push: jest.fn() }
const translate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useRouter: () => router,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({
  OrganizationSelect: () => <div data-testid="organization-select" />,
}))

jest.mock('@open-mercato/core/modules/directory/components/TenantSelect', () => ({
  TenantSelect: () => <div data-testid="tenant-select" />,
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  confirmOrganizationSwitch: () => confirmOrganizationSwitchMock(),
  emitOrganizationScopeChanged: (...args: unknown[]) => emitOrganizationScopeChangedMock(...args),
  subscribeOrganizationScopeSync: jest.fn(() => () => {}),
}))

import OrganizationSwitcher from '../OrganizationSwitcher'

const tenantId = '11111111-1111-4111-8111-111111111111'
const firstOrganizationId = '22222222-2222-4222-8222-222222222222'
const secondOrganizationId = '33333333-3333-4333-8333-333333333333'

function clearCookies() {
  for (const entry of document.cookie.split(';')) {
    const name = entry.split('=')[0]?.trim()
    if (name) document.cookie = `${name}=; path=/; max-age=0`
  }
}

function readSelectedOrgCookie(): string | null {
  for (const entry of document.cookie.split(';')) {
    const trimmed = entry.trim()
    if (trimmed.startsWith('om_selected_org=')) return decodeURIComponent(trimmed.slice('om_selected_org='.length))
  }
  return null
}

async function openSwitcherAndPickSecondOrganization() {
  render(<OrganizationSwitcher />)
  await waitFor(() => expect(readSelectedOrgCookie()).toBe(firstOrganizationId))
  fireEvent.click(await screen.findByRole('button', { name: /First org/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Second org' }))
  await act(async () => {})
}

describe('OrganizationSwitcher switch guards', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearCookies()
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: firstOrganizationId, name: 'First org', depth: 0, selectable: true, children: [] },
          { id: secondOrganizationId, name: 'Second org', depth: 0, selectable: true, children: [] },
        ],
        selectedId: firstOrganizationId,
        canManage: false,
        tenantId,
        tenants: [{ id: tenantId, name: 'Tenant', isActive: true }],
        isSuperAdmin: false,
      },
    })
  })

  it('keeps the current organization when a guard cancels the switch', async () => {
    confirmOrganizationSwitchMock.mockResolvedValue(false)

    await openSwitcherAndPickSecondOrganization()

    expect(confirmOrganizationSwitchMock).toHaveBeenCalledTimes(1)
    expect(readSelectedOrgCookie()).toBe(firstOrganizationId)
    expect(emitOrganizationScopeChangedMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: secondOrganizationId }),
      undefined,
    )
  })

  it('switches the organization once every guard allows it', async () => {
    confirmOrganizationSwitchMock.mockResolvedValue(true)

    await openSwitcherAndPickSecondOrganization()

    await waitFor(() => expect(readSelectedOrgCookie()).toBe(secondOrganizationId))
    expect(confirmOrganizationSwitchMock).toHaveBeenCalledTimes(1)
    expect(router.refresh).toHaveBeenCalled()
  })
})
