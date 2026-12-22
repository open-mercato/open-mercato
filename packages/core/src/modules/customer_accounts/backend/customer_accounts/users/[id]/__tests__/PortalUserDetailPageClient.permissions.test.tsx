/** @jest-environment jsdom */
import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { PortalUserDetailPageClient } from '../PortalUserDetailPageClient'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

let mockChrome: { isReady: boolean; payload?: { grantedFeatures?: string[] } }

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: () => mockChrome }))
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
  apiCall: jest.fn(async () => ({ ok: true, result: { items: [] } })),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, operation: () => unknown) => operation(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => false), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({ InjectionSpot: () => null }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => unknown }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

const user = {
  id: 'user-1', displayName: 'Portal reader', email: 'reader@example.com',
  emailVerifiedAt: '2026-01-01T00:00:00Z', isActive: true, lastLoginAt: null,
  personEntityId: null, customerEntityId: null, createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z', roles: [],
  sessions: [{ id: 'session-1', ipAddress: '192.0.2.1', userAgent: 'Test browser',
    lastUsedAt: null, createdAt: '2026-01-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z' }],
}

const translations = {}
const renderOptions = {
  wrapper: ({ children }: { children: ReactNode }) => (
    <I18nProvider locale="en" dict={translations}>{children}</I18nProvider>
  ),
}

function expectNoSecurityControls() {
  for (const name of ['Change sign-in email', 'Reset Password', 'Send Reset Link', 'Revoke']) {
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  }
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(readApiResultOrThrow).mockResolvedValue(user)
})

it.each([
  ['view-only', { isReady: true, payload: { grantedFeatures: ['customer_accounts.view'] } }],
  ['unready with cached manage grant', { isReady: false, payload: { grantedFeatures: ['*'] } }],
  ['unknown payload', { isReady: true }],
  ['unknown grants', { isReady: true, payload: {} }],
])('keeps detail readable without security controls for %s', async (_label, chrome) => {
  mockChrome = chrome
  render(<PortalUserDetailPageClient params={{ id: user.id }} portalOrigin="https://portal.example.com" />, renderOptions)
  expect(await screen.findByRole('heading', { name: user.displayName })).toBeInTheDocument()
  expect(screen.getByText(user.email)).toBeInTheDocument()
  expect(screen.getByText('192.0.2.1')).toBeInTheDocument()
  expectNoSecurityControls()
})

it.each([undefined, {}])('fails closed when ready without feature grants (%j)', async (payload) => {
  mockChrome = { isReady: true, payload }
  render(<PortalUserDetailPageClient params={{ id: user.id }} portalOrigin="https://portal.example.com" />, renderOptions)
  expect(await screen.findByRole('heading', { name: user.displayName })).toBeInTheDocument()
  expectNoSecurityControls()
})

it.each(['customer_accounts.manage', 'customer_accounts.*', '*'])('retains security controls for %s and removes an open reset dialog when permission is lost', async (grant) => {
  mockChrome = { isReady: true, payload: { grantedFeatures: [grant] } }
  const { rerender } = render(<PortalUserDetailPageClient params={{ id: user.id }} portalOrigin="https://portal.example.com" />, renderOptions)
  const reset = await screen.findByRole('button', { name: 'Reset Password' })
  expect(screen.getByRole('button', { name: 'Change sign-in email' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Send Reset Link' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Revoke' })).toBeEnabled()
  fireEvent.click(reset)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  expect(screen.getByLabelText('New Password')).toBeInTheDocument()
  mockChrome = { isReady: false, payload: { grantedFeatures: [grant] } }
  rerender(<PortalUserDetailPageClient params={{ id: user.id }} portalOrigin="https://portal.example.com" />)
  expectNoSecurityControls()
  expect(screen.getByRole('heading', { name: user.displayName })).toBeInTheDocument()
})

it('returns keyboard focus to the Change sign-in email trigger when ChangeEmailDialog is dismissed via Cancel or Escape', async () => {
  mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.manage'] } }
  render(<PortalUserDetailPageClient params={{ id: user.id }} portalOrigin="https://portal.example.com" />, renderOptions)
  const trigger = await screen.findByRole('button', { name: 'Change sign-in email' })

  trigger.focus()
  fireEvent.click(trigger)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(document.activeElement).toBe(trigger)

  fireEvent.click(trigger)
  const input = screen.getByLabelText('New email address')
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(document.activeElement).toBe(trigger)
})

describe('CRM linked record name lookups', () => {
  const linkedUser = {
    ...user,
    personEntityId: 'person-1',
    customerEntityId: 'company-1',
  }

  beforeEach(() => {
    jest.mocked(readApiResultOrThrow).mockResolvedValue(linkedUser)
    jest.mocked(apiCall).mockImplementation(async (url) => {
      if (url === '/api/customers/people/person-1') {
        return { ok: true, status: 200, result: { person: { id: 'person-1', displayName: 'Jane Doe' } } } as never
      }
      if (url === '/api/customers/companies/company-1') {
        return { ok: true, status: 200, result: { company: { id: 'company-1', displayName: 'Acme Inc' } } } as never
      }
      return { ok: true, status: 200, result: { items: [] } } as never
    })
  })

  it.each([
    ['view-only without CRM grants', { isReady: true, payload: { grantedFeatures: ['customer_accounts.view'] } }],
    ['unready chrome even with wildcard grant', { isReady: false, payload: { grantedFeatures: ['*'] } }],
    ['ready chrome without payload', { isReady: true }],
    ['ready chrome without grantedFeatures', { isReady: true, payload: {} }],
  ])('skips CRM name lookups and keeps raw ids for %s', async (_label, chrome) => {
    mockChrome = chrome
    render(<PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />, renderOptions)

    expect(await screen.findByRole('heading', { name: linkedUser.displayName })).toBeInTheDocument()
    expect(screen.getByText('person-1')).toBeInTheDocument()
    expect(screen.getByText('company-1')).toBeInTheDocument()
    expect(jest.mocked(apiCall)).not.toHaveBeenCalled()
  })

  it('waits until chrome is ready and fetches only the permitted company lookup', async () => {
    mockChrome = { isReady: false }
    const { rerender } = render(
      <PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />,
      renderOptions,
    )

    expect(await screen.findByRole('heading', { name: linkedUser.displayName })).toBeInTheDocument()
    expect(jest.mocked(apiCall)).not.toHaveBeenCalled()

    mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view', 'customers.companies.view'] } }
    rerender(<PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />)

    expect(await screen.findByText('Acme Inc')).toBeInTheDocument()
    expect(screen.getByText('person-1')).toBeInTheDocument()
    expect(jest.mocked(apiCall).mock.calls.map(([url]) => url)).toEqual(['/api/customers/companies/company-1'])
  })

  it('fetches only the linked person when only customers.people.view is granted', async () => {
    mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view', 'customers.people.view'] } }
    render(<PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />, renderOptions)

    expect(await screen.findByText('Jane Doe')).toBeInTheDocument()
    expect(screen.getByText('company-1')).toBeInTheDocument()
    expect(jest.mocked(apiCall).mock.calls.map(([url]) => url)).toEqual(['/api/customers/people/person-1'])
  })

  it.each(['customers.companies.*', 'customers.*', '*'])('resolves company name for wildcard grant %s', async (grant) => {
    mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view', grant] } }
    render(<PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />, renderOptions)

    expect(await screen.findByText('Acme Inc')).toBeInTheDocument()
    expect(jest.mocked(apiCall).mock.calls.map(([url]) => url)).toContain('/api/customers/companies/company-1')
  })

  it.each(['customers.people.*', 'customers.*', '*'])('resolves person name for wildcard grant %s', async (grant) => {
    mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view', grant] } }
    render(<PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />, renderOptions)

    expect(await screen.findByText('Jane Doe')).toBeInTheDocument()
    expect(jest.mocked(apiCall).mock.calls.map(([url]) => url)).toContain('/api/customers/people/person-1')
  })

  it('clears resolved CRM names when view grants are revoked', async () => {
    mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view', 'customers.*'] } }
    const { rerender } = render(
      <PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />,
      renderOptions,
    )

    expect(await screen.findByText('Jane Doe')).toBeInTheDocument()
    expect(await screen.findByText('Acme Inc')).toBeInTheDocument()

    mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view'] } }
    rerender(<PortalUserDetailPageClient params={{ id: linkedUser.id }} portalOrigin="https://portal.example.com" />)

    await waitFor(() => {
      expect(screen.getByText('person-1')).toBeInTheDocument()
      expect(screen.getByText('company-1')).toBeInTheDocument()
    })
  })
})
