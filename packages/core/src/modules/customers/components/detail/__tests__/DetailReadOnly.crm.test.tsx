/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import { DealLinkedEntitiesTab } from '../DealLinkedEntitiesTab'
import { CompanyDetailHeader } from '../CompanyDetailHeader'
import { DealDetailHeader } from '../DealDetailHeader'
import { CompanyKpiBar } from '../CompanyKpiBar'
import { PersonEmailShareControl } from '../PersonEmailShareControl'
import { ParentCompanySelectField } from '../ParentCompanySelectField'

const useDealStatusVocabularyMock = jest.fn(() => ({
  vocabulary: { open: ['open'], won: ['won'], lost: ['lost'] },
  isLoading: false,
  isError: false,
}))

const apiCallMock = jest.fn()

jest.mock('../../hooks/useDealStatusVocabulary', () => ({
  useDealStatusVocabulary: (opts?: { enabled?: boolean }) => useDealStatusVocabularyMock(opts),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/messages', () => ({
  SendObjectMessageDialog: ({ buttonLabel }: { buttonLabel?: string }) => (
    <button type="button">{buttonLabel ?? 'Send message'}</button>
  ),
}))

jest.mock('../ObjectHistoryButton', () => ({
  ObjectHistoryButton: () => <button type="button">Version history</button>,
}))

jest.mock('../CompanyTagsDialog', () => ({
  CompanyTagsDialog: () => null,
}))

jest.mock('../CreatedByFact', () => ({
  CreatedByFact: () => null,
}))

jest.mock('../LastContactedFact', () => ({
  LastContactedFact: () => null,
}))

jest.mock('../DetailHeaderAvatar', () => ({
  CompanyDetailHeaderAvatar: () => <div data-testid="company-avatar" />,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/core/modules/customers/components/detail/hooks/useCustomerDictionary', () => ({
  useCustomerDictionary: () => ({ data: { map: {} } }),
  invalidateCustomerDictionary: jest.fn(),
}))

describe('CRM detail read-only — Phase 2 enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('hides Manage links and uses plural heading on DealLinkedEntitiesTab when readOnly or inside DetailReadOnly', () => {
    renderWithProviders(
      <DetailReadOnly readOnly>
        <DealLinkedEntitiesTab
          entityKind="company"
          entityLabel="Company"
          entityLabelPlural="Companies"
          manageLabel="Manage linked companies"
          searchPlaceholder="Search companies"
          linkedItems={[{ id: 'comp-1', label: 'Acme Corp', subtitle: 'acme@example.com' }]}
          linkedCount={1}
          selectedIds={['comp-1']}
          canViewItems={false}
          hrefBuilder={(id) => `/backend/customers/companies-v2/${id}`}
          onSaveSelection={jest.fn(async () => {})}
          searchEntities={jest.fn(async () => ({ items: [], totalPages: 1 }))}
          fetchEntitiesByIds={jest.fn(async () => [])}
          icon={<span />}
        />
      </DetailReadOnly>,
      { dict: {} },
    )

    expect(screen.getByText('Companies')).toBeInTheDocument()
    expect(screen.queryByText('Manage linked companies')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Manage links/i })).not.toBeInTheDocument()
    expect(screen.getByText('Acme Corp')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Acme Corp/i })).not.toBeInTheDocument()
  })

  it('skips deal vocabulary fetch and hides deal KPI tiles while keeping company KPI tiles on CompanyKpiBar when deals are ungranted', () => {
    renderWithProviders(
      <CompanyKpiBar
        canViewDeals={false}
        data={{
          company: { id: 'comp-1', displayName: 'Acme Corp' },
          profile: null,
          deals: [],
          interactions: [],
        } as never}
      />,
      { dict: {} },
    )

    expect(useDealStatusVocabularyMock).toHaveBeenCalledWith({ enabled: false })
    expect(screen.getByText('ACTIVITIES')).toBeInTheDocument()
    expect(screen.getByText('CLIENT SINCE')).toBeInTheDocument()
    expect(screen.queryByText('ACTIVE DEALS')).not.toBeInTheDocument()
    expect(screen.queryByText('CUSTOMER VALUE (LTV)')).not.toBeInTheDocument()
  })

  it('hides Delete, Save, Send message, and Version history on CompanyDetailHeader when ungranted', () => {
    renderWithProviders(
      <CompanyDetailHeader
        data={{
          company: { id: 'comp-1', displayName: 'Acme Corp', organizationId: 'org-1' },
          profile: null,
          tags: [],
          deals: [],
          interactions: [],
        } as never}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => {})}
        isDirty={false}
        isSaving={false}
        canManageCompany
        canEdit={false}
        canManageTags={false}
        canSendMessage={false}
        canViewHistory={false}
      />,
      { dict: {} },
    )

    expect(screen.queryByRole('button', { name: 'Send message' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Version history' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete company' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })

  it('hides Send message, Version history, and company link on DealDetailHeader when ungranted', () => {
    renderWithProviders(
      <DealDetailHeader
        vocabulary={{ open: ['open'], won: ['won'], lost: ['lost'] } as never}
        deal={{
          id: 'deal-1',
          title: 'Big Deal',
          status: 'open',
          pipelineStage: null,
          valueAmount: null,
          valueCurrency: null,
          expectedCloseAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          closureOutcome: null,
          organizationId: 'org-1',
        }}
        people={[]}
        companies={[{ id: 'comp-1', label: 'Acme Corp', subtitle: null, kind: 'company' }]}
        canManage={false}
        canSendMessage={false}
        canViewHistory={false}
        canViewCompanies={false}
        isDirty={false}
        isSaving={false}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => {})}
      />,
      { dict: {} },
    )

    expect(screen.queryByRole('button', { name: 'Send message' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Version history' })).not.toBeInTheDocument()
    expect(screen.getByText('Acme Corp')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Acme Corp' })).not.toBeInTheDocument()
  })

  it('keeps teammate share badge while hiding owner share Switch on PersonEmailShareControl when ungranted', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        sharedByMe: false,
        canShare: true,
        updatedAt: null,
        sharedBy: [{ userId: 'u-2', userName: 'Alice Teammate', sharedAt: '2026-01-01T00:00:00.000Z' }],
      },
    })

    renderWithProviders(
      <DetailReadOnly readOnly>
        <PersonEmailShareControl personId="person-1" canShareConversation={false} />
      </DetailReadOnly>,
      { dict: {} },
    )

    await waitFor(() => {
      expect(screen.getByText(/Alice Teammate/i)).toBeInTheDocument()
    })
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('disables ParentCompanySelectField trigger and hides Clear button under DetailReadOnly', () => {
    renderWithProviders(
      <DetailReadOnly readOnly>
        <ParentCompanySelectField
          companyId="comp-1"
          organizationId="org-1"
          value="parent-1"
          displayName="Parent Holdings"
          onChange={jest.fn()}
        />
      </DetailReadOnly>,
      { dict: {} },
    )

    const trigger = screen.getByRole('button', { name: /parentCompany\.selectedAria/i })
    expect(trigger).toBeDisabled()
    expect(screen.getByText('Parent Holdings')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /clear/i })).not.toBeInTheDocument()
  })
})
