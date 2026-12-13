/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const apiCallMock = jest.fn()
const flashMock = jest.fn()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/integrations/gateway_stripe',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const actual = jest.requireActual('@open-mercato/ui/backend/utils/apiCall')
  return {
    ...actual,
    apiCall: (...args: unknown[]) => apiCallMock(...args),
    withScopedApiRequestHeaders: (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
  }
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

// CrudForm dependencies that need stubbing to render under jsdom.
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/custom-fields/FieldDefinitionsManager', () => {
  const ReactLocal = require('react')
  return {
    __esModule: true,
    FieldDefinitionsManager: ReactLocal.forwardRef(() => <div>Field definitions manager</div>),
  }
})
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  __esModule: true,
  buildFormFieldFromCustomFieldDef: jest.fn(),
  buildFormFieldsFromCustomFields: jest.fn(() => []),
  fetchCustomFieldFormStructure: jest.fn(async () => ({
    fields: [],
    definitions: [],
    metadata: { items: [], fieldsetsByEntity: {}, entitySettings: {} },
  })),
}))

import IntegrationDetailPage from '../page'

const integrationDetail = {
  integration: {
    id: 'gateway_stripe',
    title: 'Stripe',
    category: 'payment',
    credentials: {
      fields: [
        { key: 'publishableKey', label: 'Publishable Key', type: 'text', required: false },
        { key: 'secretKey', label: 'Secret Key', type: 'secret', required: true },
      ],
    },
  },
  state: {
    isEnabled: true,
    apiVersion: null,
    reauthRequired: false,
    lastHealthStatus: null,
    lastHealthCheckedAt: null,
    lastHealthLatencyMs: null,
    enabledAt: null,
    updatedAt: '2026-06-29T09:00:00.000Z',
  },
  hasCredentials: true,
  credentialsUpdatedAt: '2026-06-29T09:00:00.000Z',
  healthStatus: 'unconfigured',
  analytics: { lastActivityAt: null, totalCount: 0, errorCount: 0, errorRate: 0, dailyCounts: [0, 0, 0, 0, 0, 0, 0] },
}

function makeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    clone() {
      return this
    },
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

type CredentialsReply = { status: number; body: Record<string, unknown> }

const BANNER = 'integration-credentials-read-state-banner'
const SAVE = 'integrations.detail.credentials.save'
const readable: CredentialsReply = { status: 200, body: { credentials: { publishableKey: 'pk_test_123' }, updatedAt: null } }
const outage: CredentialsReply = { status: 503, body: { error: 'unavailable', code: 'ENCRYPTION_UNAVAILABLE' } }

function reply(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 300, status, result: body, response: makeResponse(status, body) })
}

function mockCredentialReads(reads: CredentialsReply[]) {
  let readCount = 0
  apiCallMock.mockImplementation((url: unknown, init?: RequestInit) => {
    const href = typeof url === 'string' ? url : ''
    if (href.includes('/api/auth/feature-check')) {
      return reply(200, { ok: true, granted: ['integrations.credentials.manage'], userId: 'user-1' })
    }
    if (href.includes('/credentials')) {
      if (init?.method === 'PUT') return reply(200, { ok: true })
      const next = reads[Math.min(readCount, reads.length - 1)]
      readCount += 1
      return reply(next.status, next.body)
    }
    if (href.includes('/logs')) return reply(200, { items: [] })
    return reply(200, integrationDetail)
  })
}

function renderPage() {
  return renderWithProviders(<IntegrationDetailPage params={{ id: 'gateway_stripe' }} />)
}

describe('Integration detail — unreadable credentials', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    flashMock.mockReset()
  })

  it('shows only the banner, with no form and no save, when the first read is a 503', async () => {
    mockCredentialReads([outage])
    const { container } = renderPage()

    expect(await screen.findByTestId(BANNER)).toHaveTextContent('integrations.detail.credentials.unavailable')
    expect(container.querySelector('[data-crud-field-id="publishableKey"]')).toBeNull()
    expect(screen.queryByRole('button', { name: SAVE })).toBeNull()
  })

  it.each([
    ['undecryptable', 'integrations.detail.credentials.unreadable.undecryptable'],
    ['sealed-while-disabled', 'integrations.detail.credentials.unreadable.sealedWhileDisabled'],
  ])('explains %s credentials above the form', async (reason, message) => {
    mockCredentialReads([{
      status: 200,
      body: { credentials: {}, storedCredentialsUnreadable: true, storedCredentialsUnreadableReason: reason },
    }])
    const { container } = renderPage()

    expect(await screen.findByTestId(BANNER)).toHaveTextContent(message)
    await waitFor(() => expect(container.querySelector('[data-crud-field-id="publishableKey"]')).not.toBeNull())
  })

  it('keeps a loaded form mounted when a later read hits an outage', async () => {
    mockCredentialReads([readable, outage])
    const { container } = renderPage()
    await waitFor(() => expect(container.querySelector('[data-crud-field-id="publishableKey"] input')).not.toBeNull())
    const secret = container.querySelector('[data-crud-field-id="secretKey"] input') as HTMLInputElement
    fireEvent.change(secret, { target: { value: 'sk_live_typed' } })
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)

    expect(await screen.findByTestId(BANNER)).toHaveTextContent('integrations.detail.credentials.unavailable')
    expect(container.querySelector('[data-crud-field-id="publishableKey"] input')).not.toBeNull()
    expect(screen.queryByRole('button', { name: SAVE })).toBeNull()
  })
})
