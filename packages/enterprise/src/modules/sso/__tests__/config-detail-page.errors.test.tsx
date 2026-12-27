/**
 * @jest-environment jsdom
 */

import type React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import SsoConfigDetailPage from '../backend/sso/config/[id]/page'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, operation: () => Promise<unknown>) => operation()),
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
  RecordNotFoundState: jest.requireActual('@open-mercato/ui/backend/detail/RecordNotFoundState').RecordNotFoundState,
}))

const apiCallMock = apiCall as jest.Mock
const apiCallOrThrowMock = apiCallOrThrow as jest.Mock
const flashMock = flash as jest.Mock

const CEILING_MESSAGE = 'You cannot grant a role or feature above your own permissions.'
const ROLE_OPTIONS = [{ id: 'r1', name: 'sample-reader' }, { id: 'r2', name: 'sample-editor' }]

const CONFIG = {
  id: 'config-1',
  name: 'Corporate IdP',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  protocol: 'oidc',
  issuer: 'https://idp.example.com',
  clientId: 'client-1',
  hasClientSecret: true,
  allowedDomains: ['example.com'],
  jitEnabled: false,
  autoLinkByEmail: true,
  isActive: false,
  ssoRequired: false,
  appRoleMappings: {},
  hasActiveScimTokens: false,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

function respond(result: unknown, status = 200) {
  return { ok: status < 400, status, result, response: {}, cacheStatus: null }
}

function refusal(message: string, status = 403) {
  return Object.assign(new Error(message), { status, error: message })
}

function renderPage() {
  return renderWithProviders(<SsoConfigDetailPage params={{ id: CONFIG.id }} />)
}

describe('SSO config detail page error surfacing', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    apiCallMock.mockReset()
    apiCallOrThrowMock.mockReset()
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/auth/roles')) return respond({ items: ROLE_OPTIONS })
      if (url.startsWith('/api/sso/scim/')) return respond({ items: [] })
      if (url.endsWith('/domains')) return respond({ domains: CONFIG.allowedDomains, verification: [], ownershipEnforced: true })
      return respond(CONFIG)
    })
    apiCallOrThrowMock.mockRejectedValue(refusal(CEILING_MESSAGE))
  })

  afterEach(dismissRecordConflict)

  it.each([false, true])('preserves a pending rename and refreshes the version when toggling active=%s', async (isActive) => {
    const latest = { ...CONFIG, isActive: !isActive, updatedAt: '2026-11-01T00:00:01.000Z' }
    apiCallMock.mockResolvedValueOnce(respond({ ...CONFIG, isActive }))
    apiCallOrThrowMock.mockResolvedValueOnce(respond(latest))
    renderPage()
    fireEvent.change(await screen.findByDisplayValue(CONFIG.name), { target: { value: 'Draft name' } })
    apiCallMock.mockResolvedValueOnce(respond(latest))
    fireEvent.click(screen.getByRole('button', { name: isActive ? 'Deactivate' : 'Activate' }))
    await screen.findByRole('button', { name: isActive ? 'Activate' : 'Deactivate' })
    expect(screen.getByDisplayValue('Draft name')).toBeTruthy()
    expect(screen.getByTestId('sso-general-unsaved')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt }, expect.any(Function),
    ))
  })

  it('merges independent edits and accepts a concurrent rename matching the draft', async () => {
    const latest = { ...CONFIG, name: 'New name', autoLinkByEmail: false, isActive: true, updatedAt: '2026-11-01T00:00:02.000Z' }
    renderPage()
    fireEvent.change(await screen.findByDisplayValue(CONFIG.name), { target: { value: latest.name } })
    fireEvent.change(screen.getByLabelText('Accepted ACR values'), { target: { value: 'urn:example:mfa' } })
    apiCallOrThrowMock.mockResolvedValueOnce(respond(latest))
    apiCallMock.mockResolvedValueOnce(respond(latest))
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }))
    await screen.findByRole('button', { name: 'Deactivate' })
    expect(getRecordConflictForTest()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2))
    expect(JSON.parse(apiCallOrThrowMock.mock.calls[1][1].body)).toMatchObject({
      name: latest.name,
      autoLinkByEmail: false,
      mfaAssuranceAcrValues: ['urn:example:mfa'],
    })
  })

  it('blocks a conflicting rename on automatic refresh until the operator explicitly reloads', async () => {
    const latest = { ...CONFIG, name: 'Concurrent rename', isActive: true, updatedAt: '2026-11-01T00:00:02.000Z' }
    renderPage()
    fireEvent.change(await screen.findByDisplayValue(CONFIG.name), { target: { value: 'Draft name' } })
    apiCallOrThrowMock.mockResolvedValueOnce(respond({ ...CONFIG, isActive: true }))
    apiCallMock.mockResolvedValueOnce(respond(latest))
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }))
    await screen.findByRole('button', { name: 'Deactivate' })
    expect(screen.getByDisplayValue('Draft name')).toBeTruthy()
    expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt)
    dismissRecordConflict()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt)
    apiCallMock.mockResolvedValueOnce(respond(latest))
    await act(async () => getRecordConflictForTest()?.onRefresh?.())
    expect(await screen.findByDisplayValue(latest.name)).toBeTruthy()
    expect(screen.queryByTestId('sso-general-unsaved')).toBeNull()
    fireEvent.change(screen.getByDisplayValue(latest.name), { target: { value: 'Reviewed name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt }, expect.any(Function),
    ))
  })

  it('preserves pending General edits while reloading a newly added domain', async () => {
    const domains = [...CONFIG.allowedDomains, 'other.example.com']
    apiCallOrThrowMock.mockResolvedValue(respond({ domains }))
    renderPage()
    fireEvent.change(await screen.findByDisplayValue(CONFIG.name), { target: { value: 'Draft name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Domains' }))
    apiCallMock.mockImplementation(async (url: string) => url.endsWith('/domains')
      ? respond({ domains, verification: [], ownershipEnforced: true })
      : respond({ ...CONFIG, allowedDomains: domains }))
    fireEvent.change(screen.getByPlaceholderText('example.com'), { target: { value: 'other.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await screen.findByText('other.example.com')
    fireEvent.click(screen.getByRole('button', { name: 'General' }))
    expect(screen.getByDisplayValue('Draft name')).toBeTruthy()
    expect(screen.getByTestId('sso-general-unsaved')).toBeTruthy()
  })

  it('blocks a pending secret after a same-client rotation until an explicit refresh', async () => {
    const latest = { ...CONFIG, updatedAt: '2026-11-01T00:00:02.000Z' }
    apiCallOrThrowMock.mockRejectedValueOnce(Object.assign(new Error('record_modified'), {
      status: 409,
      body: { code: 'optimistic_lock_conflict', currentUpdatedAt: latest.updatedAt, expectedUpdatedAt: CONFIG.updatedAt },
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'draft-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Role Mappings' }))
    await screen.findByRole('option', { name: 'sample-reader' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt))
    apiCallMock.mockResolvedValueOnce(respond(latest))
    await act(async () => getRecordConflictForTest()?.onRefresh?.())
    fireEvent.click(await screen.findByRole('button', { name: 'General' }))
    expect(screen.getByDisplayValue('draft-secret')).toBeTruthy()
    dismissRecordConflict()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt)
    apiCallMock.mockResolvedValueOnce(respond(latest))
    await act(async () => getRecordConflictForTest()?.onRefresh?.())
    expect(screen.queryByDisplayValue('draft-secret')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'reviewed-secret' } })
    apiCallOrThrowMock.mockResolvedValueOnce(respond(latest))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2))
    expect(JSON.parse(apiCallOrThrowMock.mock.calls[1][1].body).clientSecret).toBe('reviewed-secret')
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt }, expect.any(Function),
    )
  })

  it('does not send a pending secret for a different client after a role mapping conflict refresh', async () => {
    const latest = { ...CONFIG, clientId: 'other-client', updatedAt: '2026-11-01T00:00:02.000Z' }
    apiCallOrThrowMock.mockRejectedValueOnce(Object.assign(new Error('record_modified'), {
      status: 409,
      body: { code: 'optimistic_lock_conflict', currentUpdatedAt: latest.updatedAt, expectedUpdatedAt: CONFIG.updatedAt },
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }))
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Role Mappings' }))
    await screen.findByRole('option', { name: 'sample-reader' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt))
    apiCallMock.mockResolvedValueOnce(respond(latest))
    await act(async () => getRecordConflictForTest()?.onRefresh?.())
    fireEvent.click(await screen.findByRole('button', { name: 'General' }))
    expect(screen.getByDisplayValue(latest.clientId)).toBeTruthy()
    dismissRecordConflict()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
  })

  it('shows the configuration list recovery link for a missing ID', async () => {
    apiCallMock.mockResolvedValueOnce(respond({ error: 'SSO configuration not found.' }, 404))
    renderWithProviders(<SsoConfigDetailPage params={{ id: 'invalid-id' }} />)

    expect(await screen.findByText('SSO configuration not found.')).toBeTruthy()
    const recoveryLink = screen.getByRole('link', { name: 'Back to SSO configurations' })
    expect(recoveryLink.getAttribute('href')).toBe('/backend/sso')
    expect(apiCallMock).toHaveBeenCalledWith('/api/sso/config/invalid-id')
  })

  it('requires an explicit local role for every added mapping', async () => {
    apiCallMock.mockResolvedValueOnce(respond({
      ...CONFIG,
      appRoleMappings: { 'existing-group': 'sample-reader' },
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Role Mappings' }))
    await screen.findByRole('option', { name: 'sample-reader' })

    const localRole = screen.getByRole('combobox') as HTMLSelectElement
    const idpRole = screen.getByPlaceholderText('e.g. OpenMercato.Admin')
    const addButton = screen.getByRole('button', { name: 'Add' })

    expect(localRole.value).toBe('')
    fireEvent.change(idpRole, { target: { value: 'sample-group' } })
    fireEvent.click(addButton)
    expect(screen.getByText('Select a local role', { selector: 'p' })).toBeTruthy()
    expect(screen.queryByText('sample-group')).toBeNull()
    expect(screen.queryByTestId('sso-role-mappings-unsaved')).toBeNull()

    fireEvent.change(localRole, { target: { value: 'sample-editor' } })
    expect(screen.queryByText('Select a local role', { selector: 'p' })).toBeNull()
    fireEvent.click(addButton)
    expect(screen.getByText('sample-group')).toBeTruthy()
    expect(screen.getByText('existing-group')).toBeTruthy()
    expect(screen.getByTestId('sso-role-mappings-unsaved')).toBeTruthy()
    expect(localRole.value).toBe('')

    fireEvent.change(idpRole, { target: { value: 'next-group' } })
    fireEvent.keyDown(idpRole, { key: 'Enter' })
    expect(screen.getByText('Select a local role', { selector: 'p' })).toBeTruthy()
    expect(screen.queryByText('next-group')).toBeNull()
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('shows the translated refusal when role mappings are rejected and keeps the edit marked unsaved', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Role Mappings' }))
    await screen.findByRole('option', { name: 'sample-reader' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'sample-reader' } })
    fireEvent.change(screen.getByPlaceholderText('e.g. OpenMercato.Admin'), { target: { value: 'sample-group' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByTestId('sso-role-mappings-unsaved').textContent).toBe('Unsaved changes')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(CEILING_MESSAGE, 'error'))
    expect(screen.getByTestId('sso-role-mappings-save-error').textContent).toBe(CEILING_MESSAGE)
    expect(screen.getByText('sample-group')).toBeTruthy()
    expect(screen.getByTestId('sso-role-mappings-unsaved')).toBeTruthy()
    expect(flashMock).not.toHaveBeenCalledWith('Role mappings saved', 'success')
  })

  it('shows the refusal for a General save and keeps the name change marked unsaved', async () => {
    renderPage()
    const nameInput = await screen.findByDisplayValue('Corporate IdP')
    fireEvent.change(nameInput, { target: { value: 'Renamed IdP' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(CEILING_MESSAGE, 'error'))
    expect(screen.getByTestId('sso-general-save-error').textContent).toBe(CEILING_MESSAGE)
    expect(screen.getByDisplayValue('Renamed IdP')).toBeTruthy()
    expect(screen.getByTestId('sso-general-unsaved')).toBeTruthy()
  })

  it('uses the loaded version for General save and refreshes the version from the conflict action', async () => {
    const latest = { ...CONFIG, updatedAt: '2026-11-01T00:00:00.001Z', clientId: 'current-client' }
    let configFetches = 0
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/auth/roles')) return respond({ items: ROLE_OPTIONS })
      if (url.startsWith('/api/sso/scim/')) return respond({ items: [] })
      if (url.endsWith('/domains')) return respond({ domains: CONFIG.allowedDomains, verification: [], ownershipEnforced: true })
      configFetches += 1
      return respond(configFetches === 1 ? CONFIG : latest)
    })
    apiCallOrThrowMock.mockRejectedValueOnce(Object.assign(new Error('record_modified'), {
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: latest.updatedAt,
        expectedUpdatedAt: CONFIG.updatedAt,
      },
    })).mockResolvedValueOnce(respond(latest))

    renderPage()
    fireEvent.change(await screen.findByDisplayValue(CONFIG.name), { target: { value: 'Renamed IdP' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(latest.updatedAt))
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: CONFIG.updatedAt }, expect.any(Function),
    )
    expect(screen.getByDisplayValue('Renamed IdP')).toBeTruthy()

    await act(async () => getRecordConflictForTest()?.onRefresh?.())
    expect(await screen.findByDisplayValue(latest.clientId)).toBeTruthy()
    fireEvent.change(screen.getByDisplayValue(CONFIG.name), { target: { value: 'Renamed after refresh' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt }, expect.any(Function),
    ))
  })

  it('shows the refusal when activation is rejected from the header', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Activate' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(CEILING_MESSAGE, 'error'))
    expect(screen.getByTestId('sso-activation-error').textContent).toBe(CEILING_MESSAGE)
  })

  it('shows the refusal when SCIM token generation is rejected', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Provisioning' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Generate Token' }))
    fireEvent.change(screen.getByPlaceholderText('Token name (e.g., Entra ID Production)'), { target: { value: 'Entra' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(CEILING_MESSAGE, 'error'))
  })

  it('falls back to the localized save failure when the server gives no message', async () => {
    apiCallOrThrowMock.mockRejectedValue(new Error(''))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to save SSO configuration', 'error'))
  })

  it('disables header activation while in-flight and clears stale activationError on refresh', async () => {
    let resolveFirst!: (value: unknown) => void
    apiCallOrThrowMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
    renderPage()

    const activateBtn = await screen.findByRole('button', { name: 'Activate' }) as HTMLButtonElement
    fireEvent.click(activateBtn)
    expect(activateBtn.disabled).toBe(true)
    fireEvent.click(activateBtn)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: CONFIG.updatedAt }, expect.any(Function),
    )

    resolveFirst(respond({ ...CONFIG, isActive: true, updatedAt: '2026-11-01T00:00:00.002Z' }))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('SSO configuration activated', 'success'))
  })

  it('sends the version header and surfaces 409 conflicts for Role Mappings and Domains', async () => {
    const conflictErr = Object.assign(new Error('record_modified'), {
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-11-01T00:00:00.005Z',
        expectedUpdatedAt: CONFIG.updatedAt,
      },
    })
    apiCallOrThrowMock.mockRejectedValueOnce(conflictErr).mockRejectedValueOnce(conflictErr)

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Role Mappings' }))
    await screen.findByRole('option', { name: 'sample-reader' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe('2026-11-01T00:00:00.005Z'))
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: CONFIG.updatedAt }, expect.any(Function),
    )

    dismissRecordConflict()
    fireEvent.click(screen.getByRole('button', { name: 'Domains' }))
    fireEvent.change(screen.getByPlaceholderText('example.com'), { target: { value: 'other.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe('2026-11-01T00:00:00.005Z'))
    expect(withScopedApiRequestHeaders).toHaveBeenLastCalledWith(
      { [OPTIMISTIC_LOCK_HEADER_NAME]: CONFIG.updatedAt }, expect.any(Function),
    )
  })

  it('prevents duplicate domain mutations while in-flight and dismisses stale conflict on success', async () => {
    let resolveAdd!: (value: unknown) => void
    apiCallOrThrowMock.mockImplementationOnce(() => new Promise((resolve) => { resolveAdd = resolve }))
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Domains' }))
    fireEvent.change(screen.getByPlaceholderText('example.com'), { target: { value: 'other.example.com' } })
    const addBtn = screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement
    fireEvent.click(addBtn)
    expect(addBtn.disabled).toBe(true)
    fireEvent.click(addBtn)
    expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1)

    resolveAdd(respond({ domains: ['example.com', 'other.example.com'] }))
    await waitFor(() => expect(getRecordConflictForTest()).toBeNull())
  })

  it('requires re-entering client secret when issuer or clientId changes and preserves secret on unrelated edits', async () => {
    apiCallOrThrowMock.mockResolvedValue(respond({
      ...CONFIG,
      issuer: 'https://idp.replacement.example',
      updatedAt: '2026-11-01T00:00:00.010Z',
    }))
    renderPage()

    const issuerInput = await screen.findByLabelText('Issuer URL')
    expect(screen.getByTestId('sso-client-secret-hint')).toBeTruthy()
    expect(screen.queryByTestId('sso-client-secret-reentry-notice')).toBeNull()

    fireEvent.change(issuerInput, { target: { value: 'https://idp.replacement.example' } })
    expect(screen.getByTestId('sso-client-secret-reentry-notice')).toBeTruthy()
    const secretInput = screen.getByLabelText('Client Secret') as HTMLInputElement
    expect(secretInput.required).toBe(true)
    expect(secretInput.getAttribute('autocomplete')).toBe('new-password')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByTestId('sso-general-save-error').textContent).toBe(
      'Re-enter the client secret when changing the issuer URL or client ID.',
    )
    expect(secretInput.getAttribute('aria-invalid')).toBe('true')
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()

    // Reverting back to the normalized original issuer clears the re-entry requirement
    fireEvent.change(issuerInput, { target: { value: 'https://IDP.EXAMPLE.COM/' } })
    expect(screen.queryByTestId('sso-client-secret-reentry-notice')).toBeNull()
    expect(screen.getByTestId('sso-client-secret-hint')).toBeTruthy()

    // Changing Client ID also expands the secret field and requires a new secret
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-2' } })
    expect(screen.getByTestId('sso-client-secret-reentry-notice')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'new-client-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
    const [, init] = apiCallOrThrowMock.mock.calls[0] as [string, { body: string }]
    expect(JSON.parse(init.body)).toMatchObject({
      clientId: 'client-2',
      clientSecret: 'new-client-secret',
    })
  })

  it('surfaces server 422 secret re-entry error when returned by the API', async () => {
    const secretRequiredMessage = 'Re-enter the client secret when changing the issuer URL or client ID.'
    apiCallOrThrowMock.mockRejectedValueOnce(refusal(secretRequiredMessage, 422))
    renderPage()

    fireEvent.change(await screen.findByDisplayValue(CONFIG.name), { target: { value: 'Renamed IdP' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith(secretRequiredMessage, 'error'))
    expect(screen.getByTestId('sso-general-save-error').textContent).toBe(secretRequiredMessage)
  })
})
