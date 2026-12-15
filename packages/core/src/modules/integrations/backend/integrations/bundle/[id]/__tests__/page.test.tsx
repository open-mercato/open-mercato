/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import BundleConfigPage from '../page'

const apiCallMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return {
    ...actual,
    apiCall: (...args: unknown[]) => apiCallMock(...args),
    withScopedApiRequestHeaders: (
      _headers: Record<string, string>,
      operation: () => Promise<unknown>,
    ) => operation(),
  }
})

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

const bundleDetail = {
  integration: { id: 'storage_s3', title: 'Storage bundle' },
  bundle: { id: 'storage_s3', title: 'Storage bundle', credentials: { fields: [] } },
  bundleIntegrations: [],
  state: { isEnabled: true },
  hasCredentials: false,
}

beforeEach(() => {
  apiCallMock.mockReset()
  apiCallMock.mockResolvedValue({ ok: true, result: bundleDetail })
})

describe('BundleConfigPage route id resolution', () => {
  it('loads the bundle using the id from the params prop', async () => {
    renderWithProviders(<BundleConfigPage params={{ id: 'storage_s3' }} />)

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/integrations/storage_s3',
        undefined,
        { fallback: null },
      )
    })
  })

  it('shows an error and issues no request when the id is missing', async () => {
    renderWithProviders(<BundleConfigPage params={{}} />)

    await waitFor(() => {
      expect(screen.getByText('integrations.detail.loadError')).toBeInTheDocument()
    })
    expect(apiCallMock).not.toHaveBeenCalled()
  })
})

describe('BundleConfigPage unreadable credentials', () => {
  const bundleWithSecret = {
    ...bundleDetail,
    bundle: {
      ...bundleDetail.bundle,
      credentials: {
        fields: [
          { key: 'authMode', label: 'Authentication', type: 'select', options: [{ value: 'access_keys', label: 'Access keys' }, { value: 'ambient', label: 'Ambient' }] },
          { key: 'accessKeyId', label: 'Access Key', type: 'text', visibleWhen: { field: 'authMode', equals: 'access_keys' } },
        ],
      },
    },
  }

  function mockCredentialsRead(reply: { ok: boolean; status: number; result: unknown }) {
    apiCallMock.mockImplementation(async (url: string) => (
      url.endsWith('/credentials') ? reply : { ok: true, status: 200, result: bundleWithSecret }
    ))
  }

  it('shows the banner and no save button during a key outage', async () => {
    mockCredentialsRead({ ok: false, status: 503, result: null })
    renderWithProviders(<BundleConfigPage params={{ id: 'storage_s3' }} />)

    expect(await screen.findByTestId('integration-credentials-read-state-banner'))
      .toHaveTextContent('integrations.detail.credentials.unavailable')
    expect(screen.queryByRole('button', { name: 'integrations.detail.credentials.save' })).toBeNull()
  })

  it('keeps the S3 access key fields shown when the stored credentials cannot be opened', async () => {
    mockCredentialsRead({ ok: true, status: 200, result: { credentials: {}, storedCredentialsUnreadable: true } })
    renderWithProviders(<BundleConfigPage params={{ id: 'storage_s3' }} />)

    await screen.findByTestId('integration-credentials-read-state-banner')
    expect(screen.getByText('Access Key')).toBeInTheDocument()
  })
})
