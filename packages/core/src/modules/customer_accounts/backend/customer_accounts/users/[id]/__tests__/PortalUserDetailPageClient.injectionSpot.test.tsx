/** @jest-environment jsdom */
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { PortalUserDetailPageClient } from '../PortalUserDetailPageClient'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

const mockTranslate = (key: string, fallback?: string) => fallback ?? key
let mockChrome: { isReady: boolean; payload?: { grantedFeatures?: string[] } }

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useLocale: () => 'en', useT: () => mockTranslate }))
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
const mockInjectionSpot = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: (props: { spotId: string; context: unknown }) => {
    mockInjectionSpot(props)
    return <div data-testid="injection-spot" data-spot-id={props.spotId} />
  },
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => unknown }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

const user = {
  id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', displayName: 'Portal reader', email: 'reader@example.com',
  emailVerifiedAt: '2026-01-01T00:00:00Z', isActive: true, lastLoginAt: null,
  personEntityId: null, customerEntityId: null, createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z', roles: [], sessions: [],
}

beforeEach(() => {
  jest.clearAllMocks()
  mockChrome = { isReady: true, payload: { grantedFeatures: ['customer_accounts.view'] } }
  jest.mocked(readApiResultOrThrow).mockResolvedValue(user)
})

it('renders the sections injection spot with the user, tenant and organization context', async () => {
  render(<PortalUserDetailPageClient params={{ id: user.id }} portalOrigin="https://portal.example.com" />)
  const spot = await screen.findByTestId('injection-spot')
  expect(spot).toHaveAttribute('data-spot-id', 'customer_accounts.portal-user.detail:sections')
  expect(mockInjectionSpot).toHaveBeenLastCalledWith(expect.objectContaining({
    spotId: 'customer_accounts.portal-user.detail:sections',
    context: { customerUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
  }))
})
