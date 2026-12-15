/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const mockReadApiResultOrThrow = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockFlash = jest.fn()
const mockRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
const mockIsModuleEnabled = jest.fn()

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (...args: unknown[]) => mockIsModuleEnabled(...args),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, description }: { title: string; description?: string }) => (
    <div>
      <h1>{title}</h1>
      {description ? <p>{description}</p> : null}
    </div>
  ),
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: mockRunMutation }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  withScopedApiRequestHeaders: (_headers: unknown, fn: () => unknown) => fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: () => false,
}))

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div role="alert">{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>((props, ref) => (
    <input ref={ref} {...props} />
  )),
}))

jest.mock('@open-mercato/ui/primitives/switch-field', () => ({
  SwitchField: ({
    id,
    label,
    checked,
    disabled,
    onCheckedChange,
  }: {
    id: string
    label: string
    checked: boolean
    disabled?: boolean
    onCheckedChange: (next: boolean) => void
  }) => (
    <label htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange(event.currentTarget.checked)}
      />
      {label}
    </label>
  ),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1', tenantId: 'tenant-1' }),
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  getCurrentOrganizationScopeVersion: () => 1,
}))

import { OrganizationBrandingClient } from '../OrganizationBrandingClient'
import OrganizationBrandingPage from '../../backend/directory/branding/page'

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}

describe('OrganizationBrandingClient', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders the full branding customization form when attachments is enabled', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Acme Corp',
      tenantId: 'tenant-1',
      logoUrl: '/api/attachments/file/11111111-1111-4111-8111-111111111111',
      logoPreserveAspectRatio: false,
      updatedAt: '2026-12-14T10:00:00.000Z',
    })

    renderWithQuery(<OrganizationBrandingClient uploadUrl="/api/attachments" />)

    expect(await screen.findByLabelText('Upload logo')).toBeTruthy()
    expect(screen.getByLabelText('Logo URL')).toBeTruthy()
    expect(screen.getByLabelText('Keep the aspect ratio')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save branding' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Use default logo' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    const preview = screen.getByRole('img')
    expect(preview.getAttribute('src')).toBe('/api/attachments/file/11111111-1111-4111-8111-111111111111')
  })

  it('shows only the default-logo notice with no customization controls or requests when attachments is disabled', () => {
    renderWithQuery(<OrganizationBrandingClient uploadUrl={null} />)

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('default Open Mercato logo is used while the Attachments module is disabled')
    expect(screen.queryByLabelText('Upload logo')).toBeNull()
    expect(screen.queryByLabelText('Logo URL')).toBeNull()
    expect(screen.queryByLabelText('Keep the aspect ratio')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save branding' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Use default logo' })).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it.each([
    { enabled: false, uploadUrl: null },
    { enabled: true, uploadUrl: '/api/attachments' },
  ])('supplies the upload route only when Attachments is enabled ($enabled)', ({ enabled, uploadUrl }) => {
    mockIsModuleEnabled.mockReturnValue(enabled)
    const element = OrganizationBrandingPage()
    expect(mockIsModuleEnabled).toHaveBeenCalledWith('attachments')
    expect(element.props).toEqual({ uploadUrl })
  })
})
