/**
 * @jest-environment jsdom
 */

import type React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import SsoConfigDetailPage from '../backend/sso/config/[id]/page'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/forms', () => ({
  FormHeader: ({ title, actionsContent }: { title: string; actionsContent?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actionsContent}
    </header>
  ),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

const apiCallMock = apiCall as jest.Mock
const apiCallOrThrowMock = apiCallOrThrow as jest.Mock
const flashMock = flash as jest.Mock

const BASE_CONFIG = {
  id: 'config-1',
  name: 'Northwind SSO',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  protocol: 'oidc',
  issuer: 'https://idp.northwind.example',
  clientId: 'client-1',
  hasClientSecret: true,
  allowedDomains: [] as string[],
  domainProofs: [] as unknown[],
  domainOwnershipVerificationDisabled: false,
  isSuperAdmin: false,
  jitEnabled: true,
  autoLinkByEmail: true,
  isActive: false,
  ssoRequired: false,
  appRoleMappings: {},
  hasActiveScimTokens: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
}

function respond(result: unknown, status = 200) {
  return { ok: status < 400, status, result, response: {}, cacheStatus: null }
}

describe('SSO Domains tab verification flow (SSO-D1, SSO-D2, SSO-D3)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('validates invalid input keeping focus, issues a challenge on add, retries after not_found, and completes verification', async () => {
    let currentConfig = { ...BASE_CONFIG }
    const pendingProof = {
      id: 'proof-1',
      domain: 'northwind.example',
      status: 'pending',
      recordType: 'TXT',
      recordName: '_open-mercato-sso.northwind.example',
      recordValue: 'open-mercato-sso-verify=0123456789abcdef0123456789abcdef01234567',
      challengeVersion: 1,
      expiresAt: '2026-12-05T12:00:00.000Z',
      verifiedAt: null,
      releasedAt: null,
      lastCheckAt: null,
      lastCheckStatus: null,
      updatedAt: '2026-12-02T12:00:00.000Z',
    }
    const notFoundProof = {
      ...pendingProof,
      lastCheckAt: '2026-12-02T12:01:00.000Z',
      lastCheckStatus: 'not_found',
      updatedAt: '2026-12-02T12:01:00.000Z',
    }
    const verifiedProof = {
      ...pendingProof,
      status: 'verified',
      recordValue: null,
      verifiedAt: '2026-12-02T12:02:00.000Z',
      lastCheckAt: '2026-12-02T12:02:00.000Z',
      lastCheckStatus: 'verified',
      updatedAt: '2026-12-02T12:02:00.000Z',
    }

    apiCallMock.mockImplementation(async () => respond(currentConfig))

    let verifyCount = 0
    apiCallOrThrowMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/domains')) {
        currentConfig = {
          ...currentConfig,
          allowedDomains: ['northwind.example'],
          domainProofs: [{ ...pendingProof, status: 'unverified', recordValue: null }],
        }
        return respond({
          domains: ['northwind.example'],
          domainProofs: currentConfig.domainProofs,
          proof: currentConfig.domainProofs[0],
        })
      }
      if (url.endsWith('/domains/challenge')) {
        currentConfig = {
          ...currentConfig,
          allowedDomains: ['northwind.example'],
          domainProofs: [pendingProof],
        }
        return respond({ proof: pendingProof, domainProofs: [pendingProof] })
      }
      if (url.endsWith('/domains/verify')) {
        verifyCount += 1
        if (verifyCount === 1) {
          currentConfig = { ...currentConfig, domainProofs: [notFoundProof] }
          return respond({ verified: false, checkOutcome: 'not_found', proof: notFoundProof, domainProofs: [notFoundProof] })
        }
        currentConfig = { ...currentConfig, domainProofs: [verifiedProof] }
        return respond({ verified: true, checkOutcome: 'verified', proof: verifiedProof, domainProofs: [verifiedProof] })
      }
      return respond({})
    })

    renderWithProviders(<SsoConfigDetailPage params={{ id: 'config-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Domains' }))

    const input = screen.getByPlaceholderText('example.com')
    fireEvent.change(input, { target: { value: 'invalid domain!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('alert').textContent).toContain('Invalid domain format')
    expect(document.activeElement).toBe(input)

    fireEvent.change(input, { target: { value: 'northwind.example' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(screen.getByTestId('sso-domain-proof-panel')).toBeTruthy())
    expect(screen.getByTestId('sso-domain-proof-record-name').textContent).toBe('_open-mercato-sso.northwind.example')
    expect(screen.getByTestId('sso-domain-proof-record-value').textContent).toBe(pendingProof.recordValue)

    fireEvent.click(screen.getByTestId('sso-domain-verify-button'))
    await waitFor(() => expect(screen.getByTestId('sso-domain-proof-notice').textContent).toContain('DNS record not found yet'))
    expect(screen.getByTestId('sso-domain-verify-button').textContent).toBe('Retry verification')

    fireEvent.click(screen.getByTestId('sso-domain-verify-button'))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Domain ownership verified for northwind.example', 'success'))
    await waitFor(() => expect(screen.queryByTestId('sso-domain-proof-panel')).toBeNull())
    expect(screen.getByTestId('sso-domain-row-northwind.example').textContent).toContain('Verified')
  })

  it('shows active-unverified readiness alert for existing active configuration with no verified domains', async () => {
    apiCallMock.mockResolvedValue(
      respond({
        ...BASE_CONFIG,
        isActive: true,
        allowedDomains: ['legacy.example'],
        domainProofs: [
          {
            id: null,
            domain: 'legacy.example',
            status: 'unverified',
            recordType: 'TXT',
            recordName: '_open-mercato-sso.legacy.example',
            recordValue: null,
            challengeVersion: 0,
            expiresAt: null,
            verifiedAt: null,
            releasedAt: null,
            lastCheckAt: null,
            lastCheckStatus: null,
            updatedAt: null,
          },
        ],
      }),
    )

    renderWithProviders(<SsoConfigDetailPage params={{ id: 'config-1' }} />)
    expect(await screen.findByTestId('sso-header-unverified-readiness-alert')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review domains' }))
    expect(await screen.findByTestId('sso-domains-readiness-alert')).toBeTruthy()
  })
})
