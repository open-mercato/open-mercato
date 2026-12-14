/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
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
    mockApiCallOrThrow.mockResolvedValue({
      result: {
        organizationId: 'org-1',
        organizationName: 'Acme Corp',
        tenantId: 'tenant-1',
        logoUrl: null,
        logoPreserveAspectRatio: false,
        updatedAt: '2026-12-14T10:00:00.000Z',
      },
    })
  })

  it('renders the file picker when attachments is enabled', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({
      organizationId: 'org-1',
      organizationName: 'Acme Corp',
      tenantId: 'tenant-1',
      logoUrl: '/api/attachments/file/11111111-1111-4111-8111-111111111111',
      logoPreserveAspectRatio: false,
      updatedAt: '2026-12-14T10:00:00.000Z',
    })

    renderWithQuery(<OrganizationBrandingClient attachmentsEnabled={true} />)

    expect(await screen.findByLabelText('Upload logo')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    const preview = screen.getByRole('img')
    expect(preview.getAttribute('src')).toBe('/api/attachments/file/11111111-1111-4111-8111-111111111111')
  })

  it('omits file upload controls and saves external logo URL without calling /api/attachments when disabled', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Acme Corp',
      tenantId: 'tenant-1',
      logoUrl: null,
      logoPreserveAspectRatio: false,
      updatedAt: '2026-12-14T10:00:00.000Z',
    })

    renderWithQuery(<OrganizationBrandingClient attachmentsEnabled={false} />)

    const urlInput = await screen.findByLabelText('Logo URL')
    expect(screen.queryByLabelText('Upload logo')).toBeNull()
    expect(screen.queryByText(/Uploaded files are stored as organization attachments/)).toBeNull()

    fireEvent.change(urlInput, { target: { value: 'https://example.com/brand.svg' } })
    expect(screen.getByRole('img').getAttribute('src')).toBe('https://example.com/brand.svg')

    fireEvent.click(screen.getByRole('button', { name: 'Save branding' }))

    await waitFor(() => {
      expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1)
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalledWith('/api/attachments', expect.anything(), expect.anything())
    expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      '/api/directory/organization-branding',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          logoUrl: 'https://example.com/brand.svg',
          logoPreserveAspectRatio: false,
        }),
      }),
      expect.anything(),
    )
  })

  it('suppresses stale attachment logo preview, shows guidance, and preserves stored URL on aspect-ratio-only save', async () => {
    const storedAttachmentUrl = '/api/attachments/file/22222222-2222-4222-8222-222222222222'
    mockReadApiResultOrThrow.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Acme Corp',
      tenantId: 'tenant-1',
      logoUrl: storedAttachmentUrl,
      logoPreserveAspectRatio: false,
      updatedAt: '2026-12-14T10:00:00.000Z',
    })

    renderWithQuery(<OrganizationBrandingClient attachmentsEnabled={false} />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('stored in Attachments, which is currently disabled')
    expect(screen.queryByRole('img')).toBeNull()

    const urlInput = screen.getByLabelText('Logo URL') as HTMLInputElement
    expect(urlInput.value).toBe(storedAttachmentUrl)

    fireEvent.click(screen.getByLabelText('Keep the aspect ratio'))
    fireEvent.click(screen.getByRole('button', { name: 'Save branding' }))

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledTimes(1)
    })
    expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1)
    expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      '/api/directory/organization-branding',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          logoUrl: storedAttachmentUrl,
          logoPreserveAspectRatio: true,
        }),
      }),
      expect.anything(),
    )

    // Clearing via reset button sends null logoUrl
    fireEvent.click(screen.getByRole('button', { name: 'Use default logo' }))
    await waitFor(() => {
      expect(mockApiCallOrThrow).toHaveBeenCalledTimes(2)
    })
    expect(mockApiCallOrThrow).toHaveBeenLastCalledWith(
      '/api/directory/organization-branding',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          logoUrl: null,
          logoPreserveAspectRatio: false,
        }),
      }),
      expect.anything(),
    )
  })

  it('server page wrapper passes isModuleEnabled("attachments") to client', () => {
    mockIsModuleEnabled.mockReturnValue(false)
    const element = OrganizationBrandingPage()
    expect(mockIsModuleEnabled).toHaveBeenCalledWith('attachments')
    expect(element.props).toEqual({ attachmentsEnabled: false })
  })
})
