/**
 * @jest-environment jsdom
 *
 * Regression coverage for customer account invites rendered inside host forms:
 * the widget must avoid nested forms and route invitation writes through the
 * shared guarded mutation lifecycle.
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import AccountStatusWidget from '../widget.client'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

let mockGrantedFeatures = ['customer_accounts.invite']
let mockChromeReady = true

const flashMock = jest.fn()
const mockInvalidateQueries = jest.fn()
const mockRunMutation = jest.fn(
  async ({ operation }: { operation: () => Promise<unknown>; context: { entityType: string }; mutationPayload: Record<string, unknown> }) => operation(),
)
const mockRetryLastMutation = jest.fn(async () => true)
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: mockGrantedFeatures }, isReady: mockChromeReady }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (_key: string, fallback: string, values?: Record<string, string>) => {
    let text = fallback || _key
    for (const [name, value] of Object.entries(values ?? {})) {
      text = text.replace(`{${name}}`, value)
    }
    return text
  },
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: jest.fn(() => ({ runMutation: mockRunMutation, retryLastMutation: mockRetryLastMutation })),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

type MockQueryOptions = { queryKey: unknown[]; queryFn: () => Promise<unknown> }

const mockQueryData = new Map<string, unknown>()
const mockQueryCalls: MockQueryOptions[] = []
const mockQueryErrors = new Set<string>()
const mockQueryLoading = new Set<string>()

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: MockQueryOptions) => {
    mockQueryCalls.push(options)
    const key = String(options.queryKey[0])
    return { data: mockQueryData.get(key) ?? null, isLoading: mockQueryLoading.has(key), isError: mockQueryErrors.has(key) }
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}))

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>

const personFixture = {
  person: {
    primaryEmail: 'buyer@example.test',
    displayName: 'Buyer Contact',
  },
  profile: {
    firstName: 'Buyer',
    lastName: 'Contact',
  },
}

describe('customer_accounts AccountStatusWidget invite form', () => {
  beforeEach(() => {
    mockGrantedFeatures = ['customer_accounts.invite']
    mockChromeReady = true
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', '') },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open') },
    })
    flashMock.mockClear()
    mockReportTelemetryError.mockClear()
    mockInvalidateQueries.mockReset()
    mockRunMutation.mockClear()
    mockInvalidateQueries.mockReset()
    mockQueryData.clear()
    mockQueryErrors.clear()
    mockQueryLoading.clear()
    mockQueryCalls.length = 0
    mockQueryData.set('customer-account-person', personFixture)
    mockApiCall.mockReset()
    mockApiCall.mockImplementation(async (url, options) => {
      if (typeof url === 'string' && url.includes('/api/customers/people/')) {
        return {
          ok: true,
          status: 200,
          result: {
            person: {
              primaryEmail: 'buyer@example.test',
              displayName: 'Buyer Contact',
            },
            profile: {
              firstName: 'Buyer',
              lastName: 'Contact',
            },
          },
        } as never
      }
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/roles')) {
        return {
          ok: true,
          status: 200,
          result: { items: [{ id: 'role-1', name: 'Buyer' }] },
        } as never
      }
      if (
        typeof url === 'string'
        && url.includes('/api/customer_accounts/admin/users-invite')
        && options?.method === 'POST'
      ) {
        return { ok: true, status: 200, result: { ok: true } } as never
      }
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users-invite')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [{
              id: 'invitation-1',
              email: 'buyer@example.test',
              expiresAt: '2026-06-18T12:00:00.000Z',
            }],
            total: 1,
          },
        } as never
      }
      return { ok: false, status: 500, result: { error: 'unexpected call' } } as never
    })
  })

  async function openInviteForm() {
    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: /invite to portal/i }))
    return screen.findByRole('button', { name: /send invitation/i })
  }

  it('keeps an open invitation draft disabled across read failure and recovery', async () => {
    const { rerender } = render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Invite to Portal' }))
    const submit = await screen.findByRole('button', { name: 'Send Invitation' })
    const displayName = await screen.findByLabelText('Display Name')
    fireEvent.change(displayName, { target: { value: 'Unsaved invitation draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Buyer' }))
    expect(submit).toBeEnabled()

    mockQueryErrors.add('customer-account-status')
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    expect(screen.getByRole('alert')).toBeVisible()
    expect(displayName).toHaveValue('Unsaved invitation draft')
    expect(displayName).toBeDisabled()
    expect(submit).toBeDisabled()
    fireEvent.click(submit)
    expect(mockRunMutation).not.toHaveBeenCalled()

    mockQueryErrors.clear()
    mockQueryLoading.add('customer-account-status')
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    expect(displayName).toHaveValue('Unsaved invitation draft')
    expect(submit).toBeDisabled()
    mockQueryLoading.clear()
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(displayName).toHaveValue('Unsaved invitation draft')
    expect(submit).toBeEnabled()
  })

  it('routes the invitation POST through useGuardedMutation.runMutation', async () => {
    const submitButton = await openInviteForm()

    fireEvent.change(await screen.findByLabelText(/email/i), {
      target: { value: 'buyer@example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Buyer' }))
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(mockRunMutation).toHaveBeenCalledTimes(1)
    })

    const runArgs = mockRunMutation.mock.calls[0][0]
    expect(runArgs.context.entityType).toBe('customer_accounts:user')
    expect(runArgs.mutationPayload.personEntityId).toBe('person-entity-1')
    expect(runArgs.mutationPayload.customerEntityId).toBeUndefined()

    await waitFor(() => {
      const inviteCall = mockApiCall.mock.calls.find(
        ([url]) => typeof url === 'string' && url.includes('/api/customer_accounts/admin/users-invite'),
      )
      expect(inviteCall).toBeTruthy()
      expect((inviteCall?.[1] as RequestInit | undefined)?.method).toBe('POST')
    })
  })

  it('sends an invite from inside a parent CrudForm without submitting the parent form', async () => {
    const parentSubmit = jest.fn((event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault()
    })

    const { container } = render(
      <form onSubmit={parentSubmit}>
        <AccountStatusWidget context={{ recordId: 'person-entity-1' }} />
      </form>,
    )

    await screen.findByRole('button', { name: /invite to portal/i })
    expect(container.querySelectorAll('form')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /invite to portal/i }))

    await screen.findByDisplayValue('buyer@example.test')
    await screen.findByRole('button', { name: 'Buyer' })
    expect(container.querySelectorAll('form')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Buyer' }))

    const sendButton = screen.getByRole('button', { name: /send invitation/i })
    expect(sendButton).not.toBeDisabled()
    fireEvent.click(sendButton)

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/customer_accounts/admin/users-invite',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          email: 'buyer@example.test',
          roleIds: ['role-1'],
          displayName: 'Buyer Contact',
          personEntityId: 'person-entity-1',
        }),
      }),
    ))
    expect(parentSubmit).not.toHaveBeenCalled()
    expect(flashMock).toHaveBeenCalledWith('Invitation sent successfully', 'success')
  })

  // #4950: the portal user row only appears once the invite is accepted, so the
  // widget must read the pending invitation instead of reporting "no account".
  it('shows the pending invitation instead of the empty state once an invite exists', async () => {
    mockQueryData.set('customer-account-pending-invitation', {
      id: 'invitation-1',
      email: 'buyer@example.test',
      expiresAt: '2026-06-18T12:00:00.000Z',
    })

    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    expect(await screen.findByText('Invitation pending')).toBeInTheDocument()
    expect(screen.getByText('buyer@example.test')).toBeInTheDocument()
    expect(screen.queryByText('No portal account linked')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /resend invitation/i })).toBeInTheDocument()
  })

  it('keeps the empty state when the person has neither an account nor a pending invitation', async () => {
    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    expect(await screen.findByText('No portal account linked')).toBeInTheDocument()
    expect(screen.queryByText('Invitation pending')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /invite to portal/i })).toBeInTheDocument()
  })

  it('reads the pending invitation from the scoped admin invitations endpoint', async () => {
    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    const invitationQuery = mockQueryCalls.find(
      (call) => call.queryKey[0] === 'customer-account-pending-invitation',
    )
    expect(invitationQuery).toBeTruthy()

    await invitationQuery!.queryFn()

    const listCall = mockApiCall.mock.calls.find(
      ([url]) => typeof url === 'string'
        && url.includes('/api/customer_accounts/admin/users-invite')
        && url.includes('personEntityId=person-entity-1'),
    )
    expect(listCall).toBeTruthy()
    expect(listCall?.[1]).toBeUndefined()
  })

  // #5499: an invitation created without a person link (portal invite, or a row
  // predating the entity-ownership guard) is only reachable by the recipient
  // address, so the widget must fall back to it before reporting "no account".
  it('falls back to the recipient email when no invitation carries the person link', async () => {
    mockApiCall.mockImplementation(async (url) => {
      if (typeof url === 'string' && url.includes('personEntityId=person-entity-1')) {
        return { ok: true, status: 200, result: { items: [], total: 0 } } as never
      }
      if (typeof url === 'string' && url.includes('email=buyer%40example.test')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [{
              id: 'invitation-orphan',
              email: 'buyer@example.test',
              expiresAt: '2026-06-18T12:00:00.000Z',
            }],
            total: 1,
          },
        } as never
      }
      return { ok: false, status: 500, result: { error: 'unexpected call' } } as never
    })

    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    const invitationQuery = mockQueryCalls.find(
      (call) => call.queryKey[0] === 'customer-account-pending-invitation',
    )
    expect(invitationQuery).toBeTruthy()
    expect(invitationQuery!.queryKey).toContain('buyer@example.test')

    await expect(invitationQuery!.queryFn()).resolves.toMatchObject({ id: 'invitation-orphan' })
  })

  it('does not query invitations by email when the person has no primary email', async () => {
    mockQueryData.set('customer-account-person', { person: { primaryEmail: null }, profile: null })
    mockApiCall.mockImplementation(async () => (
      { ok: true, status: 200, result: { items: [], total: 0 } } as never
    ))

    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    const invitationQuery = mockQueryCalls.find(
      (call) => call.queryKey[0] === 'customer-account-pending-invitation',
    )
    await expect(invitationQuery!.queryFn()).resolves.toBeNull()

    const emailCall = mockApiCall.mock.calls.find(
      ([url]) => typeof url === 'string' && url.includes('email='),
    )
    expect(emailCall).toBeFalsy()
  })

  function renderPendingInvitation() {
    mockQueryData.set('customer-account-pending-invitation', {
      id: 'invitation-1',
      email: 'buyer@example.test',
      expiresAt: '2026-06-18T12:00:00.000Z',
    })
    return render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
  }

  it.each([
    { features: [] },
    { features: ['customer_accounts.view'] },
    { features: ['customer_accounts.invite.other'] },
    { features: ['customers.*', 'customer_accounts.view'] },
  ])('hides invite and resend without an effective invite grant: $features', ({ features }) => {
    mockGrantedFeatures = features
    const { rerender } = render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    expect(screen.getByText('No portal account linked')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Invite to Portal' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument()

    mockQueryData.set('customer-account-pending-invitation', {
      id: 'invitation-1',
      email: 'buyer@example.test',
      expiresAt: '2026-06-18T12:00:00.000Z',
    })
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resend invitation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel invitation' })).not.toBeInTheDocument()
    expect(mockApiCall).not.toHaveBeenCalled()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it.each([false, true])('waits for permission readiness before exposing invite controls (pending: %s)', (pending) => {
    mockChromeReady = false
    if (pending) {
      mockQueryData.set('customer-account-pending-invitation', {
        id: 'invitation-1',
        email: 'buyer@example.test',
        expiresAt: '2026-06-18T12:00:00.000Z',
      })
    }
    const { rerender } = render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    const actionName = pending ? 'Resend invitation' : 'Invite to Portal'

    expect(screen.getByText(pending ? 'Invitation pending' : 'No portal account linked')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: actionName })).not.toBeInTheDocument()
    expect(mockApiCall).not.toHaveBeenCalled()

    mockChromeReady = true
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    expect(screen.getByRole('button', { name: actionName })).toBeEnabled()
  })

  it.each(['customer_accounts.invite', 'customer_accounts.*', '*'])('allows invite and resend submission with grant %s', async (feature) => {
    mockGrantedFeatures = [feature]
    const { rerender } = render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    for (const pending of [false, true]) {
      if (pending) {
        mockQueryData.set('customer-account-pending-invitation', {
          id: 'invitation-1',
          email: 'buyer@example.test',
          expiresAt: '2026-06-18T12:00:00.000Z',
        })
        rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
      }
      fireEvent.click(screen.getByRole('button', { name: pending ? 'Resend invitation' : 'Invite to Portal' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Buyer' }))
      fireEvent.click(screen.getByRole('button', { name: 'Send Invitation' }))

      await waitFor(() => expect(mockApiCall.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(pending ? 2 : 1))
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Send Invitation' })).not.toBeInTheDocument())
    }
    expect(mockRunMutation).toHaveBeenCalledTimes(2)
  })

  it.each(['revoked', 'loading'] as const)('removes an open invite form when permissions become %s', async (state) => {
    const { rerender } = render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Invite to Portal' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Buyer' }))
    const sendButton = screen.getByRole('button', { name: 'Send Invitation' })
    expect(sendButton).toBeEnabled()

    if (state === 'revoked') mockGrantedFeatures = ['customer_accounts.view']
    else mockChromeReady = false
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    expect(screen.queryByRole('button', { name: 'Send Invitation' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument()
    fireEvent.click(sendButton)
    expect(mockRunMutation).not.toHaveBeenCalled()
    expect(mockApiCall.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0)
  })

  it('does not send an invitation if permission is revoked while a mutation guard waits', async () => {
    let resumeMutation: (() => void) | undefined
    const guardWait = new Promise<void>((resolve) => { resumeMutation = resolve })
    mockRunMutation.mockImplementationOnce(async ({ operation }) => {
      await guardWait
      return operation()
    })
    const { rerender } = render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Invite to Portal' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Buyer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send Invitation' }))
    expect(mockRunMutation).toHaveBeenCalledTimes(1)

    mockGrantedFeatures = ['customer_accounts.view']
    rerender(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)
    await act(async () => { resumeMutation?.() })

    expect(mockApiCall.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0)
    expect(flashMock).not.toHaveBeenCalledWith('Invitation sent successfully', 'success')
  })

  it.each(['customer_accounts.invite', 'customer_accounts.*', '*'])('shows invitation actions for the effective grant %s', (feature) => {
    mockGrantedFeatures = [feature]
    renderPendingInvitation()
    expect(screen.getByRole('button', { name: 'Cancel invitation' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resend invitation' })).toBeInTheDocument()
  })

  it.each([{ features: [] }, { features: ['customer_accounts.view'] }, { features: ['customer_accounts.invite.other'] }])('keeps pending details but hides actions without invite permission: $features', ({ features }) => {
    mockGrantedFeatures = features
    renderPendingInvitation()
    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel invitation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resend invitation' })).not.toBeInTheDocument()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('keeps pending details but hides actions until effective capabilities are ready', () => {
    mockChromeReady = false
    renderPendingInvitation()
    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel invitation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resend invitation' })).not.toBeInTheDocument()
  })

  it('keeps the empty state read-only without invite permission', () => {
    mockGrantedFeatures = ['customer_accounts.view']
    render(<AccountStatusWidget context={{ recordId: 'person-entity-1' }} />)

    expect(screen.getByText('No portal account linked')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Invite to Portal' })).not.toBeInTheDocument()
  })

  it('names the recipient in cancellation confirmation and dismisses with Escape without a mutation', async () => {
    renderPendingInvitation()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    expect(within(dialog).getByText('Cancel the invitation for buyer@example.test? The invitation link will stop working.')).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(mockRunMutation).not.toHaveBeenCalled()
    expect(mockApiCall).not.toHaveBeenCalled()
    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel invitation' })).not.toBeDisabled())
  })

  it.each(['ctrlKey', 'metaKey'] as const)('confirms cancellation with %s+Enter, blocks duplicate actions, and refreshes the pending state', async (modifier) => {
    let resolveDelete!: (value: Awaited<ReturnType<typeof apiCall>>) => void
    const deleteResult = new Promise<Awaited<ReturnType<typeof apiCall>>>((resolve) => { resolveDelete = resolve })
    mockApiCall.mockImplementation(async (url) => {
      // The account-status re-check that follows a successful DELETE must see a
      // confirmed empty result here, not the DELETE's own deferred promise — it
      // asserts a distinct outcome (#9167) and must not be conflated with it.
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users?personEntityId=')) {
        return { ok: true, status: 200, result: { items: [], total: 0 } } as never
      }
      return deleteResult
    })
    mockInvalidateQueries.mockImplementation(({ queryKey }: { queryKey: unknown[] }) => {
      if (queryKey[0] === 'customer-account-pending-invitation') {
        mockQueryData.delete('customer-account-pending-invitation')
      }
      return Promise.resolve()
    })
    renderPendingInvitation()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.keyDown(dialog, { key: 'Enter', [modifier]: true })

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/customer_accounts/admin/users-invite?id=invitation-1',
      { method: 'DELETE' },
    ))
    expect(screen.getByRole('button', { name: 'Resend invitation' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel invitation' })).toBeDisabled()
    expect(mockRunMutation).toHaveBeenCalledWith(expect.objectContaining({
      context: {
        entityType: 'customer_accounts:customer_user_invitation',
        invitationId: 'invitation-1',
        retryLastMutation: mockRetryLastMutation,
      },
      mutationPayload: { id: 'invitation-1' },
    }))

    await act(async () => { resolveDelete({ ok: true, status: 200, result: { ok: true } } as never) })

    await screen.findByText('No portal account linked')
    expect(screen.queryByText('Invitation pending')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel invitation' })).not.toBeInTheDocument()
    expect(flashMock).toHaveBeenCalledWith('Invitation cancelled', 'success')
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['customer-account-status', 'person-entity-1'] })
  })

  // #9035: the cancellation endpoint stays neutral ({ ok: true }) even when the
  // invitation was already accepted elsewhere (e.g. a stale CRM tab racing a
  // portal acceptance), so a bare `call.ok` check must not claim "Invitation
  // cancelled" — the widget re-checks the account it already has access to.
  it('shows a neutral message instead of a false cancellation success when the invitation was already accepted', async () => {
    mockApiCall.mockImplementation(async (url, options) => {
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users-invite') && options?.method === 'DELETE') {
        return { ok: true, status: 200, result: { ok: true } } as never
      }
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users?personEntityId=')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [{ id: 'user-1', email: 'buyer@example.test', isActive: true, emailVerified: true, lastLoginAt: null }],
            total: 1,
          },
        } as never
      }
      return { ok: false, status: 500, result: { error: 'unexpected call' } } as never
    })
    renderPendingInvitation()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
      'This invitation was already accepted — the account is active',
      'success',
    ))
    expect(flashMock).not.toHaveBeenCalledWith('Invitation cancelled', 'success')
  })

  // Review finding on PR #9167: a failed verification GET is not a confirmed
  // empty account, so it must not resurrect the false-cancellation-success
  // defect the PR was meant to close.
  it('does not claim cancellation success when the status verification GET fails', async () => {
    mockApiCall.mockImplementation(async (url, options) => {
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users-invite') && options?.method === 'DELETE') {
        return { ok: true, status: 200, result: { ok: true } } as never
      }
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users?personEntityId=')) {
        return { ok: false, status: 403, result: { error: 'forbidden' } } as never
      }
      return { ok: false, status: 500, result: { error: 'unexpected call' } } as never
    })
    renderPendingInvitation()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
      'Invitation cancellation requested — the account status could not be verified',
      'info',
    ))
    expect(flashMock).not.toHaveBeenCalledWith('Invitation cancelled', 'success')
    expect(flashMock).not.toHaveBeenCalledWith('This invitation was already accepted — the account is active', 'success')
    // The widget's state still refreshes — the DELETE itself already succeeded.
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['customer-account-status', 'person-entity-1'] })
  })

  it('does not claim cancellation success when the status verification payload is unreadable', async () => {
    mockApiCall.mockImplementation(async (url, options) => {
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users-invite') && options?.method === 'DELETE') {
        return { ok: true, status: 200, result: { ok: true } } as never
      }
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users?personEntityId=')) {
        return { ok: true, status: 200, result: { unexpected: 'shape' } } as never
      }
      return { ok: false, status: 500, result: { error: 'unexpected call' } } as never
    })
    renderPendingInvitation()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
      'Invitation cancellation requested — the account status could not be verified',
      'info',
    ))
    expect(flashMock).not.toHaveBeenCalledWith('Invitation cancelled', 'success')
    expect(flashMock).not.toHaveBeenCalledWith('This invitation was already accepted — the account is active', 'success')
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['customer-account-status', 'person-entity-1'] })
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })

  it('refreshes with neutral feedback when the status verification GET rejects after a completed cancellation', async () => {
    const transportError = new TypeError('Failed to fetch')
    mockApiCall.mockImplementation(async (url, options) => {
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users-invite') && options?.method === 'DELETE') {
        return { ok: true, status: 200, result: { ok: true } } as never
      }
      if (typeof url === 'string' && url.includes('/api/customer_accounts/admin/users?personEntityId=')) {
        throw transportError
      }
      return { ok: false, status: 500, result: { error: 'unexpected call' } } as never
    })
    renderPendingInvitation()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(
      'Invitation cancellation requested — the account status could not be verified',
      'info',
    ))
    expect(flashMock).not.toHaveBeenCalledWith('Failed to cancel invitation', 'error')
    expect(flashMock).not.toHaveBeenCalledWith('Invitation cancelled', 'success')
    expect(flashMock).not.toHaveBeenCalledWith('This invitation was already accepted — the account is active', 'success')
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['customer-account-status', 'person-entity-1'] })
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['customer-account-pending-invitation', 'person-entity-1'] })
    expect(mockReportTelemetryError).toHaveBeenCalledTimes(1)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(transportError, {
      module: 'customer_accounts',
      code: 'customer_accounts.invitation_status_verification_failed',
    })
  })

  it('keeps a failed cancellation visible and allows retry', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 500,
      result: { error: 'unavailable' },
      response: new Response(JSON.stringify({ error: 'unavailable' }), { status: 500 }),
    } as never)
    mockApiCall.mockResolvedValueOnce({ ok: true, status: 200, result: { ok: true } } as never)
    // The account-status re-check after the retried DELETE: a confirmed empty
    // result, so the retry's success flash is legitimate rather than a
    // verification-failure fallthrough (#9167).
    mockApiCall.mockResolvedValueOnce({ ok: true, status: 200, result: { items: [], total: 0 } } as never)
    renderPendingInvitation()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    let dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to cancel invitation', 'error'))
    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
    expect(mockInvalidateQueries).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Cancel invitation' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Invitation cancelled', 'success'))
    // The two retried DELETE attempts, plus the post-success account-status
    // re-check the fix added to tell a real cancellation from a no-op (#9035).
    expect(mockApiCall).toHaveBeenCalledTimes(3)
    expect(mockApiCall.mock.calls[2][0]).toContain('/api/customer_accounts/admin/users?personEntityId=')
  })

  it('preserves a cancellation conflict response for guarded mutation conflict handling', async () => {
    const conflict = {
      error: 'The invitation changed. Reload and try again.',
      code: 'optimistic_lock_conflict',
      entityId: 'customer_accounts:customer_user_invitation',
      recordId: 'invitation-1',
      actualUpdatedAt: '2026-10-29T15:00:00.000Z',
    }
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 409,
      result: conflict,
      response: new Response(JSON.stringify(conflict), { status: 409 }),
    } as never)
    renderPendingInvitation()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    await expect(mockRunMutation.mock.results[0].value).rejects.toMatchObject({
      ...conflict,
      status: 409,
      raw: JSON.stringify(conflict),
    })
    expect(mockInvalidateQueries).not.toHaveBeenCalled()
    expect(flashMock).not.toHaveBeenCalledWith('Invitation cancelled', 'success')
    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
  })
})


describe('customer_accounts AccountStatusWidget person tab host (#7499)', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', '') },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open') },
    })
    mockGrantedFeatures = ['customer_accounts.invite']
    mockChromeReady = true
    mockRunMutation.mockClear()
    mockInvalidateQueries.mockReset()
    mockQueryData.clear()
    mockQueryErrors.clear()
    mockQueryLoading.clear()
    mockQueryCalls.length = 0
    mockApiCall.mockReset()
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { items: [] } } as never)
  })

  it.each([
    { resourceId: 'person-from-resource' },
    { personId: 'person-from-person' },
  ])('retains invitation cancellation in the tab context %j', async (context) => {
    mockQueryData.set('customer-account-pending-invitation', {
      id: 'invitation-1',
      email: 'buyer@example.test',
      expiresAt: '2026-06-18T12:00:00.000Z',
    })
    render(<AccountStatusWidget context={context} />)
    expect(screen.getByText('Invitation pending')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel invitation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel invitation?' })
    expect(within(dialog).getByText('Cancel the invitation for buyer@example.test? The invitation link will stop working.')).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it.each([
    'customer-account-status',
    'customer-account-person',
    'customer-account-pending-invitation',
  ])('rejects an unavailable %s read and withholds invitation actions until retry', async (queryKey) => {
    mockApiCall.mockResolvedValue({ ok: false, status: 503, result: null } as never)
    const { rerender } = render(<AccountStatusWidget context={{ personId: 'read-failure-person' }} />)
    const query = mockQueryCalls.find((call) => call.queryKey[0] === queryKey)
    expect(query).toBeDefined()
    await expect(query?.queryFn()).rejects.toThrow()

    mockQueryErrors.add(queryKey)
    rerender(<AccountStatusWidget context={{ personId: 'read-failure-person' }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load portal account status.')
    expect(screen.queryByText('No portal account linked')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Invite to Portal' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mockInvalidateQueries.mock.calls.map(([options]) => options.queryKey[0])).toEqual([
      'customer-account-status',
      'customer-account-person',
      'customer-account-pending-invitation',
    ])
  })

  it.each([
    ['resourceId', { resourceId: 'person-from-resource' }, 'person-from-resource'],
    ['personId', { personId: 'person-from-person' }, 'person-from-person'],
  ] as const)('queries the account for the id passed as %s', async (_label, context, expectedId) => {
    render(<AccountStatusWidget context={context} />)

    const accountQuery = mockQueryCalls.find((call) => call.queryKey[0] === 'customer-account-status')
    expect(accountQuery?.queryKey[1]).toBe(expectedId)
    await accountQuery?.queryFn()
    expect(mockApiCall).toHaveBeenCalledWith(
      `/api/customer_accounts/admin/users?personEntityId=${expectedId}&pageSize=1`,
    )
    expect(screen.getByText('No portal account linked')).toBeInTheDocument()
  })
})

it('renders no portal-account content before a person record exists', () => {
  mockApiCall.mockClear()
  const { container } = render(<AccountStatusWidget context={{}} />)
  expect(container).toBeEmptyDOMElement()
  expect(mockApiCall).not.toHaveBeenCalled()
})
