/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import SsoConfigListPage from '../backend/page'
import SsoConfigDetailPage from '../backend/sso/config/[id]/page'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => '/backend/sso',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => ['', jest.fn()],
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_h: Record<string, string>, op: () => Promise<unknown>) => op()),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    data,
    columns,
  }: {
    data: Array<Record<string, unknown>>
    columns: Array<{ accessorKey?: string; id?: string; cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
  }) => (
    <div data-testid="sso-list-table">
      {data.map((row, rowIndex) => (
        <div key={String(row.id ?? rowIndex)}>
          {columns.map((col, colIndex) => (
            <span key={col.id ?? col.accessorKey ?? colIndex} data-col={col.id ?? col.accessorKey}>
              {col.cell ? col.cell({ row: { original: row } }) : String(row[col.accessorKey ?? ''] ?? '')}
            </span>
          ))}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: () => null,
}))

const apiCallMock = apiCall as jest.Mock

const CUSTOM_SETTINGS: ResolvedDateLocaleSettings = {
  locale: 'en-GB',
  dateFormat: "dd.MM.yyyy 'SSO-D'",
  dateTimeFormat: "yyyy-MM-dd HH:mm 'SSO-DT'",
  timeFormat: 'HH:mm',
  timeZone: 'Pacific/Kiritimati',
  firstDayOfWeek: 1,
}

function renderWithDateSettings(element: React.ReactElement) {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <DateLocaleSettingsProvider value={CUSTOM_SETTINGS}>
        {element}
      </DateLocaleSettingsProvider>
    </I18nProvider>,
  )
}

describe('SSO admin screens follow tenant DateLocaleSettings', () => {
  // 2026-07-12T22:30:00.000Z is 2026-07-13 12:30 in Pacific/Kiritimati (UTC+14)
  const instant = '2026-07-12T22:30:00.000Z'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('formats createdAt in SsoConfigListPage using tenant dateFormat and timeZone', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [
          {
            id: 'cfg-1',
            name: 'Acme Okta',
            protocol: 'oidc',
            issuer: 'https://okta.example.com',
            allowedDomains: ['acme.example.com'],
            isActive: true,
            hasClientSecret: true,
            organizationId: 'org-1',
            tenantId: 'tenant-1',
            createdAt: instant,
            updatedAt: instant,
          },
        ],
        total: 1,
        totalPages: 1,
        isSuperAdmin: true,
      },
    })

    renderWithDateSettings(<SsoConfigListPage />)

    await waitFor(() => {
      expect(screen.getByText('13.07.2026 SSO-D')).toBeInTheDocument()
    })
  })

  it('formats domain verification and SCIM token/log timestamps in SsoConfigDetailPage', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/sso/config/cfg-1') {
        return {
          ok: true,
          status: 200,
          result: {
            id: 'cfg-1',
            name: 'Acme Okta',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            protocol: 'oidc',
            issuer: 'https://okta.example.com',
            clientId: 'client-1',
            hasClientSecret: true,
            allowedDomains: ['pending.example.com', 'verified.example.com'],
            jitEnabled: false,
            autoLinkByEmail: true,
            isActive: true,
            ssoRequired: false,
            appRoleMappings: {},
            hasActiveScimTokens: true,
            createdAt: instant,
            updatedAt: instant,
          },
        }
      }
      if (url === '/api/sso/config/cfg-1/domains') {
        return {
          ok: true,
          status: 200,
          result: {
            ownershipEnforced: true,
            domains: ['pending.example.com', 'verified.example.com'],
            verification: [
              {
                domain: 'pending.example.com',
                status: 'pending',
                recordName: '_om.pending.example.com',
                recordValue: 'token-123',
                challengeVersion: '1',
                challengeExpiresAt: instant,
                verifiedAt: null,
                lastCheckedAt: null,
                lastCheckResult: null,
              },
              {
                domain: 'verified.example.com',
                status: 'verified',
                recordName: '_om.verified.example.com',
                recordValue: null,
                challengeVersion: null,
                challengeExpiresAt: null,
                verifiedAt: '2026-07-10T22:15:00.000Z',
                lastCheckedAt: null,
                lastCheckResult: 'verified',
              },
            ],
          },
        }
      }
      if (url === '/api/sso/scim/tokens?ssoConfigId=cfg-1') {
        return {
          ok: true,
          status: 200,
          result: {
            items: [
              {
                id: 'tok-1',
                name: 'Okta SCIM',
                tokenPrefix: 'scim_abc',
                isActive: true,
                lastUsedAt: null,
                expiresAt: null,
                createdAt: instant,
              },
            ],
          },
        }
      }
      if (url.startsWith('/api/sso/scim/logs')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [
              {
                id: 'log-1',
                operation: 'POST',
                resourceType: 'User',
                resourceId: 'u-1',
                scimExternalId: 'ext-1',
                responseStatus: 201,
                errorMessage: null,
                createdAt: instant,
              },
            ],
          },
        }
      }
      return { ok: true, status: 200, result: { items: [] } }
    })

    renderWithDateSettings(<SsoConfigDetailPage params={{ id: 'cfg-1' }} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Domains/i })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Domains/i }))
    await waitFor(() => {
      expect(screen.getByText(/2026-07-13 12:30 SSO-DT/)).toBeInTheDocument()
      expect(screen.getByText(/2026-07-11 12:15 SSO-DT/)).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Provisioning|SCIM/i }))
    await waitFor(() => {
      expect(screen.getByText('13.07.2026 SSO-D')).toBeInTheDocument()
      expect(screen.getByText('2026-07-13 12:30 SSO-DT')).toBeInTheDocument()
    })
  })
})
