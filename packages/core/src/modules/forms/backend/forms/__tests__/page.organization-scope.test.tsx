/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../../../i18n/en.json'

const pushMock = jest.fn()
const apiCallMock = jest.fn()
const flashMock = jest.fn()
const confirmMock = jest.fn()
const confirmOrganizationSwitchMock = jest.fn(async () => true)
const emitOrganizationScopeChangedMock = jest.fn()
const requestOrganizationScopeSyncMock = jest.fn(() => true)

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/forms',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => ['', jest.fn()],
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return {
    ...actual,
    apiCall: (...args: unknown[]) => apiCallMock(...args),
  }
})

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => false,
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  confirmOrganizationSwitch: () => confirmOrganizationSwitchMock(),
  emitOrganizationScopeChanged: (...args: unknown[]) => emitOrganizationScopeChangedMock(...args),
  getCurrentOrganizationScope: () => ({ organizationId: null, tenantId: '11111111-1111-4111-8111-111111111111' }),
  readPersistedTenantId: () => '11111111-1111-4111-8111-111111111111',
  requestOrganizationScopeSync: () => requestOrganizationScopeSyncMock(),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items = [] }: { items?: Array<{ id?: string; label: string; onSelect?: () => void }> }) => (
    <div>
      {items.map((item) => (
        <button key={item.id ?? item.label} type="button" onClick={() => item.onSelect?.()}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

import FormsListPage from '../page'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const PARENT_ORG_ID = '22222222-2222-4222-8222-222222222221'
const CHILD_ORG_ID = '22222222-2222-4222-8222-222222222222'
const PARENT_FORM_ID = '33333333-3333-4333-8333-333333333331'
const CHILD_FORM_ID = '33333333-3333-4333-8333-333333333332'

const NOW = '2026-11-10T00:00:00.000Z'

const parentFormRow = {
  id: PARENT_FORM_ID,
  organizationId: PARENT_ORG_ID,
  key: 'parent_form',
  name: 'Parent Org Form',
  description: null,
  status: 'active' as const,
  defaultLocale: 'en',
  supportedLocales: ['en'],
  currentPublishedVersionId: null,
  currentPublishedVersionNumber: 1,
  draftVersionId: null,
  createdAt: NOW,
  updatedAt: NOW,
}

const childFormRow = {
  id: CHILD_FORM_ID,
  organizationId: CHILD_ORG_ID,
  key: 'child_form',
  name: 'Child Org Form',
  description: null,
  status: 'draft' as const,
  defaultLocale: 'en',
  supportedLocales: ['en'],
  currentPublishedVersionId: null,
  currentPublishedVersionNumber: null,
  draftVersionId: null,
  createdAt: NOW,
  updatedAt: NOW,
}

describe('FormsListPage organization scope navigation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    confirmOrganizationSwitchMock.mockResolvedValue(true)
    confirmMock.mockResolvedValue(true)
    document.cookie = 'om_selected_org=; path=/; max-age=0'
  })

  it('shows owning organizations under All organizations, switches scope before opening a form, and requires a switch before archiving', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/forms?')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [parentFormRow, childFormRow],
            total: 2,
            page: 1,
            pageSize: 20,
            totalPages: 1,
            selectedOrganizationId: null,
          },
        }
      }
      if (url === '/api/directory/organization-switcher') {
        return {
          ok: true,
          status: 200,
          result: {
            items: [
              {
                id: PARENT_ORG_ID,
                name: 'Parent Org',
                children: [{ id: CHILD_ORG_ID, name: 'Child Org', children: [] }],
              },
            ],
          },
        }
      }
      return { ok: true, status: 200, result: {} }
    })

    renderWithProviders(<FormsListPage />, { dict: enDict })

    await waitFor(() => expect(screen.getByText('Child Org Form')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Child Org')).toBeInTheDocument())
    expect(screen.getByText('Parent Org')).toBeInTheDocument()

    // Archiving under All organizations must NOT send DELETE and must warn the user to switch first.
    const archiveButtons = screen.getAllByRole('button', { name: 'Archive' })
    fireEvent.click(archiveButtons[1])

    await waitFor(() => {
      expect(flashMock).toHaveBeenCalledWith(
        'Switch to Child Org before archiving this form.',
        'warning',
      )
    })
    expect(confirmMock).not.toHaveBeenCalled()
    expect(apiCallMock).not.toHaveBeenCalledWith(
      expect.stringContaining(`/api/forms/${CHILD_FORM_ID}`),
      expect.objectContaining({ method: 'DELETE' }),
    )

    // Clicking the child form link switches organization scope to Child Org before routing to detail.
    fireEvent.click(screen.getByRole('link', { name: 'Child Org Form' }))

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith(`/backend/forms/${CHILD_FORM_ID}`)
    })
    expect(document.cookie).toContain(`om_selected_org=${encodeURIComponent(CHILD_ORG_ID)}`)
    expect(emitOrganizationScopeChangedMock).toHaveBeenCalledWith({
      organizationId: CHILD_ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(requestOrganizationScopeSyncMock).toHaveBeenCalled()
  })

  it('keeps concrete selection clean without switching scope or blocking archive', async () => {
    apiCallMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.startsWith('/api/forms?')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [parentFormRow],
            total: 1,
            page: 1,
            pageSize: 20,
            totalPages: 1,
            selectedOrganizationId: PARENT_ORG_ID,
          },
        }
      }
      if (url === `/api/forms/${PARENT_FORM_ID}` && init?.method === 'DELETE') {
        return { ok: true, status: 200, result: { ok: true, updatedAt: NOW } }
      }
      return { ok: true, status: 200, result: {} }
    })

    renderWithProviders(<FormsListPage />, { dict: enDict })

    await waitFor(() => expect(screen.getByText('Parent Org Form')).toBeInTheDocument())
    expect(screen.queryByText('Organization')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Switch to organization' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        `/api/forms/${PARENT_FORM_ID}`,
        expect.objectContaining({ method: 'DELETE' }),
      )
    })
    expect(emitOrganizationScopeChangedMock).not.toHaveBeenCalled()
  })
})
