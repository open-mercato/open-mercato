/** @jest-environment jsdom */
import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PortalUserDetailPageClient } from '../PortalUserDetailPageClient'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useLocale: () => 'en', useT: () => mockTranslate }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    isReady: true,
    payload: { grantedFeatures: ['customer_accounts.view', 'customer_accounts.manage'] },
  }),
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('next/link', () => ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>)
jest.mock('@open-mercato/ui/backend/forms', () => ({
  FormHeader: ({ title }: { title: ReactNode }) => <h1>{title}</h1>,
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  RecordNotFoundState: () => <div>Not found</div>,
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, operation: () => unknown) => operation(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => false), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => unknown }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

const baseUser = {
  id: 'user-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  displayName: 'Portal User',
  email: 'portal@example.test',
  emailVerifiedAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  lastLoginAt: '2026-12-30T09:00:00.000Z',
  personEntityId: null,
  customerEntityId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-12-30T09:00:00.000Z',
  roles: [],
  sessions: [
    {
      id: 'session-1',
      ipAddress: '198.51.100.10',
      userAgent: 'TestBrowser/1.0',
      lastUsedAt: '2026-12-30T09:30:00.000Z',
      createdAt: '2026-12-30T09:00:00.000Z',
      expiresAt: '2027-01-29T09:00:00.000Z',
    },
  ],
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ ...baseUser, sessions: [...baseUser.sessions] })
  jest.mocked(apiCall).mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT' && url.includes('/api/customer_accounts/admin/users/user-1')) {
      return { ok: true, status: 200, result: { ok: true, updatedAt: '2026-12-30T10:00:00.000Z' } } as never
    }
    return { ok: true, status: 200, result: { items: [] } } as never
  })
})

describe('PortalUserDetailPageClient deactivation sessions state (#14965)', () => {
  it('clears the rendered Active Sessions list immediately when saving with Active toggled off', async () => {
    render(<PortalUserDetailPageClient params={{ id: 'user-1' }} portalOrigin="https://portal.example.test" />)

    expect(await screen.findByText('TestBrowser/1.0')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Active'))
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => {
      expect(screen.queryByText('TestBrowser/1.0')).not.toBeInTheDocument()
    })
    expect(screen.getByText('No active sessions')).toBeInTheDocument()
  })

  it('keeps rendered Active Sessions intact when saving without deactivating the user', async () => {
    render(<PortalUserDetailPageClient params={{ id: 'user-1' }} portalOrigin="https://portal.example.test" />)

    expect(await screen.findByText('TestBrowser/1.0')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Display Name'), { target: { value: 'Renamed Portal User' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledWith(
        '/api/customer_accounts/admin/users/user-1',
        expect.objectContaining({ method: 'PUT' }),
      )
    })
    expect(screen.getByText('TestBrowser/1.0')).toBeInTheDocument()
  })
})
