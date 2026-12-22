/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DealLinkedEntitiesTab } from '../DealLinkedEntitiesTab'
import { CompanyDetailHeader } from '../CompanyDetailHeader'
import { DealDetailHeader } from '../DealDetailHeader'
import { CompanyKpiBar } from '../CompanyKpiBar'

const useDealStatusVocabularyMock = jest.fn(() => ({
  vocabulary: { open: ['open'], won: ['won'], lost: ['lost'] },
  isLoading: false,
  isError: false,
}))

jest.mock('../../hooks/useDealStatusVocabulary', () => ({
  useDealStatusVocabulary: (opts?: { enabled?: boolean }) => useDealStatusVocabularyMock(opts),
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

jest.mock('@open-mercato/core/modules/customers/components/detail/hooks/useCustomerDictionary', () => ({
  useCustomerDictionary: () => ({ data: { map: {} } }),
  invalidateCustomerDictionary: jest.fn(),
}))

describe('CRM detail read-only — Phase 2 characterization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('characterizes current unguarded DealLinkedEntitiesTab disabled rendering', () => {
    renderWithProviders(
      <DealLinkedEntitiesTab
        entityKind="company"
        entityLabel="Company"
        entityLabelPlural="Companies"
        manageLabel="Manage linked companies"
        searchPlaceholder="Search companies"
        linkedItems={[{ id: 'comp-1', label: 'Acme Corp', subtitle: 'acme@example.com' }]}
        linkedCount={1}
        selectedIds={['comp-1']}
        disabled
        hrefBuilder={(id) => `/backend/customers/companies-v2/${id}`}
        onSaveSelection={jest.fn(async () => {})}
        searchEntities={jest.fn(async () => [])}
        fetchEntitiesByIds={jest.fn(async () => [])}
      />,
      { dict: {} },
    )

    expect(screen.getByText('Manage linked companies')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Manage links/i })).toBeDisabled()
  })

  it('characterizes current CompanyKpiBar unconditional vocabulary fetch when canViewDeals is false', () => {
    renderWithProviders(
      <CompanyKpiBar
        canViewDeals={false}
        data={{
          company: { id: 'comp-1', displayName: 'Acme Corp' },
          profile: null,
          deals: [],
          interactions: [],
          kpis: {
            activeDealsCount: 0,
            activeDealsValue: 0,
            activityCount: 0,
            completedDealsCount: 0,
            ltvValue: null,
            clientTenureYears: null,
          },
        } as never}
      />,
      { dict: {} },
    )

    expect(useDealStatusVocabularyMock).toHaveBeenCalledWith(undefined)
  })

  it('characterizes current CompanyDetailHeader disabled Delete/Save and unguarded message/history buttons', () => {
    renderWithProviders(
      <CompanyDetailHeader
        data={{
          company: { id: 'comp-1', displayName: 'Acme Corp', organizationId: 'org-1' },
          profile: null,
          tags: [],
          deals: [],
          interactions: [],
        } as never}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => {})}
        canManageCompany
        canEdit={false}
        canManageTags={false}
      />,
      { dict: {} },
    )

    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Version history' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete company' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('characterizes current DealDetailHeader unguarded message/history buttons', () => {
    renderWithProviders(
      <DealDetailHeader
        vocabulary={{ open: ['open'], won: ['won'], lost: ['lost'] } as never}
        deal={{ id: 'deal-1', title: 'Big Deal', status: 'open', organizationId: 'org-1' } as never}
        people={[]}
        companies={[{ id: 'comp-1', label: 'Acme Corp', isPrimary: true }]}
        canManage={false}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => {})}
      />,
      { dict: {} },
    )

    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Version history' })).toBeInTheDocument()
  })
})
