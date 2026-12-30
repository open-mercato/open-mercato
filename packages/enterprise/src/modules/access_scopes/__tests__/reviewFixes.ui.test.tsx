/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import type { ScopeGrantRecord } from '../lib/scopeDraft'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockFlash = jest.fn()
const mockSurfaceConflict = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (_headers: unknown, fn: () => unknown) => fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceConflict(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => false,
  }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: { grantedFeatures: ['access_scopes.fields.manage', 'access_scopes.visibility.manage', 'access_scopes.grants.manage'] },
    isReady: true,
  }),
}))

jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({
  OrganizationSelect: ({ value, onChange, disabled }: { value: string | null; onChange: (v: string | null) => void; disabled?: boolean }) => (
    <select aria-label="Company" value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">Choose a company</option>
      <option value="org-1">North</option>
      <option value="org-2">South</option>
    </select>
  ),
}))

jest.mock('../components/RestrictionsEditor', () => ({
  RestrictionsEditor: () => <div data-testid="restrictions-editor" />,
}))

import { LimitScopeEditor } from '../components/LimitScopeEditor'
import { UserScopedGrantsEditor } from '../components/UserScopedGrantsEditor'
import { FieldRevealDialog } from '../components/FieldRevealDialog'
import { RecordShareDialog } from '../components/RecordShareDialog'
import FieldPoliciesPage from '../backend/access-scopes/fields/page'

const USER_ID = '30000000-0000-4000-8000-000000000001'
const ROLE_ID = '40000000-0000-4000-8000-000000000001'
const DEAL_ID = '50000000-0000-4000-8000-000000000001'

function makeGrant(overrides: Partial<ScopeGrantRecord>): ScopeGrantRecord {
  return {
    id: '80000000-0000-4000-8000-000000000001',
    subjectKind: 'role',
    subjectId: ROLE_ID,
    featurePatterns: null,
    organizationIds: ['org-1'],
    includeDescendants: true,
    replacesGeneral: false,
    restrictions: {},
    source: 'manual',
    note: null,
    updatedAt: '2026-12-11T10:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSurfaceConflict.mockReturnValue(false)
})

describe('M6 & M7: LimitScopeEditor guards', () => {
  it('M6: warns and blocks single-draft overwrite when subject has multiple incompatible grants', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          makeGrant({ id: 'g1', organizationIds: ['org-1'], featurePatterns: ['sales.*'] }),
          makeGrant({ id: 'g2', organizationIds: ['org-2'], featurePatterns: ['customers.*'] }),
        ],
      },
    })
    renderWithProviders(
      <LimitScopeEditor subjectKind="role" subjectId={ROLE_ID} title="Default scope" viewFeatures={['sales.orders.view']} canManage />,
      { dict: en },
    )
    fireEvent.click(screen.getByRole('button', { name: /Default scope/i }))
    expect(await screen.findByTestId('access-scope-multi-grant-warning')).toBeTruthy()
    expect((screen.getByRole('button', { name: en['access_scopes.limitScope.save'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('M7: rejects saving when a company row is left empty', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    renderWithProviders(
      <LimitScopeEditor subjectKind="role" subjectId={ROLE_ID} title="Default scope" viewFeatures={['sales.orders.view']} canManage />,
      { dict: en },
    )
    fireEvent.click(screen.getByRole('button', { name: /Default scope/i }))
    fireEvent.click(await screen.findByRole('button', { name: en['access_scopes.limitScope.addCompany'] }))
    fireEvent.click(screen.getByRole('button', { name: en['access_scopes.limitScope.save'] }))
    expect(mockFlash).toHaveBeenCalledWith(en['access_scopes.limitScope.errors.companyRequired'], 'error')
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })
})

describe('M7, M8 & m15: UserScopedGrantsEditor guards', () => {
  it('M7 & m15: rejects empty company row and preserves includeDescendants: true when saving an edited user grant', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [makeGrant({
          id: 'ug-1',
          subjectKind: 'user',
          subjectId: USER_ID,
          featurePatterns: ['customers.deals.view'],
          organizationIds: ['org-1'],
          includeDescendants: true,
        })],
      },
    })
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, updatedAt: '2026-12-11T11:00:00.000Z' })

    renderWithProviders(<UserScopedGrantsEditor userId={USER_ID} canManage />, { dict: en })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(en['access_scopes.userGrants.title'], 'i') }))

    // Add an empty company row -> save blocked (M7)
    fireEvent.click(await screen.findByRole('button', { name: en['access_scopes.limitScope.addCompany'] }))
    fireEvent.click(screen.getByRole('button', { name: en['access_scopes.limitScope.save'] }))
    expect(mockFlash).toHaveBeenCalledWith(en['access_scopes.limitScope.errors.companyRequired'], 'error')
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()

    // Remove the empty company row -> save preserves includeDescendants: true (m15)
    const removeButtons = screen.getAllByRole('button', { name: en['access_scopes.limitScope.removeCompany'] })
    fireEvent.click(removeButtons[1])
    fireEvent.click(screen.getByRole('button', { name: en['access_scopes.limitScope.save'] }))
    await waitFor(() => expect(mockReadApiResultOrThrow).toHaveBeenCalled())
    const init = mockReadApiResultOrThrow.mock.calls[0][1] as { body: string }
    expect(JSON.parse(init.body)).toMatchObject({ includeDescendants: true })
  })

  it('M8: conflict refresh reloads server values and newer lock version instead of pairing stale values with new lock', async () => {
    let version = 1
    mockApiCall.mockImplementation(async () => ({
      ok: true,
      result: {
        items: [makeGrant({
          id: 'ug-1',
          subjectKind: 'user',
          subjectId: USER_ID,
          featurePatterns: version === 1 ? ['customers.deals.view'] : ['sales.orders.view'],
          organizationIds: ['org-1'],
          updatedAt: version === 1 ? '2026-12-11T10:00:00.000Z' : '2026-12-11T12:00:00.000Z',
        })],
      },
    }))
    let capturedOnRefresh: (() => void) | undefined
    mockReadApiResultOrThrow.mockRejectedValueOnce(new Error('conflict'))
    mockSurfaceConflict.mockImplementation((_err: unknown, _t: unknown, opts?: { onRefresh?: () => void }) => {
      capturedOnRefresh = opts?.onRefresh
      return true
    })

    renderWithProviders(<UserScopedGrantsEditor userId={USER_ID} canManage />, { dict: en })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(en['access_scopes.userGrants.title'], 'i') }))
    const input = await screen.findByLabelText(en['access_scopes.userGrants.features'])
    fireEvent.change(input, { target: { value: 'customers.people.view' } })
    fireEvent.click(screen.getByRole('button', { name: en['access_scopes.limitScope.save'] }))
    await waitFor(() => expect(capturedOnRefresh).toBeDefined())

    version = 2
    capturedOnRefresh!()
    await waitFor(() => expect((screen.getByLabelText(en['access_scopes.userGrants.features']) as HTMLInputElement).value).toBe('sales.orders.view'))
  })
})

describe('m18, m6 UI & m19: FieldRevealDialog concurrency, self-revoke button & rejected load recovery', () => {
  it('m18: revealing a second field while the first is in flight lets both settle without getting stuck', async () => {
    let resolveFirst!: (v: unknown) => void
    let resolveSecond!: (v: unknown) => void
    mockApiCall
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r }))

    renderWithProviders(
      <FieldRevealDialog
        open
        onOpenChange={() => undefined}
        entityId="customers:customer_deal"
        recordId={DEAL_ID}
        fields={[
          { key: 'value_amount', level: 'masked' },
          { key: 'description', level: 'hidden' },
        ]}
      />,
      { dict: en },
    )

    fireEvent.click(screen.getByTestId('field-reveal-submit'))
    fireEvent.click(screen.getByTestId('field-reveal-option-description'))
    fireEvent.click(screen.getByTestId('field-reveal-submit'))

    resolveFirst({ ok: true, result: { entityId: 'customers:customer_deal', recordId: DEAL_ID, field: 'value_amount', value: '1250.00', revealRequiresAction: false } })
    resolveSecond({ ok: true, result: { entityId: 'customers:customer_deal', recordId: DEAL_ID, field: 'description', value: 'Secret', revealRequiresAction: false } })

    expect(await screen.findByText('1250.00')).toBeTruthy()
    expect(await screen.findByText('Secret')).toBeTruthy()
  })

  it('m6 UI & m19: RecordShareDialog shows Revoke for self-grantee without canShare and exits loading on rejected request', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      result: {
        items: [{
          id: 'share-1',
          entityId: 'customers:customer_deal',
          recordId: DEAL_ID,
          granteeKind: 'user',
          granteeId: USER_ID,
          granteeLabel: 'Alice',
          access: 'read',
          sharedByUserId: 'other-user',
          source: 'manual',
          note: null,
          updatedAt: '2026-12-11T10:00:00.000Z',
        }],
      },
    })
    const { unmount } = renderWithProviders(
      <RecordShareDialog
        open
        onOpenChange={() => undefined}
        entityId="customers:customer_deal"
        recordId={DEAL_ID}
        canShare={false}
        currentUserId={USER_ID}
      />,
      { dict: en },
    )
    expect(await screen.findByTestId('record-share-revoke-share-1')).toBeTruthy()
    unmount()

    mockApiCall.mockRejectedValueOnce(new Error('Network down'))
    renderWithProviders(
      <RecordShareDialog
        open
        onOpenChange={() => undefined}
        entityId="customers:customer_deal"
        recordId={DEAL_ID}
        canShare={false}
        currentUserId={USER_ID}
      />,
      { dict: en },
    )
    expect(await screen.findByText(en['access_scopes.recordShares.errors.load'])).toBeTruthy()
  })

  it('m19: admin FieldPoliciesPage exits loading and shows error when apiCall rejects', async () => {
    mockApiCall.mockRejectedValue(new Error('403 Forbidden'))
    renderWithProviders(<FieldPoliciesPage />, { dict: en })
    expect(await screen.findByText(en['access_scopes.fieldPolicies.errors.load'])).toBeTruthy()
  })
})
